import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { createTelemetry } from "../../web/avatar-preview/v4/telemetry.mjs";
import { createPlaybackTracker } from "../../web/avatar-preview/v4/playback-timing.mjs";

// 假播放器：模拟 48 kHz 输出时钟、真实 speech-meter 与真实 player/live-session。
// 不是设备或 TTS 实测，只验证首播时间线不会被第二句覆盖。
const root = new URL("../../web/avatar-preview/", import.meta.url);
let now = -1000, tick, meter, Processor;
const sources = [], sampleRate = 48000;
globalThis.sampleRate = sampleRate;
globalThis.AudioWorkletProcessor = class {};
globalThis.registerProcessor = (name, cls) => { Processor = cls; };
await import(new URL("speech-meter.mjs", root));
const realDateNow = Date.now;
Date.now = () => 1000 + now;
Object.defineProperty(globalThis, "performance", { value: { now: () => 1000 + now } });
globalThis.setInterval = (fn, ms) => { assert.equal(ms, 16); tick = fn; return 1; };
globalThis.AudioWorkletNode = class {
  port = {};
  constructor() {
    meter = new Processor();
    meter.port = { postMessage: (data) => this.port.onmessage({ data }) };
  }
  connect() {} disconnect() {}
};
globalThis.AudioContext = class {
  state = "running";
  audioWorklet = { addModule() {} };
  get currentTime() { return performance.now() / 1000; }
  getOutputTimestamp() { return { contextTime: this.currentTime, performanceTime: performance.now() }; }
  createBuffer(channels, length, rate) {
    const pcm = new Float32Array(length);
    return { duration: length / rate, rate, pcm, getChannelData: () => pcm };
  }
  createBufferSource() {
    return {
      connect() {}, stop() {},
      start(t) {
        const step = sampleRate / this.buffer.rate;
        const start = Math.round(t * sampleRate);
        sources.push({ start, end: start + this.buffer.pcm.length * step, step,
          pcm: this.buffer.pcm, queued: now });
      },
    };
  }
  createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
  resume() {} addEventListener() {} async close() {}
};
function renderBlock(frame) {
  globalThis.currentFrame = frame;
  const samples = new Float32Array(128);
  for (const source of sources) {
    for (let j = Math.max(frame, source.start); j < Math.min(frame + 128, source.end); j += 1) {
      samples[j - frame] = source.pcm[Math.floor((j - source.start) / source.step)];
    }
  }
  meter.process([[samples]], [[new Float32Array(128)]]);
}

function audioFrames(i) {
  // 每句一秒有声 PCM；第二句开头 120 ms 为静音（与 tts/媒体层一致）。
  const pcm = Buffer.alloc(i ? 35840 : 32000, 3);
  if (i) pcm.fill(0, 0, 3840);
  const frames = [];
  const frame = (chunk, is_last) => frames.push({
    sentence_id: "s" + i, seq: frames.length, sample_rate: 16000,
    codec: "pcm_s16le", data: chunk.toString("base64"), is_last,
  });
  for (let p = 0; p < pcm.length - 2; p += 4096) {
    frame(pcm.subarray(p, Math.min(p + 4096, pcm.length - 2)), false);
  }
  frame(pcm.subarray(-2), true);
  return frames;
}

async function runScenario() {
  now = -1000;
  sources.length = 0;
  let pendingSubmitAt = 1000 + now;
  const telemetry = createTelemetry();
  const tracker = createPlaybackTracker(telemetry);
  const receipts = [];
  const send = (message) => {
    if (message.type === "reply.playback") {
      receipts.push(message);
      tracker.receipt(message);
    }
    return true;
  };
  let lastPlaybackKey = null;
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true } },
    send,
    {
      streaming: true,
      onEvent(event, result) {
        if (result !== "handle" || !event.turn_id) return;
        const rec = telemetry.ensureTurn(event.turn_id);
        const at = Date.now();
        if (event.type === "turn.state") {
          if (event.state === "preparing" && pendingSubmitAt != null && event.reason !== "greeting") {
            telemetry.turn(event.turn_id, { submitAt: pendingSubmitAt });
            pendingSubmitAt = null;
          } else if (event.state === "ready") {
            telemetry.finishTurn(event.turn_id);
          }
        } else if (event.type === "reply.delta") {
          if (event.text && rec.firstDeltaAt == null) rec.firstDeltaAt = at;
        } else if (event.type === "reply.text") {
          if (rec.firstTextAt == null) rec.firstTextAt = at;
        } else if (event.type === "reply.audio") {
          if (rec.firstAudioAt == null) rec.firstAudioAt = at;
        }
      },
      onView(next) {
        if (next.playback && next.playback !== lastPlaybackKey) {
          lastPlaybackKey = next.playback;
          const [tid, sid] = JSON.parse(next.playback);
          tracker.started(tid, sid);
        } else if (!next.playback) {
          lastPlaybackKey = null;
        }
      },
    },
  );
  const emit = (type, data) => session.applyEvent({ v: 1, session_id: "S", type, turn_id: "T", ...data });
  let lastState;
  const state = (value, reason) => {
    if (value === lastState) return;
    lastState = value;
    emit("turn.state", { state: value, reason });
  };
  session.ready();
  await session.setVoice(true);
  session.emit("input.text", { input_id: "i", text: "你好" });
  now = -980;
  session.applyEvent({ v: 1, session_id: "S", type: "transcript", input_id: "i", text: "你好", is_final: true });
  state("preparing", "input");
  now = -900;
  state("streaming", "model_stream");
  for (const i of [0, 1]) {
    const text = i ? "第二句。" : "第一句。";
    emit("reply.delta", { seq: i, text, is_final: false });
    emit("reply.text", { sentence_id: "s" + i, text, voice_style: "neutral" });
    if (!i) { state("tts_preparing", "tts_request"); now = -500; }
  }
  emit("reply.delta", { seq: 2, text: "", is_final: true });
  const first = audioFrames(0), frames = [...first, ...audioFrames(1)];
  let processed = 0;
  for (now = 0; now <= 2304; now += 16) {
    for (let frame = (1000 + now - 16) * 48; frame < (1000 + now) * 48; frame += 128) renderBlock(frame);
    if (frames[now / 16]) emit("reply.audio", frames[now / 16]);
    tick();
    for (; processed < receipts.length; processed += 1) {
      const receipt = receipts[processed];
      if (receipt.state === "started") state("speaking", "playback_started");
      if (receipt.state === "ended" && receipt.sentence_id === "s1") state("ready", "ended");
    }
  }
  session.dispose();
  return { snapshot: telemetry.snapshot(), receipts };
}

