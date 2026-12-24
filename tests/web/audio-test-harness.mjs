// Deterministic WebAudio double for player/live-session Node tests.
// Not a browser or device measurement: it exposes scheduled sources, context
// state and meter blocks so the real player and live-session logic can be
// driven without hardware.
import { mount } from "../../web/avatar-preview/live-session.mjs";

export const audioEnv = {
  base: 100000,
  now: 0,
  state: "running",
  sources: [],
  nodes: [],
  contexts: [],
  tickFn: null,
  stateListeners: [],
  resumeError: null,
  keepSuspended: false,
};

let installed = false;

export function installAudioEnv() {
  if (installed) return audioEnv;
  installed = true;
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { now: () => audioEnv.base + audioEnv.now },
  });
  globalThis.AudioContext = class {
    constructor() {
      this.listeners = [];
      audioEnv.contexts.push(this);
    }
    get state() { return audioEnv.state; }
    get currentTime() { return audioEnv.now / 1000; }
    getOutputTimestamp() {
      return { contextTime: audioEnv.now / 1000, performanceTime: audioEnv.base + audioEnv.now };
    }
    audioWorklet = { addModule: async () => {} };
    async resume() {
      if (audioEnv.resumeError) throw audioEnv.resumeError;
      if (!audioEnv.keepSuspended) audioEnv.state = "running";
    }
    addEventListener(type, fn) {
      if (type !== "statechange") return;
      this.listeners.push(fn);
      audioEnv.stateListeners.push(fn);
    }
    createBuffer(channels, length, rate) {
      const pcm = new Float32Array(length);
      return { duration: length / rate, rate, length, pcm, getChannelData: () => pcm };
    }
    createBufferSource() {
      const source = {
        buffer: null, onended: null, started: false, startAt: null, stopCalls: 0,
        stopped: false, connects: 0, disconnectCalls: 0, disconnected: false,
        connect() { this.connects += 1; },
        disconnect() { this.disconnected = true; this.disconnectCalls += 1; },
        stop() { this.stopCalls += 1; this.stopped = true; },
        start(when) { this.started = true; this.startAt = when; audioEnv.sources.push(this); },
      };
      return source;
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    async close() { this.closed = true; }
  };
  globalThis.AudioWorkletNode = class {
    constructor(context) {
      this.context = context;
      this.port = { onmessage: null };
      this.disconnected = false;
      audioEnv.nodes.push(this);
    }
    connect() {}
    disconnect() { this.disconnected = true; }
  };
  globalThis.setInterval = (fn) => { audioEnv.tickFn = fn; return 1; };
  globalThis.clearInterval = () => { audioEnv.tickFn = null; };
  return audioEnv;
}

export function resetAudioEnv() {
  audioEnv.now = 0;
  audioEnv.state = "running";
  audioEnv.sources.length = 0;
  audioEnv.nodes.length = 0;
  audioEnv.contexts.length = 0;
  audioEnv.tickFn = null;
  audioEnv.stateListeners.length = 0;
  audioEnv.resumeError = null;
  audioEnv.keepSuspended = false;
}

export function advance(ms) { audioEnv.now += ms; }
export function tick() { audioEnv.tickFn?.(); }
export function fireStateChange(state) {
  audioEnv.state = state;
  for (const fn of [...audioEnv.stateListeners]) fn();
}
export function pushBlock(block) {
  const node = audioEnv.nodes[audioEnv.nodes.length - 1];
  if (!node) throw new Error("no AudioWorkletNode yet");
  node.port.onmessage?.({ data: block });
}

export function tone(count, amplitude = 1200) {
  return new Int16Array(count).fill(amplitude);
}
export function silence(count) {
  return new Int16Array(count);
}
export function pcmFrame(sentence_id, seq, samples, is_last, sample_rate = 16000) {
  const bytes = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) bytes.writeInt16LE(samples[i], i * 2);
  return {
    sentence_id, seq, sample_rate, codec: "pcm_s16le",
    data: bytes.toString("base64"), is_last,
  };
}
export function rawFrame(sentence_id, seq, bytes, is_last, sample_rate = 16000) {
  return {
    sentence_id, seq, sample_rate, codec: "pcm_s16le",
    data: Buffer.from(bytes).toString("base64"), is_last,
  };
}

export async function createSession({ voice = "B" } = {}) {
  installAudioEnv();
  resetAudioEnv();
  const sent = [], views = [], events = [];
  let current;
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true }, voice,
      voices: [{ id: voice, name: "小红" }], role_voices: { psyche: [voice] } },
    (message) => { sent.push(message); return true; },
    {
      streaming: true,
      onView(next) { current = next; views.push(next); },
      onEvent(event, result) {
        events.push({ type: event.type, state: event.state, reason: event.reason,
          turn: event.turn_id, sentence: event.sentence_id, result });
      },
      sceneContext: () => ({ role: "psyche", scene_id: "default" }),
    },
  );
  session.ready();
  await session.setVoice(true);
  const emit = (turn, type, data = {}) => session.applyEvent({
    v: 1, session_id: "S", turn_id: turn, type, ...data,
  });
  return { session, sent, views, events, view: () => current, emit };
}
