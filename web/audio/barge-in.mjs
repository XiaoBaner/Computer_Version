// 自动监听插话门（01.2 第 2 条 / T003–T006）。
//
// 自动监听且助手正在播报时，20 ms 帧先进入本地环形区（最多 6 帧 = 120 ms），
// 不直接上行。连续超过阈值达到 holdMs（且冷却已过）才确认插话：
//   1. 先回调 interrupt（调用方负责 stop + 本地调度失效 + cancel）；
//   2. 再把候选帧按原始顺序补发，触发帧只发一次；
//   3. 确认后的后续帧直通（带 bypassSuppress，直到该轮结束）。
// 边界：level 必须严格大于 threshold（恰等于阈值不算起音）；
// 冷却必须严格大于 cooldownMs（700 ms 不重触发，701 ms 可以）；
// 没有活动轮时绝不触发；轮次结束/更换时清空环形区，旧帧不得跨轮。
export function createBargeInGate({
  threshold = 0.02,
  holdMs = 60,
  cooldownMs = 700,
  frameMs = 20,
  maxFrames = 6,
} = {}) {
  let loudMs = 0;
  let lastInterruptAt = -Infinity;
  let ring = [];
  let flushing = false;
  let flushingTurn = null;
  let suppressedSeen = false;

  function reset() {
    loudMs = 0;
    ring = [];
    flushing = false;
    flushingTurn = null;
    suppressedSeen = false;
  }

  /**
   * @param {object} input
   * @param {number} input.level  该帧 RMS
   * @param {object} input.payload 要交给 onAudio 的帧（t_ms/sample_rate/codec/data）
   * @param {number} input.tMs    该帧媒体时间
   * @param {string|null} input.turnId 当前活动轮；null 表示没有活动回复
   * @param {boolean} input.auto  允许自动监听（autoListen）时为 true
   * @returns {{interrupt: string|null, emit: Array<{payload: object, meta: object}>}}
   */
  function process({ level = 0, payload, tMs = 0, turnId = null, auto = false } = {}) {
    const loud = level > threshold; // 恰好等于阈值不算起音

    if (!turnId) {
      // 正常播完 / 取消 / 断线后不再有活动轮：清空候选，不跨轮补发。
      ring = [];
      flushing = false;
      flushingTurn = null;
    } else if (flushing && flushingTurn !== turnId) {
      flushing = false;
      flushingTurn = null;
    }

    const suppressed = Boolean(auto && turnId && !flushing);
    if (suppressed) {
      ring.push(payload);
      if (ring.length > maxFrames) ring.splice(0, ring.length - maxFrames);
      suppressedSeen = true;
      loudMs = loud ? loudMs + frameMs : 0;
      if (loudMs >= holdMs) {
        loudMs = 0;
        if (tMs - lastInterruptAt > cooldownMs) {
          lastInterruptAt = tMs;
          flushing = true;
          flushingTurn = turnId;
          const candidates = ring.splice(0);
          return {
            interrupt: turnId,
            emit: candidates.map((p, i) => ({
              payload: p,
              meta: i === 0
                ? { batchStart: true, bypassSuppress: true }
                : { bypassSuppress: true },
            })),
          };
        }
      }
      return { interrupt: null, emit: [] };
    }

    // 直通：手动麦克风、没有活动回复，或插话确认后的新输入批次。
    if (ring.length) ring = [];
    loudMs = loud ? loudMs + frameMs : 0;
    let interrupt = null;
    if (loudMs >= holdMs) {
      loudMs = 0;
      if (turnId && tMs - lastInterruptAt > cooldownMs) {
        lastInterruptAt = tMs;
        interrupt = turnId;
      }
    }
    const meta = {};
    if (flushing) meta.bypassSuppress = true;
    if (suppressedSeen) {
      suppressedSeen = false;
      meta.batchStart = true;
    }
    return { interrupt, emit: [{ payload, meta }] };
  }

  return {
    process,
    reset,
    get bufferSize() { return ring.length; },
    get loudMs() { return loudMs; },
    get lastInterruptAt() { return lastInterruptAt; },
  };
}

/** 便于测试/诊断：把 Framer 产出的 Float32Array 帧变成协议 input.audio 字段。 */
export function framePayload(frame, tMs, { float32ToInt16, bytesToBase64, sampleRate }) {
  const i16 = float32ToInt16(frame);
  return {
    t_ms: tMs,
    sample_rate: sampleRate,
    codec: "pcm_s16le",
    data: bytesToBase64(new Uint8Array(i16.buffer)),
  };
}