test("T018 two sentences keep the first playback callback 48 ms and record each sentence callback once", async () => {
  for (let run = 0; run < 20; run += 1) {
    const { snapshot, receipts } = await runScenario();
    const turn = snapshot.turns.find((item) => item.turnId === "T");
    assert.ok(turn, `run ${run}: turn recorded`);
    assert.equal(turn.submitAt, 0, `run ${run}: submit at 0`);
    assert.equal(turn.firstAudioAt, 1000, `run ${run}: first audio packet at 0 relative`);
    assert.equal(turn.playbackStartedAt, 1048, `run ${run}: first callback stays 48 ms relative`);
    assert.equal(turn.playbackStartedAt - turn.firstAudioAt, 48, `run ${run}: first callback 48`);
    assert.equal(turn.firstSignalAt, 1035, `run ${run}: first signal 35 ms relative`);
    assert.equal(turn.firstSignalAt - turn.firstAudioAt, 35, `run ${run}: first signal 35`);
    assert.equal(turn.latency.firstAudioToPlayback, 48, `run ${run}: turn latency stays 48`);
    assert.equal(turn.latency.submitToPlayback, 1048, `run ${run}: submit to first playback`);
    assert.notEqual(turn.latency.firstAudioToPlayback, 1232, `run ${run}: not overwritten to 1232`);

    const started = receipts.filter((item) => item.state === "started");
    assert.deepEqual(started.map((item) => item.sentence_id), ["s0", "s1"]);
    assert.deepEqual(started.map((item) => item.t_ms - 1000), [35, 1211], `run ${run}: real signal times`);
    assert.deepEqual(receipts.map((item) => item.state), ["started", "ended", "started", "ended"]);

    const s0 = snapshot.sentences.find((item) => item.sentenceId === "s0");
    const s1 = snapshot.sentences.find((item) => item.sentenceId === "s1");
    assert.ok(s0 && s1, `run ${run}: both sentences recorded`);
    assert.deepEqual(s0.counts, { started: 1, ended: 1 }, `run ${run}: s0 callbacks once`);
    assert.deepEqual(s1.counts, { started: 1, ended: 1 }, `run ${run}: s1 callbacks once`);
    assert.equal(s0.duplicates, 0);
    assert.equal(s1.duplicates, 0);
    const s0Start = s0.callbacks.find((cb) => cb.state === "started");
    const s1Start = s1.callbacks.find((cb) => cb.state === "started");
    assert.equal(s0Start.at - turn.firstAudioAt, 48, `run ${run}: s0 callback 48`);
    assert.equal(s0Start.signalAt - turn.firstAudioAt, 35, `run ${run}: s0 signal 35`);
    assert.equal(s1Start.at - turn.firstAudioAt, 1232, `run ${run}: s1 callback 1232`);
    assert.equal(s1Start.signalAt - turn.firstAudioAt, 1211, `run ${run}: s1 signal 1211`);
  }
});

test("pure text receipts never fabricate a first playback time", () => {
  let clock = 100;
  const telemetry = createTelemetry({ now: () => clock });
  const tracker = createPlaybackTracker(telemetry, { now: () => clock });
  telemetry.turn("T2", { submitAt: 100, firstTextAt: 120 });
  tracker.receipt({ type: "reply.playback", turn_id: "T2", sentence_id: "s1", state: "shown", t_ms: 500 });
  const snap = telemetry.snapshot();
  const turn = snap.turns[0];
  assert.equal(turn.playbackStartedAt, undefined);
  assert.equal(turn.firstSignalAt, undefined);
  assert.equal(turn.latency.firstAudioToPlayback, null);
  assert.deepEqual(snap.sentences[0].counts, { shown: 1 });
  assert.equal(snap.sentences[0].callbacks[0].signalAt, undefined);
  assert.equal(turn.firstAudioAt, undefined);
});

test("first playback endpoint is write-once in telemetry", () => {
  const telemetry = createTelemetry();
  telemetry.turn("T3", { playbackStartedAt: 48 });
  telemetry.turn("T3", { playbackStartedAt: 1232 });
  assert.equal(telemetry.snapshot().turns[0].playbackStartedAt, 48);
});

test("live.mjs uses the playback tracker instead of overwriting playbackStartedAt", () => {
  const source = readFileSync(new URL("../../web/avatar-preview/v4/live.mjs", import.meta.url), "utf8");
  assert.match(source, /const playbackTracker = createPlaybackTracker\(telemetry\);/);
  assert.match(source, /playbackTracker\.started\(tid, sid\)/);
  assert.match(source, /playbackTracker\.receipt\(message\)/);
  assert.doesNotMatch(source, /telemetry\.turn\(tid,\s*\{\s*playbackStartedAt:\s*Date\.now\(\)\s*\}\)/);
});

test.after(() => { Date.now = realDateNow; });
