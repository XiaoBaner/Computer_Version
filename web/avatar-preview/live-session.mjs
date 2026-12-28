import { createPlayer as createBrowserPlayer } from "./player.mjs";
import { sanitizeContext } from "./v4/context-whitelist.mjs";
import { createVisemeTimelineReceiver } from "./v4/viseme-timeline.mjs";
import { mouthForViseme } from "./v4/viseme.mjs";
import { applyFrame, createReplay } from "./replay.mjs";

const keyOf = (turn, sentence) => JSON.stringify([turn, sentence]);
// 服务端要等实验室 TTS 首包（长句/男声 LoRA 实测接近 8 s，provider 超时
// 15 s），客户端不能提前把整轮降成字幕。比服务端的 17 s 兜底再留 2 s 余量。
const playbackTimeout = 19000;
const EXPRESSIONS = new Set([
  "neutral", "attentive", "concern", "thoughtful", "clarify", "relief", "interrupted",
]);
// 说话时沿用的是“倾听”的那张脸，而不是回到空白；真正的计划在每条字幕入队时
// 按 sentence_id 锁定。voice_style 是没有视觉线索时的安全基线。
const VOICE_EXPRESSIONS = {
  neutral: "attentive", gentle: "concern", practice: "attentive", check_in: "clarify",
};
const expressionOf = (value) => (EXPRESSIONS.has(value) ? value : null);
const MOUTH_ATTACK_MS = 22;
const MOUTH_RELEASE_MS = 45;
const MOUTH_SILENT_LEVEL = 0.025;
// Entering "slightly_open" from closed requires a real voiced point; levels
// below this keep the mouth closed even right after the first signal.
const MOUTH_OPEN_LEVEL = 0.05;
const MOUTH_FULL_OPEN_LEVEL = 0.70;
const MOUTH_STEPS = 32;
const PASSIVE_STATES = new Set(["listening", "waiting", "ready", "closing"]);

