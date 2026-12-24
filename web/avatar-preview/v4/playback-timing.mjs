// v4 播放时间线：首播端点只写一次，后续句子只记到该句自己的回调时间线。
// started 的 t_ms 来自真实播放器输出时钟（首个有声样点），callbackAt 是产生
// 回执时的本地时钟；两者互不推算，纯文字（shown/failed）不填首声。
// 第二轮开始后，旧轮迟到的 started/ended/测量/首包只记“迟到忽略”原因，
// 不写入新轮，也不回填旧轮缺失值。
import { checkTime } from "./telemetry.mjs";

export function createPlaybackTracker(telemetry, { now = () => Date.now() } = {}) {
  if (!telemetry) throw new Error("telemetry required");
  // 当前轮由 onView 的真实首播回调（started）或第一条 started 回执建立。
  let activeTurn = null;

  const clock = () => {
    const raw = now();
    return checkTime(raw).ok ? Math.round(raw) : null;
  };

  function markTurn(turnId, key, reason) {
    telemetry.markMissing?.(turnId, key, reason);
  }

  function markSentence(turnId, sentenceId, state, reason) {
    telemetry.markSentenceMissing?.(turnId, sentenceId, state, reason);
  }

  // 播放器输出时钟到达首句首个有声样点时的真实回调。
  function started(turnId, sentenceId, callbackAt = clock()) {
    if (!turnId) return null;
    if (!sentenceId) {
      markTurn(turnId, "playbackStartedAt", "missing_sentence_id");
      return null;
    }
    const checked = checkTime(callbackAt);
    if (!checked.ok) {
      // 回调发生了但时间非法：只留缺失原因，不写 0、不回填当前时间。
      markTurn(turnId, "playbackStartedAt", checked.reason);
      return null;
    }
    // onView 的 playback 永远属于当前视图；新的合法首播回调代表新轮开始。
    activeTurn = turnId;
    telemetry.turn(turnId, { playbackStartedAt: checked.value });
    const record = telemetry.ensureTurn(turnId);
    if (record.playbackSentence == null) record.playbackSentence = sentenceId;
    return record;
  }

  // 发出 reply.playback 回执时登记：signalAt 只取 started 的 t_ms。
  function receipt(message, callbackAt = clock()) {
    if (!message || message.type !== "reply.playback") return null;
    const turnId = message.turn_id;
    const sentenceId = message.sentence_id;
    const state = message.state;
    if (!turnId || !sentenceId || !state) {
      if (turnId && !sentenceId) markTurn(turnId, "firstSignalAt", "missing_sentence_id");
      return null;
    }
    const playbackState = state === "started" || state === "ended" || state === "cancelled";
    if (playbackState) {
      if (state === "started") {
        if (activeTurn == null) activeTurn = turnId;
        if (activeTurn !== turnId) {
          // 第二轮已开始：旧轮迟到的 started/首包不写入，也不补旧轮空值。
          markTurn(turnId, "firstSignalAt", "late_after_turn_switch");
          markSentence(turnId, sentenceId, "started", "late_after_turn_switch");
          return null;
        }
      } else if (activeTurn != null && activeTurn !== turnId) {
        markSentence(turnId, sentenceId, state, "late_after_turn_switch");
        return null;
      }
    }
    const signal = checkTime(message.t_ms);
    if (state === "started") {
      if (signal.ok) telemetry.turn(turnId, { firstSignalAt: signal.value });
      else markTurn(turnId, "firstSignalAt", signal.reason);
    }
    const fields = { callbackAt };
    if (message.t_ms !== undefined && message.t_ms !== null) {
      // 非法 t_ms 原值交给 telemetry 记为缺失原因（负值不截成 0）。
      if (state === "started") fields.signalAt = message.t_ms;
      fields.tMs = message.t_ms;
    } else if (state === "started") {
      fields.missingSignal = signal.reason;
    }
    return telemetry.sentence(turnId, sentenceId, state, fields);
  }

  // 首个有声 PCM 包到达（reply.audio）的本地时钟。
  function firstPacket(turnId, callbackAt = clock()) {
    if (!turnId) return null;
    if (activeTurn != null && activeTurn !== turnId) {
      // 第二轮已开始：旧轮迟到的首包不写入旧轮空值，也不污染新轮。
      markTurn(turnId, "firstAudioAt", "late_after_turn_switch");
      return null;
    }
    const checked = checkTime(callbackAt);
    if (!checked.ok) {
      markTurn(turnId, "firstAudioAt", checked.reason);
      return null;
    }
    return telemetry.turn(turnId, { firstAudioAt: checked.value });
  }

  // 当前轮结束时释放活动轮；之后旧轮的迟到回执仍可由 receipt 识别为无主。
  function close(turnId) {
    if (activeTurn != null && (turnId === undefined || activeTurn === turnId)) activeTurn = null;
  }

  function reset() {
    activeTurn = null;
  }

  return { started, receipt, firstPacket, close, reset, activeTurn: () => activeTurn };
}
