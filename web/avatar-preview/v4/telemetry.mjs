// v4 observability: bounded event log, per-turn latency timeline and the
// defense-panel snapshots (vision / scene / audio). Nothing here calls the
// network or stores anything persistent; it is view-only page telemetry.

export const DEFAULT_EVENT_LIMIT = 240;
export const DEFAULT_TURN_LIMIT = 40;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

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
      }
    }
    return record;
  }

  function turn(turnId, fields = {}) {
    if (!turnId) return null;
    const record = ensureTurn(turnId);
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) record[key] = value;
    }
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

  function snapshot() {
    return {
      now: now(),
      events: events.slice(),
      turns: [...turns.values()].slice().reverse().map((record) => ({
        ...record,
        latency: record.latency || summarizeLatency(record),
      })),
      vision: { ...state.vision },
      scene: { ...state.scene },
      audio: { ...state.audio },
      model: { ...state.model },
    };
  }

  function clear() {
    events.length = 0;
    turns.clear();
  }

  return { log, turn, finishTurn, ensureTurn, setVision, setScene, setAudio, setModel, snapshot, clear };
}
