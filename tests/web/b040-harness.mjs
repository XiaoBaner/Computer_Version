// B040 音频/时序 FLOW 确定性替身：真实 player.mjs + live-session.mjs + 可核对
// 的 AudioContext/输出时钟/Worklet 块。它不是浏览器或真机测量；输出块能量
// 由“实际已排期 PCM + 实际 startAt”按输出采样率计算，供 A056/A057 对照。
import { createPlayer as createBrowserPlayer } from "../../web/avatar-preview/player.mjs";
import { mount } from "../../web/avatar-preview/live-session.mjs";

const original = {
  performance: globalThis.performance,
  AudioContext: globalThis.AudioContext,
  AudioWorkletNode: globalThis.AudioWorkletNode,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};

export function restoreAudioGlobals() {
  if (original.performance === undefined) delete globalThis.performance;
  else Object.defineProperty(globalThis, "performance", { configurable: true, value: original.performance });
  for (const key of ["AudioContext", "AudioWorkletNode", "setInterval", "clearInterval"]) {
    if (original[key] === undefined) delete globalThis[key];
    else globalThis[key] = original[key];
  }
}

export function installAudioDouble({ outputRate = 48000, base = 100000 } = {}) {
  const env = {
    outputRate, base, now: 0, state: "running", sources: [], nodes: [], contexts: [],
    tickFn: null, listeners: [], pendingMeta: [], closed: false,
  };
  Object.defineProperty(globalThis, "performance", {
    configurable: true, value: { now: () => env.base + env.now },
  });
  globalThis.AudioContext = class {
    constructor() {
      env.contexts.push(this);
      this.sampleRate = outputRate;
      this.audioWorklet = { addModule: async () => {} };
    }
    get state() { return env.state; }
    set state(value) { env.state = value; }
    get currentTime() { return env.now / 1000; }
    getOutputTimestamp() { return { contextTime: env.now / 1000, performanceTime: env.base + env.now }; }
    async resume() { env.state = "running"; }
    addEventListener() {}
    createBuffer(channels, length, rate) {
      const pcm = new Float32Array(length);
      let meta = env.pendingMeta.shift() ?? null;
      if (!meta || meta.N !== length || meta.rate !== rate) {
        const index = env.pendingMeta.findIndex((item) => item && item.N === length && item.rate === rate);
        if (index >= 0) meta = env.pendingMeta.splice(index, 1)[0];
      }
      return { duration: length / rate, sampleRate: rate, rate, length, pcm, meta, getChannelData: () => pcm };
    }
    createBufferSource() {
      return {
        buffer: null, onended: null, startAt: null, endAt: null, stopped: false, disconnected: false,
        connect() {}, disconnect() { this.disconnected = true; },
        stop() { this.stopped = true; },
        start(when) {
          this.startAt = when;
          this.endAt = when + (this.buffer?.duration ?? 0);
          env.sources.push(this);
        },
      };
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    async close() { env.closed = true; }
  };
  globalThis.AudioWorkletNode = class {
    constructor(context) { this.context = context; this.port = { onmessage: null }; env.nodes.push(this); }
    connect() {}
    disconnect() {}
  };
  globalThis.setInterval = (fn) => { env.tickFn = fn; return 1; };
  globalThis.clearInterval = () => { env.tickFn = null; };
  return env;
}

// 按输出采样率与实际排期的源块计算一个 16ms 输出块，公式与 speech-meter
// 一致：RMS 能量、首末有效样点（|s|>=0.001）、音色斜率。
export function computeBlock(env, prevMs, nowMs) {
  const rate = env.outputRate;
  const frames = Math.max(1, Math.round((nowMs - prevMs) * rate / 1000));
  let squares = 0;
  let slope = 0;
  let previous = 0;
  let firstSignal = null;
  let lastSignal = null;
  for (let index = 0; index < frames; index += 1) {
    const t = (prevMs + ((index + 0.5) * (nowMs - prevMs)) / frames) / 1000;
    let value = 0;
    for (const source of env.sources) {
      if (source.stopped || !source.buffer) continue;
      if (t >= source.startAt && t < source.endAt) {
        const sourceRate = source.buffer.sampleRate ?? source.buffer.rate;
        const pos = Math.floor((t - source.startAt) * sourceRate);
        const pcm = source.buffer.pcm;
        value = pcm[Math.max(0, Math.min(pcm.length - 1, pos))] || 0;
        break;
      }
    }
    squares += value * value;
    slope += (value - previous) ** 2;
    previous = value;
    if (Math.abs(value) >= 0.001) {
      if (firstSignal === null) firstSignal = t;
      lastSignal = t + 1 / rate;
    }
  }
  return {
    observedTo: nowMs / 1000,
    firstSignal,
    lastSignal,
    level: Math.min(1, 4 * Math.sqrt(squares / frames)),
    tone: squares > 1e-8 ? Math.min(1, (Math.sqrt(slope / squares) * rate) / 13500) : 0.45,
  };
}

export function stepTick(env, stepMs = 16, { block = true } = {}) {
  const prev = env.now;
  env.now += stepMs;
  if (block) {
    const data = computeBlock(env, prev, env.now);
    env.nodes[env.nodes.length - 1]?.port.onmessage?.({ data });
  }
  env.tickFn?.();
}

export function makeSpeech({ rate, segments }) {
  const total = segments.reduce((sum, item) => sum + item.samples, 0);
  const pcm = new Int16Array(total);
  let offset = 0;
  for (const segment of segments) {
    const amplitude = segment.amplitude ?? 0;
    for (let index = 0; index < segment.samples; index += 1) {
      pcm[offset + index] = index % 2 === 0 ? amplitude : -amplitude;
    }
    offset += segment.samples;
  }
  return {
    pcm,
    samples: total,
    data: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64"),
  };
}

export function chunkSpeech(speech, chunkSamples, sentence, rate) {
  const chunks = [];
  const pcm = speech.pcm;
  for (let start = 0, seq = 0; start < pcm.length; start += chunkSamples, seq += 1) {
    const end = Math.min(pcm.length, start + chunkSamples);
    const last = end >= pcm.length;
    chunks.push({
      seq,
      is_last: last,
      sample_rate: rate,
      codec: "pcm_s16le",
      data: Buffer.from(pcm.buffer, pcm.byteOffset + start * 2, (end - start) * 2).toString("base64"),
      meta: { sentence, n0: start, N: end - start, rate, seq },
    });
  }
  return chunks;
}

export function expectedSampleAt(env, sentence, time) {
  for (const source of env.sources) {
    const meta = source.buffer?.meta;
    if (!meta || meta.sentence !== sentence) continue;
    if (time >= source.startAt && time < source.endAt) {
      const offset = Math.floor((time - source.startAt) * meta.rate);
      return { sample: meta.n0 + Math.max(0, Math.min(meta.N - 1, offset)), meta, source };
    }
  }
  return null;
}

export function createTimelineSession({ outputRate = 48000, voice = "B", base = 100000 } = {}) {
  const env = installAudioDouble({ outputRate, base });
  const sent = [];
  const views = [];
  const events = [];
  const levelCalls = [];
  let player;
  let currentView;
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true }, voice,
      voices: [{ id: voice, name: "测试音色" }], role_voices: { psyche: [voice] } },
    (message) => { sent.push(message); return true; },
    {
      streaming: true,
      onView(next) { currentView = next; views.push(next); },
      onEvent(event, result) { events.push({ type: event.type, result }); },
      createPlayer(options) {
        player = createBrowserPlayer({
          ...options,
          onLevel: (...args) => {
            levelCalls.push({
              turn: args[0], sentence: args[1], level: args[2], time: args[3],
              tone: args[4], position: args[5] ?? null, atMs: env.now,
            });
            options.onLevel(...args);
          },
        });
        return player;
      },
    },
  );
  const emit = (turn, type, fields = {}) => session.applyEvent({
    v: 1, session_id: "S", turn_id: turn, type, ...fields,
  });
  const emitAudio = (turn, sentence, chunk) => {
    const { meta, ...frame } = chunk;
    env.pendingMeta.push(meta ?? { sentence, n0: 0, N: 0, rate: frame.sample_rate, seq: frame.seq });
    emit(turn, "reply.audio", { sentence_id: sentence, ...frame });
  };
  return {
    env, session, sent, views, events, levelCalls,
    player: () => player,
    view: () => currentView,
    emit,
    emitAudio,
    snap: () => {
      const view = currentView || {};
      return {
        state: view.state, playback: view.playback, mouth: view.mouth,
        mouthLevel: view.mouthLevel, jawLevel: view.jawLevel, mouthTone: view.mouthTone,
        caption: view.caption, notice: view.notice,
      };
    },
    receipts: () => sent.filter((message) => message.type === "reply.playback"),
  };
}
