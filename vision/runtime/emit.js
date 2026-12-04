/**
 * 传输层辅助：把观察值补齐协议头与连续序号。
 *
 * 依据 docs/weekend-modules.md §5：
 *   "回调提供观察字段，传输层补协议头和连续序号。"
 * 依据 docs/weekend-wire.md §4：
 *   "上行音频与视觉在同一逻辑会话内分别递增，重连延续计数。"
 */

export const VISION_EVENTS = new Set(["mouth_motion", "head_turn", "model_result", "unavailable"]);
export const QUALITIES = new Set(["good", "low", "unavailable"]);

/**
 * 视觉契约第 2 版的事件集合。上行前需要服务端在 bootstrap 声明支持。
 */
export const VISION_EVENTS_V2 = new Set([...VISION_EVENTS, "affect_state"]);

/** 会话内单调递增的序号；重连时由调用方保留实例继续计数。 */
export function createSeqCounter(start = 0) {
  let seq = start;
  return {
    next() {
      const value = seq;
      seq += 1;
      return value;
    },
    get value() {
      return seq;
    },
    /** 重连沿用计数，不重置为 0 */
    set(value) {
      seq = value;
    },
  };
}

/**
 * @param {{t_ms:number,event:string,quality:string,confidence:number,labels?:object[],model_version?:string,classification_status?:string}} observation
 * @param {{sessionId:string, seq:number, v?:number}} context
 */
export function toVisionFrame(observation, context, { contractVersion = 1 } = {}) {
  const frame = {
    v: context.v ?? 1,
    type: "vision.event",
    session_id: context.sessionId,
    seq: context.seq,
    t_ms: Math.round(observation.t_ms),
    event: observation.event,
    confidence: observation.confidence,
    quality: observation.quality,
  };
  if (observation.labels !== undefined) frame.labels = observation.labels;
  if (observation.model_version !== undefined) frame.model_version = observation.model_version;
  if (observation.classification_status !== undefined) frame.classification_status = observation.classification_status;

  // 过程量（regions/asym/intensity/affect/events/blink/gaze/head/生命周期…）只在 v2 发。
  // 兼容旧服务端时，保留原来的 v1 字段。
  if (Number(contractVersion) >= 2) {
    for (const key of EXTENDED_KEYS) {
      if (observation[key] !== undefined) frame[key] = observation[key];
    }
  }
  return assertVisionFrame(frame);
}

/** 契约 v1 对 vision.event 允许的字段（common + required + optional），按 events.v1.json 推导 */
export const V1_FRAME_KEYS = Object.freeze([
  "v", "type", "session_id",
  "seq", "t_ms", "event", "confidence", "quality",
  "labels", "model_version", "classification_status",
]);

/** 过程量字段名（与服务端契约升版 proposal 保持一致）。 */
export const EXTENDED_KEYS = [
  "regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head",
  "emission_status", "label_version", "source", "baseline_frames",
  // 事件生命周期（FR1「事件带 start/peak/end」）：契约 v1 服务端忽略，v2 生效
  "phase", "start_ms", "peak_ms", "peak_value", "end_ms", "duration_ms",
];

/**
 * 与 tools/replay_contract.py 的校验规则保持一致，提前在浏览器里报错，
 * 免得把不合规的帧发到服务端才被拒。
 */
