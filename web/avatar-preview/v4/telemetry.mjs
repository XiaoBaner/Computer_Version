// v4 observability: bounded event log, per-turn latency timeline and the
// defense-panel snapshots (vision / scene / audio). Nothing here calls the
// network or stores anything persistent; it is view-only page telemetry.

export const DEFAULT_EVENT_LIMIT = 240;
export const DEFAULT_TURN_LIMIT = 40;
// 时间线端点只写一次；负值、非数字不回填当前时间，也不截成 0。
export const TIMING_KEYS = [
  'submitAt', 'firstDeltaAt', 'firstTextAt', 'firstAudioAt',
  'playbackStartedAt', 'firstSignalAt', 'captionShownAt', 'endedAt',
];
export const SENTENCE_STATES = ['started', 'ended', 'cancelled', 'shown', 'failed'];
const TIMING_KEY_SET = new Set(TIMING_KEYS);
const SENTENCE_STATE_SET = new Set(SENTENCE_STATES);
const TERMINAL_MISSING = ['started', 'ended', 'cancelled'];

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/** Validate a real callback time. Missing, negative and non-numeric stay null. */
export function checkTime(value) {
  if (value === undefined || value === null) return { ok: false, reason: 'missing_callback_time' };
  if (!finite(value)) return { ok: false, reason: 'invalid_callback_time' };
  if (value < 0) return { ok: false, reason: 'negative_value' };
  return { ok: true, value };
}

/** Client-observed latency in ms; null when either endpoint is missing. */
export function summarizeLatency(record = {}) {
  const diff = (from, to) => (finite(from) && finite(to) && to >= from ? Math.round(to - from) : null);
  return {
    submitToFirstDelta: diff(record.submitAt, record.firstDeltaAt),
    firstDeltaToFirstText: diff(record.firstDeltaAt, record.firstTextAt),
    firstTextToFirstAudio: diff(record.firstTextAt, record.firstAudioAt),
    firstAudioToPlayback: diff(record.firstAudioAt, record.playbackStartedAt),
    firstTextToPlayback: diff(record.firstTextAt, record.playbackStartedAt),
    submitToPlayback: diff(record.submitAt, record.playbackStartedAt),
    totalMs: diff(record.submitAt, record.endedAt),
  };
}