export function mount(bootstrap, send, {
  createPlayer = createBrowserPlayer,
  onView = () => {},
  onEvent = () => {},
  onTiming = () => {},
  onAudit,
  expressionFor = () => null,
  streaming = false,
  sceneContext = () => null,
} = {}) {
  const view = createReplay();
  const queue = new Map();
  const receivedText = new Set();
  const spoken = new Set();
  const receipts = new Set();
  // 整轮语音降级过的回合：之后才到达的字幕只能显示，不能再单独出声。
  const degraded = new Set();
  const degradedCodes = new Map();
  let audioOutput = false;
  let voiceId = bootstrap.voice ?? null;
  let connected = false;
  let disposed = false;
  let voiceRequest = 0;
  let timeout;
  let mouth = "closed";
  let mouthLevel = 0, mouthTone = 0.45, jawLevel = 0;
  let smoothedLevel = 0;
  let levelAt = 0;
  // 可靠音节时间轴：按连接代次/会话/回合/句子/媒体代次绑定，默认空则走音量驱动。
  let connectionEpoch = 0;
  let mediaSeq = 0;
  const timeline = createVisemeTimelineReceiver();
  const timelineBinding = (entry) => ({
    connectionEpoch, sessionId: bootstrap.session_id,
    turnId: entry.turn, sentenceId: entry.sentence, mediaGeneration: entry.mediaGeneration,
  });
  function openConnectionScope() {
    connectionEpoch += 1;
    timeline.setScope({ connectionEpoch, sessionId: bootstrap.session_id });
  }
  const transcriptSegments = new Map();
  let transcript = "";
  let transcriptDraft = false;
  let transcriptSealed = false;
  let replyProgress = null;
  let deferredState = null;
  let sceneBase = bootstrap.scene_id;
  let sceneTurn;
  let sceneLocked = false;
  // Streaming text state for the current turn: seq-ordered reply.delta fragments
  // are shown while the model is generating; approved reply.text sentences are
  // the only content that gets playback/queue treatment.
  let streamTurn = null;
  let streamSeq = 0;
  let streamText = "";
  let streamFinal = false;
  let streamState = null;
  // 服务端只给整轮状态；表情计划按句锁定，轮次一变就作废，防止跨轮残留。
  let turnExpression;
  let turnExpressionTurn;
  view.scene = sceneBase;

  const player = createPlayer({ onPlayback, onLevel, onError: fallback, onTiming });
  const head = () => queue.values().next().value;
  const publish = (change) => {
    const sentence = head();
    const voiceQueued = Boolean(sentence?.voice && !sentence.fallback && sentence.turn === view.turn);
    const currentStream = streamTurn === view.turn ? streamText : "";
    const streamingActive = streamTurn === view.turn && Boolean(currentStream) && !streamFinal;
    onView({
      ...view, mouth, mouthLevel, mouthTone, jawLevel, transcript, transcriptDraft,
      replyProgress, connected, voiceQueued,
      streamText: currentStream, streaming: streamingActive, streamFinal: streamTurn === view.turn && streamFinal,
    }, change);
  };
  function resetStream() {
    streamTurn = null;
    streamSeq = 0;
    streamText = "";
    streamFinal = false;
    streamState = null;
  }
  const reduce = (message) => applyFrame(view, { message });
  // 重连后同一会话会补发/重复投递确认与回复；已接收/已播/回执记录必须
  // 跨连接保留，否则重复帧会再次入队、再次写历史或再次合成语音。
  function resetConnectionState() {
    view.cancelled.clear();
    resetStream();
  }
  const message = (type, fields) => ({ ...fields, v: 1, type, session_id: bootstrap.session_id });
  const emit = (type, fields) => {
    if (!connected || disposed || send(message(type, fields)) === false) return false;
    if (type === "input.text") {
      transcriptSealed = true;
      onAudit?.({type:"input", kind:"文字"});
    }
    return true;
  };
  const readyFields = () => {
    const context = sceneContext?.() || {};
    const safe = sanitizeContext(context);
    return {
      audio_output: audioOutput,
      ...(typeof context.role === "string" && context.role ? { role: context.role } : {}),
      ...(voiceId ? { voice: voiceId } : {}),
      ...(streaming ? { streaming: true } : {}),
      ...(safe.scene_id ? { scene_id: safe.scene_id } : {}),
      ...(Array.isArray(safe.discovered) ? { discovered: safe.discovered } : {}),
      ...(safe.object_id ? { object_id: safe.object_id } : {}),
      ...(safe.environment ? { environment: safe.environment } : {}),
    };
  };

  function receipt(turn, sentence, state, time = performance.now()) {
    const token = JSON.stringify([turn, sentence, state]);
    if (receipts.has(token)) return;
    receipts.add(token);
    emit("reply.playback", { turn_id: turn, sentence_id: sentence, state, t_ms: Math.max(0, Math.round(time)) });
  }

  function localExpression() {
    try {
      return expressionOf(expressionFor());
    } catch {
      return null;
    }
  }

  function sentenceExpression(turn, voiceStyle) {
    // 优先级：此刻用户脸上的本地反射 > 本轮服务端表情 > 语调基线。
    return localExpression()
      ?? (turn === turnExpressionTurn ? turnExpression : null)
      ?? expressionOf(VOICE_EXPRESSIONS[voiceStyle])
      ?? "attentive";
  }

  function displaySentence(entry, status) {
    const lines = [...(replyProgress?.lines ?? [])];
    const line = { text: entry.text, status };
    if (status === "failed" && entry.errorCode) line.errorCode = entry.errorCode;
    lines[entry.number - 1] = line;
    replyProgress = { ...replyProgress, current: entry.number, caption: entry.text, lines, status };
    view.caption = lines.map(line => line.text).join("\n");
  }

  function complete(entry, state, time) {
    queue.delete(entry.key);
    timeline.complete({ turnId: entry.turn, sentenceId: entry.sentence });
    clearTimeout(timeout);
    mouth = "closed";
    mouthTone = 0.45;
    jawLevel = 0;
    mouthLevel = 0;
    reduce(message("reply.playback", { turn_id: entry.turn, sentence_id: entry.sentence, state }));
    if (streamTurn === entry.turn && !streamFinal && streamState && !head()) {
      // Text-only sentences complete immediately while the model is still
      // streaming; keep the real server streaming state until the turn ends.
      view.state = streamState;
    }
    view.playback = null;
    view.sentences.delete(entry.key);
    displaySentence(entry, state === "ended" ? "ended" : degraded.has(entry.turn) && entry.fallback ? "failed" : "shown");
    if (!head() && deferredState) {
      reduce(deferredState);
      deferredState = null;
    }
    publish();
    onAudit?.({type:state, turnId:entry.turn, tMs:time, failed:Boolean(entry.failed || entry.fallback)});
    receipt(entry.turn, entry.sentence, state, time);
    pump();
  }

  function onPlayback(turn, sentence, state, time = performance.now(), firstLevel) {
    if (disposed) return;
    const key = keyOf(turn, sentence);
    if (state === "cancelled") {
      if (spoken.delete(key)) receipt(turn, sentence, state, time);
      return;
    }
    const entry = head();
    if (entry?.key !== key || view.cancelled.has(turn)) return;
    if (state === "started") {
      spoken.add(key);
      onAudit?.({type:"started", turnId:turn, tMs:time});
      // A weak first signal (below the closed-state voiced threshold) must not
      // open the mouth: the onset hint is only kept when the first measured
      // block is a valid voiced point (or when no level was supplied at all).
      const measured = Number.isFinite(firstLevel);
      const opens = !measured || firstLevel >= MOUTH_OPEN_LEVEL;
      mouth = opens ? "slightly_open" : "closed";
      mouthTone = 0.45;
      jawLevel = 0;
      mouthLevel = opens ? 0.08 : 0;
      smoothedLevel = opens ? 0.08 : Math.max(0, Math.min(1, firstLevel ?? 0));
      levelAt = time;
      reduce(message("reply.playback", { turn_id: turn, sentence_id: sentence, state }));
      // 同一句的字幕、口型和表情：只在真正开始出声时切换。
      if (entry.expression) view.expression = entry.expression;
      displaySentence(entry, "started");
      publish();
      receipt(turn, sentence, state, time);
    } else if (state === "ended") {
      spoken.delete(key);
      complete(entry, state, time);
    }
  }

  function closeMouthNow() {
    if (mouth === "closed" && mouthLevel === 0 && jawLevel === 0 && mouthTone === 0.45) return;
    mouth = "closed";
    mouthLevel = 0;
    jawLevel = 0;
    mouthTone = 0.45;
    publish("mouth");
  }

  function onLevel(turn, sentence, value, time = performance.now(), tone = 0.45, position = null) {
    if (disposed || view.playback !== keyOf(turn, sentence)) return;
    const level = Math.max(0, Math.min(1, Number(value) || 0));
    const elapsed = Math.max(0, time - levelAt);
    const response = level > smoothedLevel ? MOUTH_ATTACK_MS : MOUTH_RELEASE_MS;
    smoothedLevel = level + (smoothedLevel - level) * Math.exp(-elapsed / response);
    levelAt = time;
    // 排期空洞（中途欠载）：不推进源采样号，立即闭口。
    if (position?.underrun) { closeMouthNow(); return; }

    // 有可靠时间轴时：区间控制唇形，实际能量控制开合并静音门禁；覆盖不全、
    // 坏段、迟到过期或缺少位置信息时就地回退到下方便的音量路径。
    let reliable = null;
    if (position && Number.isFinite(position.sample)) {
      const entry = queue.get(keyOf(turn, sentence));
      if (entry?.mediaGeneration) {
        const hit = timeline.query(timelineBinding(entry), position.sample);
        if (hit.mode === "reliable") reliable = hit;
      }
    }
    if (reliable) {
      if (level < MOUTH_SILENT_LEVEL) { closeMouthNow(); return; }
      const amount = Math.max(0.2, Math.min(1,
        (smoothedLevel - MOUTH_SILENT_LEVEL) / (MOUTH_FULL_OPEN_LEVEL - MOUTH_SILENT_LEVEL)));
      const pose = mouthForViseme(reliable.viseme, amount);
      const opening = pose.mouth === "closed" ? 0
        : Math.max(1, Math.round(pose.mouthLevel * MOUTH_STEPS)) / MOUTH_STEPS;
      const nextJaw = Math.round(pose.jawLevel * MOUTH_STEPS) / MOUTH_STEPS;
      const nextTone = Math.min(1, Math.max(0, Number(pose.mouthTone) || 0.45));
      if (mouth === pose.mouth && mouthLevel === opening
          && Math.round(mouthTone * 32) === Math.round(nextTone * 32)
          && Math.round(jawLevel * 32) === Math.round(nextJaw * 32)) return;
      mouth = pose.mouth;
      mouthLevel = opening;
      jawLevel = nextJaw;
      mouthTone = nextTone;
      publish("mouth");
      return;
    }

    // 分开进入和退出的阈值，避免音量在边界小幅波动时来回切换嘴型。
    const wideThreshold = mouth === "wide" ? 0.38 : 0.50;
    const openThreshold = mouth === "closed" ? MOUTH_OPEN_LEVEL : MOUTH_SILENT_LEVEL;
    let next = "closed";
    if (smoothedLevel >= wideThreshold) next = "wide";
    else if (smoothedLevel >= openThreshold) next = "slightly_open";
    // Without phoneme timing a loud block does not imply a fully open vowel.
    // Preserve the low-level slope but keep headroom for stronger syllables.
    const energy = Math.max(0, smoothedLevel - MOUTH_SILENT_LEVEL);
    const normalized = energy / (MOUTH_FULL_OPEN_LEVEL - MOUTH_SILENT_LEVEL + 0.5 * energy);
    const opening = next === "closed" ? 0 : Math.max(1, Math.round(normalized * MOUTH_STEPS)) / MOUTH_STEPS;
    const previousTone = mouthTone;
    const previousJaw = jawLevel;
    const targetTone = Number.isFinite(tone) ? Math.min(1, Math.max(0, tone)) : 0.45;
    mouthTone = opening ? targetTone + (mouthTone - targetTone) * Math.exp(-elapsed / 42) : 0.45;
    jawLevel = opening ? opening + (jawLevel - opening) * Math.exp(-elapsed / 52) : 0;
    if (mouth === next && mouthLevel === opening &&
        Math.round(previousTone * 32) === Math.round(mouthTone * 32) &&
        Math.round(previousJaw * 32) === Math.round(jawLevel * 32)) return;
    mouth = next;
    mouthLevel = opening;
    publish("mouth");
  }

  function fallback(turn, sentence, reason, code = "TTS_AUDIO_FAILED") {
    // 失败消息可能先于该句的 reply.text 到达；先记在轮上，后到的句子也只能
    // 显示字幕。已经播出的句子保留进度，绝不跳过失败句去单独播放后一句。
    if (!turn) {
      view.notice = reason;
      view.noticeCode = code;
      return;
    }
    degraded.add(turn);
    degradedCodes.set(turn, code);
    const entry = queue.get(keyOf(turn, sentence));
    if (!entry) return;
    entry.fallback = reason;
    entry.errorCode = code;
    timeline.complete({ turnId: turn, sentenceId: sentence });
    let after = false;
    for (const other of queue.values()) {
      if (other.key === entry.key) {
        after = true;
        continue;
      }
      if (after && other.turn === turn && !other.fallback) {
        other.fallback = reason;
        other.errorCode = code;
        timeline.complete({ turnId: other.turn, sentenceId: other.sentence });
      }
    }
    if (entry === head()) pump();
  }

  function degradeTurn(turn, reason, code = "TTS_AUDIO_FAILED") {
    // 没有 turn_id 的整轮错误：只能提示，不能把整条连接降级。
    if (!turn) {
      view.notice = reason;
      view.noticeCode = code;
      return;
    }
    // 没有 sentence_id 的整轮错误：正在播的那句保留，其余未开始的都转字幕。
    degraded.add(turn);
    degradedCodes.set(turn, code);
    const playing = view.playback;
    for (const [key, entry] of queue) {
      if (entry.turn === turn && !entry.fallback && key !== playing) {
        entry.fallback = reason;
        entry.errorCode = code;
        timeline.complete({ turnId: entry.turn, sentenceId: entry.sentence });
      }
    }
    const entry = head();
    if (entry && entry.turn === turn && entry.fallback) pump();
  }

  function pump() {
    clearTimeout(timeout);
    if (!connected || disposed) return;
    const entry = head();
    if (!entry) return;
    if (entry.silent) {
      // Policy-required text-only confirmation: display it and acknowledge
      // shown immediately; never schedule TTS or a fallback notice.
      complete(entry, "shown");
      return;
    }
    if (!entry.voice || entry.fallback) {
      if (entry.fallback) {
        view.notice = entry.fallback;
        view.noticeCode = entry.errorCode || view.noticeCode || "TTS_AUDIO_FAILED";
        if (player.stopSentence) player.stopSentence(entry.turn, entry.sentence);
        else player.stopTurn(entry.turn);
      }
      complete(entry, "shown");
      return;
    }
    try {
      while (head() === entry && entry.frames.length) player.queueAudio(entry.frames.shift());
    } catch (error) {
      fallback(entry.turn, entry.sentence, "语音播放失败，已显示字幕。",
        error?.code || "AUDIO_PLAYBACK_FAILED");
      return;
    }
    if (head() === entry && !entry.final) {
      timeout = setTimeout(
        () => fallback(entry.turn, entry.sentence, "语音等待超时，已显示字幕。"),
        playbackTimeout,
      );
    }
  }

  function cancelTurn(turn, reason, notify, source) {
    if (!turn || view.cancelled.has(turn)) return "already_cancelled";
    onAudit?.({type:"cancel", turnId:turn, tMs:performance.now(),
      kind:source ?? (reason === "connection_closed" ? "断线" : reason === "next_turn" ? "换轮" : "服务端")});
    const result = reduce(message("turn.cancel", { turn_id: turn, reason }));
    const changedHead = head()?.turn === turn;
    for (const [key, entry] of queue) {
      if (entry.turn !== turn) continue;
      queue.delete(key);
      view.sentences.delete(key);
    }
    if (view.turn === turn) {
      mouth = "closed";
      mouthTone = 0.45;
      jawLevel = 0;
      mouthLevel = 0;
      deferredState = null;
      if (replyProgress) replyProgress = {
        ...replyProgress, interrupted: true, status: "cancelled",
        lines: replyProgress.lines?.map(line => line.status === "started" ? { ...line, status: "cancelled" } : line),
      };
    }
    if (turnExpressionTurn === turn) {
      turnExpression = turnExpressionTurn = undefined;
    }
    if (streamTurn === turn) resetStream();
    if (sceneTurn === turn) {
      sceneTurn = undefined;
      if (!sceneLocked) view.scene = sceneBase;
    }
    if (changedHead) clearTimeout(timeout);
    timeline.invalidateTurn(turn);
    player.stopTurn(turn);
    publish();
    if (notify) emit("turn.cancel", { turn_id: turn, reason });
    if (changedHead) pump();
    return result;
  }

  function holdPlaybackState(event) {
    const playingTurn = head()?.turn;
    if (!playingTurn) {
      if (view.state !== "preparing" || event.turn_id === view.turn || !PASSIVE_STATES.has(event.state)) return false;
      onEvent(event, "ignore");
      return true;
    }
    if (PASSIVE_STATES.has(event.state)) {
      // The player owns the displayed turn until the last queued sentence finishes.
      deferredState = event;
      onEvent(event, "deferred_playback");
      return true;
    }
    if (event.state === "interrupted" || (event.state === "preparing" && event.turn_id === playingTurn)) {
      onEvent(event, "ignore");
      return true;
    }
    return false;
  }

  function recomputeTranscript() {
    const segments = Array.from(transcriptSegments.values());
    transcript = segments.map((segment) => segment.text).filter(Boolean).join("\n");
    transcriptDraft = segments.some((segment) => !segment.is_final);
  }

  function updateTranscript({ input_id, text, is_final }) {
    if (transcriptSealed && !transcriptSegments.has(input_id)) {
      transcriptSegments.clear();
      transcriptSealed = false;
    }
    if (is_final) {
      // 终稿替换本段所有未定稿草稿（预览与识别段可能使用不同 input_id）；
      // 此前已完成的终稿保留到下一段输入。
      for (const [id, segment] of transcriptSegments) {
        if (id !== input_id && !segment.is_final) transcriptSegments.delete(id);
      }
    }
    transcriptSegments.set(input_id, { text, is_final });
    recomputeTranscript();
  }

  function clearTranscriptDrafts() {
    let removed = false;
    for (const [id, segment] of transcriptSegments) {
      if (!segment.is_final) {
        transcriptSegments.delete(id);
        removed = true;
      }
    }
    if (removed) recomputeTranscript();
    else transcriptDraft = false;
  }

  function applyEvent(event) {
    if (disposed || !connected || event.v !== 1 || event.session_id !== bootstrap.session_id) return;
    if (event.type === "turn.cancel") {
      const result = cancelTurn(event.turn_id, event.reason, false);
      onEvent(event, result);
      return;
    }
    const turn = event.turn_id;
    const key = keyOf(turn, event.sentence_id);
    if (view.cancelled.has(turn) && event.type === "session.error") {
      onEvent(event, "drop_cancelled");
      return;
    }
    if (event.type === "reply.delta") {
      if (view.cancelled.has(turn)) {
        onEvent(event, "drop_cancelled");
        return;
      }
      if (turn !== view.turn) {
        onEvent(event, "ignore");
        return;
      }
      if (streamTurn !== turn) {
        streamTurn = turn;
        streamSeq = 0;
        streamText = "";
        streamFinal = false;
      }
      if (event.seq < streamSeq) {
        onEvent(event, "duplicate");
        return;
      }
      if (event.seq !== streamSeq) {
        onEvent(event, "stream_gap");
        return;
      }
      streamSeq += 1;
      if (typeof event.text === "string") streamText += event.text;
      if (event.is_final) streamFinal = true;
      publish("stream");
      onEvent(event, "handle");
      return;
    }
    if (event.type === "scene.set" && sceneLocked) {
      if (!turn) sceneBase = event.scene_id;
      onEvent(event, "scene_locked");
      return;
    }
    if (event.type === "turn.state" && !view.cancelled.has(turn)) {
      if (holdPlaybackState(event)) return;
      if (event.state === "preparing" && turn !== view.turn) {
        // 只有“新一轮开始生成”才允许顶掉旧回合；listening/waiting/ready/closing
        // 可能是同一段话或用户刚开口，绝不能因此取消正在播放的回复。
        if (head()?.turn === view.turn) cancelTurn(view.turn, "next_turn", false);
        turnExpression = turnExpressionTurn = undefined;
        resetStream();
        view.notice = "";
        view.noticeCode = "";
        replyProgress = null;
        view.caption = "";
        transcriptSealed = true;
        transcriptDraft = false;
      }
      // 服务端偶尔会带整轮表情（例如用户刚有新鲜视觉线索）。它只属于该轮，
      // 进入下一轮时已经清空；客户端本地的逐句计划仍然优先。
      const declared = expressionOf(event.expression);
      if (declared) {
        turnExpression = declared;
        turnExpressionTurn = turn;
      }
    }
    if (event.type === "reply.text") {
      if (receivedText.has(key)) return;
      if (turn !== view.turn && !view.cancelled.has(turn)) {
        onEvent(event, "ignore");
        return;
      }
    }
    if (event.type === "transcript" && transcriptSegments.get(event.input_id)?.is_final) return;
    const result = reduce(event);
    onEvent(event, result);
    if (result !== "handle") return;
    if (event.type === "turn.state") {
      if (event.state === "streaming" || event.state === "tts_preparing") streamState = event.state;
      else if (["ready", "interrupted", "interrupting", "cancelling", "closing"].includes(event.state)) streamState = null;
    }

    // 合同允许 turn.state speaking 带整轮表情；但正在播的那句已经锁定
    // 逐句计划，不能被整轮声明中途改脸。声明的表情仍然记在 turnExpression，
    // 供之后入队的句子使用。
    if (event.type === "turn.state" && event.state === "speaking"
        && expressionOf(event.expression)) {
      const entry = head();
      if (entry?.expression && view.playback === keyOf(entry.turn, entry.sentence)) {
        view.expression = entry.expression;
      }
    }

    if (event.type === "transcript" && event.is_final) onAudit?.({type:"input", kind:"语音"});
    if (event.type === "turn.state" && event.state === "preparing") onAudit?.({type:"preparing", turnId:turn});
    if (event.type === "turn.state" && streamTurn === turn
        && ["ready", "interrupted", "closing"].includes(event.state)) {
      resetStream();
    }
    switch (event.type) {
      case "reply.text": {
        onAudit?.({type:"text", turnId:turn});
        receivedText.add(key);
        const received = replyProgress?.turn === turn ? replyProgress.received + 1 : 1;
        replyProgress = replyProgress?.turn === turn
          ? { ...replyProgress, received }
          : { turn, received, current: 0, interrupted: false };
        const wasEmpty = queue.size === 0;
        const silent = event.voice_silent === true;
        queue.set(key, {
          key, turn, number: received, text: event.text, sentence: event.sentence_id,
          voice: audioOutput && !silent, silent, nextSeq: 0, frames: [],
          mediaGeneration: ++mediaSeq,
          // 表情计划随这句话入队锁定；没有出声（shown/取消）就不会启用。
          expression: sentenceExpression(turn, event.voice_style),
          fallback: degraded.has(turn) ? "当前语音服务暂不可用，已切换到字幕。" : undefined,
          errorCode: degraded.has(turn)
            ? (degradedCodes.get(turn) || "TTS_AUDIO_FAILED") : undefined,
        });
        if (wasEmpty) pump();
        break;
      }
      case "reply.audio": {
        const entry = queue.get(key);
        if (!entry?.voice || entry.fallback || entry.final || event.seq < entry.nextSeq) return;
        if (event.seq !== entry.nextSeq || (entry.rate && entry.rate !== event.sample_rate)) {
          fallback(turn, event.sentence_id, "语音块不完整，已显示字幕。");
          return;
        }
        try {
          const bytes = atob(event.data);
          const count = Math.floor(bytes.length / 2);
          if (Number.isFinite(count) && count > 0) entry.totalSamples = (entry.totalSamples || 0) + count;
        } catch { /* decodePcm will surface invalid frames */ }
        entry.nextSeq += 1;
        entry.rate = event.sample_rate;
        entry.final = event.is_last;
        entry.frames.push(event);
        if (entry === head()) pump();
        return;
      }
      case "session.error": {
        if (["ASR_UNAVAILABLE","AUDIO_GAP"].includes(event.code)) clearTranscriptDrafts();
        if (event.code === "AUDIO_GAP") {
          // 上行音频丢块只重置该段 ASR；提示“再说一次”，下行语音继续正常播放。
          view.notice = event.message || "音频序号不连续，已重新开始这一段，请再说一次。";
          break;
        }
        if (event.code !== "TTS_UNAVAILABLE") break;
        const reason = event.message || "当前语音服务暂不可用，已切换到字幕。";
        const sentence = event.sentence_id;
        // 合同允许 turn_id 与 sentence_id 独立省略；只带句子时按当前队列定位
        // 所属回合，不能把整条连接降级（句子 ID 只在回合内唯一）。
        const owner = turn
          || [...queue.values()].find((entry) => entry.sentence === sentence)?.turn;
        if (owner && sentence) fallback(owner, sentence, reason, "TTS_UNAVAILABLE");
        else if (owner) degradeTurn(owner, reason, "TTS_UNAVAILABLE");
        else {
          view.notice = reason;
          view.noticeCode = "TTS_UNAVAILABLE";
        }
        break;
      }
      case "transcript":
        updateTranscript(event);
        if (!view.notice) view.noticeCode = "";
        break;
      case "scene.set":
        sceneTurn = turn;
        if (!turn) sceneBase = event.scene_id;
        break;
    }
    publish();
  }

  function interrupt(reason = "barge_in", turn = getActiveTurn(), source = "语音") {
    if (turn && turn === view.turn) cancelTurn(turn, reason, true, source);
  }

  function getActiveTurn() {
    return head()?.turn ?? (["preparing", "streaming", "tts_preparing", "interrupting"].includes(view.state) ? view.turn : null);
  }

  function disconnect() {
    connected = false;
    openConnectionScope();
    for (const turn of new Set([view.turn, ...Array.from(queue.values(), (entry) => entry.turn)])) {
      cancelTurn(turn, "connection_closed", false);
    }
    view.state = "ready";
    view.expression = "neutral";
    turnExpression = turnExpressionTurn = undefined;
    resetStream();
    resetConnectionState();
    transcriptDraft = false;
    transcriptSealed = true;
    publish();
  }

  return {
    applyEvent, disconnect, interrupt, getActiveTurn, emit,
    ready() {
      connected = true;
      openConnectionScope();
      resetConnectionState();
      emit("session.ready", readyFields());
      publish();
    },
    // 内部接收函数（A053/A056/A057）：可离线/进程内适配器注入，也可由
    // 协商后的扩展通道调用。绑定当前连接代次、会话、回合、句子与媒体代次。
    receiveTimeline(raw) {
      const base = { accepted: false, stored: false, valid: 0, expired: 0, currentSample: null };
      if (disposed || !connected) return { ...base, reason: "not_connected" };
      if (!raw || typeof raw !== "object") {
        timeline.noteLate("bad_frame");
        return { ...base, reason: "bad_frame" };
      }
      if (raw.session_id !== undefined && raw.session_id !== bootstrap.session_id) {
        timeline.noteLate("stale_session");
        return { ...base, reason: "stale_session" };
      }
      if (raw.connection_epoch !== undefined && raw.connection_epoch !== connectionEpoch) {
        timeline.noteLate("stale_connection");
        return { ...base, reason: "stale_connection" };
      }
      const turnId = raw.turn_id;
      const sentenceId = raw.sentence_id;
      const entry = queue.get(keyOf(turnId, sentenceId));
      if (!entry) {
        timeline.noteLate("late_sentence");
        return { ...base, reason: "late_sentence" };
      }
      if (raw.media_generation !== undefined && raw.media_generation !== entry.mediaGeneration) {
        timeline.noteLate("stale_media");
        return { ...base, reason: "stale_media" };
      }
      if (entry.fallback || entry.silent || !entry.voice) {
        timeline.noteLate("no_audio_sentence");
        return { ...base, reason: "no_audio_sentence" };
      }
      if (raw.sample_rate !== undefined && entry.rate !== undefined && raw.sample_rate !== entry.rate) {
        timeline.noteLate("sample_rate_mismatch");
        timeline.complete({ turnId: entry.turn, sentenceId: entry.sentence });
        return { ...base, reason: "sample_rate_mismatch" };
      }
      const knownTotal = entry.final && Number.isInteger(entry.totalSamples) && entry.totalSamples > 0
        ? entry.totalSamples
        : (Number.isInteger(raw.total_samples) ? raw.total_samples : null);
      let currentSample = null;
      try {
        const position = player.positionAt?.(entry.turn, entry.sentence);
        if (position && Number.isFinite(position.sample)) currentSample = position.sample;
      } catch { /* fake players without positionAt simply have no playhead */ }
      const binding = timelineBinding(entry);
      const result = timeline.receive(binding, raw, {
        sampleRate: entry.rate ?? raw.sample_rate,
        totalSamples: knownTotal,
        currentSample,
      });
      return { ...base, ...result, currentSample };
    },
    timelineStats() {
      return { ...timeline.stats(), connectionEpoch, mediaSeq };
    },
    syncSceneContext() {
      if (disposed || !connected) return false;
      return emit("session.ready", readyFields());
    },
    refreshTts(data) {
      if (disposed || data?.session_id !== bootstrap.session_id || typeof data.features?.tts !== "boolean") return;
      // A refresh does not remount this session. Invalidate an in-flight
      // player.enable() if the voice disappears while permission is pending.
      bootstrap = { ...bootstrap, features: { ...bootstrap.features, tts: data.features.tts } };
      if (!data.features.tts || (voiceId && !data.voices?.some(v => v.id === voiceId))) {
        ++voiceRequest;
        voiceId = null;
        const wasPlaying = audioOutput;
        audioOutput = false;
        if (wasPlaying) emit("session.ready", readyFields());
        publish();
      }
    },
    async setVoice(value) {
      if (value && !bootstrap.features.tts) return false;
      const request = ++voiceRequest;
      if (value) {
        try {
          await player.enable?.();
        } catch (error) {
          if (disposed || request !== voiceRequest) return audioOutput;
          view.notice = "浏览器暂时无法播放语音，已启用字幕。";
          view.noticeCode = error?.code || "AUDIO_SUSPENDED";
          publish();
          return false;
        }
      }
      if (disposed || request !== voiceRequest) return audioOutput;
      audioOutput = value;
      emit("session.ready", readyFields());
      if (!value && head()?.voice) {
        for (const entry of queue.values()) if (entry.voice) entry.fallback = "对白已静音，已显示字幕。";
        pump();
      }
      return audioOutput;
    },
    async applyRolePreferences({ voiceId: nextVoiceId = null, audioOutput: wanted = false } = {}) {
      // 切角色/音色是一个原子动作：只发一帧 session.ready，旧音色和播报
      // 状态不会通过多次 setVoice/setVoiceId 分散提交。
      const request = ++voiceRequest;
      let desired = Boolean(wanted);
      if (desired) {
        if (!bootstrap.features?.tts) {
          desired = false;
          view.notice = "当前语音不可用，已使用字幕。";
        } else {
          try {
            await player.enable?.();
          } catch {
            if (disposed || request !== voiceRequest) return audioOutput;
            desired = false;
            view.notice = "浏览器暂时无法播放语音，已启用字幕。";
          }
        }
      }
      if (disposed || request !== voiceRequest) return audioOutput;
      voiceId = nextVoiceId || null;
      audioOutput = desired;
      emit("session.ready", readyFields());
      if (!desired && head()?.voice) {
        for (const entry of queue.values()) if (entry.voice) entry.fallback = "对白已静音，已显示字幕。";
        pump();
      }
      publish();
      return audioOutput;
    },
    setVolume(value) {
      player.setVolume?.(value);
    },
    setVoiceId(value) {
      if (!bootstrap.features.tts) return;
      voiceId = value || null;
      emit("session.ready", readyFields());
    },
    setRole() {
      emit("session.ready", readyFields());
    },
    // After the server rejects a combination it did not apply, restore the
    // local frozen selection without emitting another ready frame (the server
    // still holds the previous valid configuration).
    syncVoiceState({ voiceId: nextVoiceId = null, audioOutput: wanted = false } = {}) {
      voiceId = nextVoiceId || null;
      audioOutput = Boolean(wanted);
      publish();
    },
    setSceneLock(value) { sceneLocked = value; },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeout);
      player.dispose();
    },
  };
}
