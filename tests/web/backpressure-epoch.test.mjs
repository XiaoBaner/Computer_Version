import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnection } from "../../web/avatar-preview/connection.mjs";
import { bindDevices } from "../../web/avatar-preview/devices.mjs";

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  emit(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn(event);
  }
  open() { this.readyState = FakeSocket.OPEN; this.emit("open"); }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = FakeSocket.CLOSED; this.emit("close"); }
}

const CATALOG = { version: 1, types: { scene: { enum: ["default"] } }, events: {} };

function installBrowserGlobals() {
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket;
  globalThis.location = new URL("http://127.0.0.1:8422/web/avatar-preview/v4/index.html");
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { v: 1, session_id: "S1", ws_path: "/ws/session", scene_id: "default", features: { tts: false } };
    },
  });
}

test("backpressure drops a frame without consuming its transport seq (P0-01)", async (t) => {
  installBrowserGlobals();
  let send;
  const connection = createConnection({
    catalog: CATALOG,
    mount(_data, sendFn) {
      send = sendFn;
      return {
        ready() { send({ type: "session.ready", audio_output: false }); },
        emit(type, fields) { return send({ type, ...fields }); },
        applyEvent() {}, disconnect() {}, dispose() {},
      };
    },
    onStatus() {},
  });
  t.after(() => connection.dispose());
  await connection.open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const socket = FakeSocket.instances[0];
  socket.open();
  assert.equal(socket.sent[0].type, "session.ready");

  const frame = (tMs) => ({ type: "input.audio", t_ms: tMs, sample_rate: 16000, codec: "pcm_s16le", data: "AAA=" });
  socket.bufferedAmount = 90_001;
  assert.equal(send(frame(0)), false, "first frame is dropped under backpressure");
  assert.equal(socket.sent.filter((m) => m.type === "input.audio").length, 0);
  assert.equal(connection.audioStats().droppedAudioFrames, 1);
  socket.bufferedAmount = 0;
  for (let i = 1; i <= 3; i += 1) assert.equal(send(frame(i * 20)), true);

  const audio = socket.sent.filter((m) => m.type === "input.audio");
  assert.deepEqual(audio.map((m) => m.seq), [0, 1, 2], "seq must stay contiguous after the dropped frame");
  assert.deepEqual(audio.map((m) => m.t_ms), [20, 40, 60]);
  assert.equal(audio.every((m) => m.epoch === 1), true);
  assert.equal(connection.audioStats().sentAudioFrames, 3);
  assert.equal(connection.audioStats().droppedAudioFrames, 1);
  assert.equal(connection.audioStats().lastSeq, 2);
});

test("resetAudioEpoch creates a fresh epoch and restarts seq without a protocol gap (P0-01)", async (t) => {
  installBrowserGlobals();
  let send;
  const connection = createConnection({
    catalog: CATALOG,
    mount(_data, sendFn) {
      send = sendFn;
      return {
        ready() { send({ type: "session.ready", audio_output: false }); },
        emit(type, fields) { return send({ type, ...fields }); },
        applyEvent() {}, disconnect() {}, dispose() {},
      };
    },
    onStatus() {},
  });
  t.after(() => connection.dispose());
  await connection.open();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const socket = FakeSocket.instances[0];
  socket.open();
  const frame = { type: "input.audio", t_ms: 0, sample_rate: 16000, codec: "pcm_s16le", data: "AAA=" };
  send(frame); send(frame);
  connection.resetAudioEpoch();
  send(frame);
  const audio = socket.sent.filter((m) => m.type === "input.audio");
  assert.deepEqual(audio.map((m) => [m.epoch, m.seq]), [[1, 0], [1, 1], [2, 0]]);
});

test("devices resets the audio epoch on mic open and half-duplex resume; capture frame has no seq", async () => {
  const els = {};
  for (const id of ["#microphone", "#camera", "#device-status", "#observation-video",
    "#microphone-option", "#camera-option"]) {
    els[id] = {
      hidden: false, checked: false, textContent: "",
      addEventListener(type, fn) { this["on" + type] = fn; },
      dispatchEvent() { return true; },
    };
  }
  globalThis.document = { querySelector: (id) => els[id] || null };
  Object.defineProperty(globalThis, "CustomEvent", {
    value: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
  let audioCallback;
  let resets = 0;
  let suppress = false;
  const emitted = [];
  const devices = bindDevices(
    { features: { asr: true, vision: false, vision_revision: 2 } },
    { emit(type, fields) { emitted.push({ type, ...fields }); return true; }, interrupt() {}, getActiveTurn() { return null; } },
    {
      startCapture: async ({ onAudio }) => { audioCallback = onAudio; return () => {}; },
      resetAudioEpoch: () => { resets += 1; },
      shouldSuppressAudio: () => suppress,
      nowMs: () => 100,
    },
  );
  els["#microphone"].checked = true;
  await els["#microphone"].onchange();
  assert.equal(resets, 1, "starting capture starts a new audio epoch");
  audioCallback({ t_ms: 20, sample_rate: 16000, codec: "pcm_s16le", data: "AAA=" });
  assert.equal("seq" in emitted.at(-1), false, "capture layer must not own transport seq");
  suppress = true;
  audioCallback({ t_ms: 40, sample_rate: 16000, codec: "pcm_s16le", data: "AAA=" });
  assert.equal(emitted.filter((m) => m.type === "input.audio").length, 1);
  suppress = false;
  audioCallback({ t_ms: 60, sample_rate: 16000, codec: "pcm_s16le", data: "AAA=" });
  assert.equal(resets, 2, "half-duplex resume starts a new audio epoch");
  assert.equal(emitted.filter((m) => m.type === "input.audio").length, 2);
  devices.dispose();
});