export function createTelemetry({
  now = () => Date.now(),
  eventLimit = DEFAULT_EVENT_LIMIT,
  turnLimit = DEFAULT_TURN_LIMIT,
} = {}) {
  const events = [];
  const turns = new Map();
  const sentences = new Map();
  const turnMissing = new Map();
  const sentenceMissing = new Map();
  const state = {
    vision: { algorithm: 'MediaPipe FaceLandmarker 468 + 本机表情/行为规则', cameraState: 'off' },
    scene: {},
    audio: {},
    model: { provider: 'streaming', deltaMode: true },
  };

  function log(source, type, data = {}) {
    const entry = { at: now(), source: String(source || 'app'), type: String(type || 'event'), ...data };
    events.push(entry);
    if (events.length > eventLimit) events.splice(0, events.length - eventLimit);
    return entry;
  }

  function ensureTurn(turnId) {
    let record = turns.get(turnId);
    if (!record) {
      record = { turnId, createdAt: now() };
      turns.set(turnId, record);
      while (turns.size > turnLimit) {
        const oldest = turns.keys().next().value;
        turns.delete(oldest);
        turnMissing.delete(oldest);
      }
    }
    return record;
  }

  function missingMap(turnId) {
    let map = turnMissing.get(turnId);
    if (!map) {
      map = {};
      turnMissing.set(turnId, map);
    }
    return map;
  }

  // 记录缺失/被拒原因；不携带任何正文。
  function markMissing(turnId, key, reason = 'not_measured') {
    if (!turnId || !key) return;
    ensureTurn(turnId);
    const map = missingMap(turnId);
    if (!map[key]) map[key] = reason;
  }

  function sentenceKey(turnId, sentenceId) {
    return String(turnId) + "\u0000" + String(sentenceId);
  }

  function ensureSentence(turnId, sentenceId) {
    const key = sentenceKey(turnId, sentenceId);
    let record = sentences.get(key);
    if (!record) {
      record = { turnId, sentenceId, callbacks: [], counts: {}, duplicates: 0 };
      sentences.set(key, record);
      while (sentences.size > turnLimit * 8) {
        const oldestKey = sentences.keys().next().value;
        sentences.delete(oldestKey);
        sentenceMissing.delete(oldestKey);
      }
    }
    return record;
  }

  function markSentenceMissing(turnId, sentenceId, stateName, reason = 'not_received') {
    if (!turnId || !sentenceId || !SENTENCE_STATE_SET.has(stateName)) return;
    ensureSentence(turnId, sentenceId);
    const key = sentenceKey(turnId, sentenceId);
    let map = sentenceMissing.get(key);
    if (!map) {
      map = {};
      sentenceMissing.set(key, map);
    }
    if (!map[stateName]) map[stateName] = reason;
  }

  function turn(turnId, fields = {}) {
    if (!turnId) return null;
    const record = ensureTurn(turnId);
    for (const [key, value] of Object.entries(fields)) {
      if (TIMING_KEY_SET.has(key)) {
        if (record[key] != null) continue;               // 合法 0 也不能被覆盖
        if (value === undefined || value === null) continue;
        const checked = checkTime(value);
        if (!checked.ok) {
          markMissing(turnId, key, checked.reason);
          continue;
        }
        record[key] = checked.value;
        continue;
      }
      // 首播等时间线端点只写一次：后到的句子不能覆盖首个真实回调。
      if (value !== undefined && record[key] == null) record[key] = value;
    }
    return record;
  }

  // 每句一条时间线：真实回调（started/ended/cancelled/shown/failed）各记一次。
  // callbackAt 缺失或非法时 at 保持 null 并记原因，绝不回填当前时间。
  function sentence(turnId, sentenceId, stateName, fields = {}) {
    if (!turnId || !sentenceId || !stateName) return null;
    const record = ensureSentence(turnId, sentenceId);
    if (record.counts[stateName]) {
      record.duplicates += 1;
      return record;
    }
    const checked = checkTime(fields.callbackAt);
    const callback = { state: stateName, at: checked.ok ? checked.value : null };
    if (!checked.ok) callback.missingAt = fields.reason || checked.reason;
    if (finite(fields.signalAt) && fields.signalAt >= 0) callback.signalAt = fields.signalAt;
    else if (fields.signalAt !== undefined && fields.signalAt !== null && !checkTime(fields.signalAt).ok) {
      callback.missingSignalAt = checkTime(fields.signalAt).reason;
    } else if (fields.missingSignal && callback.signalAt === undefined) {
      callback.missingSignalAt = fields.missingSignal;
    }
    if (finite(fields.tMs) && fields.tMs >= 0) callback.tMs = fields.tMs;
    else if (fields.tMs !== undefined && fields.tMs !== null && !checkTime(fields.tMs).ok) {
      callback.missingTMs = checkTime(fields.tMs).reason;
    }
    record.callbacks.push(callback);
    record.counts[stateName] = 1;
    return record;
  }

  function finishTurn(turnId, fields = {}) {
    if (!turnId) return null;
    const record = turn(turnId, { endedAt: now(), ...fields });
    record.latency = summarizeLatency(record);
    return record;
  }

  function setVision(patch = {}) { Object.assign(state.vision, patch); return { ...state.vision }; }
  function setScene(patch = {}) { Object.assign(state.scene, patch); return { ...state.scene }; }
  function setAudio(patch = {}) { Object.assign(state.audio, patch); return { ...state.audio }; }
  function setModel(patch = {}) { Object.assign(state.model, patch); return { ...state.model }; }

  function snapshotSentences() {
    return [...sentences.values()].map((record) => {
      const key = sentenceKey(record.turnId, record.sentenceId);
      const explicit = sentenceMissing.get(key) || {};
      const callbacks = record.callbacks.map((callback) => ({ ...callback }));
      const first = (name) => callbacks.find((callback) => callback.state === name) || null;
      const missing = {};
      for (const name of TERMINAL_MISSING) {
        const callback = first(name);
        if (!callback) missing[name] = explicit[name] || 'not_received';
        else if (callback.at === null) missing[name] = callback.missingAt || 'missing_callback_time';
        else missing[name] = null;
      }
      return {
        turnId: record.turnId,
        sentenceId: record.sentenceId,
        callbacks,
        counts: { ...record.counts },
        duplicates: record.duplicates,
        started: first('started'),
        ended: first('ended'),
        cancelled: first('cancelled'),
        shown: first('shown'),
        failed: first('failed'),
        missing,
      };
    });
  }

  function snapshot() {
    return {
      now: now(),
      events: events.slice(),
      turns: [...turns.values()].slice().reverse().map((record) => {
        const explicit = turnMissing.get(record.turnId) || {};
        const missing = {};
        for (const key of TIMING_KEYS) {
          if (record[key] == null) missing[key] = explicit[key] || 'not_measured';
        }
        return {
          ...record,
          missing,
          latency: record.latency || summarizeLatency(record),
        };
      }),
      sentences: snapshotSentences(),
      vision: { ...state.vision },
      scene: { ...state.scene },
      audio: { ...state.audio },
      model: { ...state.model },
    };
  }

  function clear() {
    events.length = 0;
    turns.clear();
    sentences.clear();
    turnMissing.clear();
    sentenceMissing.clear();
  }

  return {
    log, turn, sentence, finishTurn, ensureTurn, markMissing, markSentenceMissing,
    setVision, setScene, setAudio, setModel, snapshot, clear,
  };
}