export function assertVisionFrame(frame, { allowedEvents = VISION_EVENTS } = {}) {
  const fail = (msg) => {
    throw new Error(`vision.event 不合规: ${msg}`);
  };
  if (frame.v !== 1) fail("v 必须为 1");
  if (frame.type !== "vision.event") fail("type 必须为 vision.event");
  if (typeof frame.session_id !== "string" || frame.session_id.length === 0) fail("session_id 不能为空");
  if (!Number.isInteger(frame.seq) || frame.seq < 0) fail("seq 必须是非负整数");
  if (!Number.isInteger(frame.t_ms) || frame.t_ms < 0) fail("t_ms 必须是非负整数");
  if (!allowedEvents.has(frame.event)) fail(`event 不在枚举内: ${frame.event}`);
  if (!QUALITIES.has(frame.quality)) fail(`quality 不在枚举内: ${frame.quality}`);
  if (!Number.isFinite(frame.confidence) || frame.confidence < 0 || frame.confidence > 1) fail("confidence 必须在 0..1");
  if (frame.classification_status !== undefined &&
      (frame.event !== "model_result" || !["ok", "unknown"].includes(frame.classification_status))) {
    fail("classification_status 仅用于 model_result，取 ok 或 unknown");
  }
  if (frame.event === "unavailable") {
    if (frame.quality !== "unavailable") fail("unavailable 事件的 quality 必须为 unavailable");
    if (frame.confidence !== 0) fail("unavailable 事件的 confidence 必须为 0");
  }
  if (frame.event === "model_result") {
    if (typeof frame.model_version !== "string" || frame.model_version.length === 0) {
      fail("model_result 必须带非空 model_version");
    }
    // 弱证据时允许 labels 为空，但必须显式声明 emission_status="unknown"（"没看清"是合法输出）
    const weak = frame.emission_status === "unknown";
    if (weak) {
      if (!Array.isArray(frame.labels)) fail("emission_status=unknown 时 labels 必须是数组（可为空）");
    } else if (!Array.isArray(frame.labels) || frame.labels.length === 0) {
      fail("model_result 必须带非空 labels（或用 emission_status=unknown 明确表示没看清）");
    }
    for (const item of frame.labels ?? []) {
      if (typeof item.label_id !== "string" || item.label_id.length === 0) fail("labels[].label_id 不能为空");
      if (!Number.isFinite(item.score) || item.score < 0 || item.score > 1) fail("labels[].score 必须在 0..1");
    }
    if (frame.emission_status !== undefined && !["ok", "unknown"].includes(frame.emission_status)) {
      fail("emission_status 只能取 ok 或 unknown");
    }
    if (frame.affect !== undefined) {
      const affect = frame.affect;
      if (!Number.isFinite(affect.valence) || affect.valence < -1 || affect.valence > 1) {
        fail("affect.valence 必须在 -1..1");
      }
      if (!Number.isFinite(affect.arousal) || affect.arousal < 0 || affect.arousal > 1) {
        fail("affect.arousal 必须在 0..1");
      }
      if (!Number.isFinite(affect.confidence) || affect.confidence < 0 || affect.confidence > 1) {
        fail("affect.confidence 必须在 0..1");
      }
      if (typeof affect.source !== "string" || !affect.source) fail("affect 必须带 source");
    }
    if (frame.events !== undefined && !Array.isArray(frame.events)) fail("events 必须是数组");
  }
  if (frame.event === "affect_state") {
    // 契约 v2：过程量的独立事件（12–15 Hz），见 vision/docs/contract-v2-proposal.md
    if (frame.quality === "unavailable") fail("affect_state 不应在 unavailable 质量下发送");
    const affect = frame.affect;
    if (!affect || typeof affect !== "object") fail("affect_state 必须带 affect");
    if (!Number.isFinite(affect.valence) || affect.valence < -1 || affect.valence > 1) {
      fail("affect.valence 必须在 -1..1");
    }
    if (!Number.isFinite(affect.arousal) || affect.arousal < 0 || affect.arousal > 1) {
      fail("affect.arousal 必须在 0..1");
    }
    if (!Number.isFinite(affect.confidence) || affect.confidence < 0 || affect.confidence > 1) {
      fail("affect.confidence 必须在 0..1");
    }
    if (typeof affect.source !== "string" || !affect.source) fail("affect 必须带 source");
    if (frame.events !== undefined && !Array.isArray(frame.events)) fail("events 必须是数组");
  }
  return frame;
}

/**
 * 由 tracker 的过程量构造 `affect_state` 帧（契约 v2）。
 * 仅在服务端声明支持视觉契约第 2 版时发送。
 */
export function toAffectStateFrame(state, context) {
  return assertVisionFrame({
    v: context.v ?? 1,
    type: "vision.event",
    session_id: context.sessionId,
    seq: context.seq,
    ...toAffectObservation(state),
  }, { allowedEvents: VISION_EVENTS_V2 });
}

export function toAffectObservation(state) {
  const affect = state?.affect;
  if (!affect) throw new Error("toAffectStateFrame: 需要带 affect 的过程量");
  const frame = {
    t_ms: Math.round(state.t_ms),
    event: "affect_state",
    quality: state.quality ?? "good",
    confidence: affect.confidence,
  };
  for (const key of EXTENDED_KEYS) {
    if (state[key] !== undefined) frame[key] = state[key];
  }
  return frame;
}

/** 重连时把 seq 从服务端回执或本地持久化里恢复出来。 */
export function restoreSeq(stored, frame) {
  const counter = createSeqCounter(Number.isInteger(stored) ? stored : 0);
  if (frame) assertVisionFrame(frame);
  return counter;
}
