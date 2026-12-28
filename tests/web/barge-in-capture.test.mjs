// B001 / T003–T006：自动监听插话门的采集层回归（真实 startCapture + 模拟音频设备）。
import assert from "node:assert/strict";
import { test } from "node:test";

let fakeNow = 0;
Object.defineProperty(globalThis, "performance", {
  value: { now: () => fakeNow }, configurable: true, writable: true,
});
const { startCapture } = await import("../../web/audio/index.js");
const { createBargeInGate } = await import("../../web/audio/barge-in.mjs");

function installCapture() {
  const state = { nodes: [], tracks: [], interrupts: [], frames: [], log: [], contexts: [] };
  class FakeNode {
    constructor() { this.port = { onmessage: null }; state.nodes.push(this); }
    connect() {}
    disconnect() {}
  }
  class FakeSource { connect() {} disconnect() {} }
  class FakeCtx {
    constructor() {
      this.state = "running";
      this.sampleRate = 16000;
      this.audioWorklet = { addModule: async () => {} };
      state.contexts.push(this);
    }
    async resume() {}
    createMediaStreamSource() { return new FakeSource(); }
    async close() { this.state = "closed"; }
  }
  globalThis.window = globalThis;
  globalThis.AudioContext = FakeCtx;
  globalThis.AudioWorkletNode = FakeNode;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          const track = { readyState: "live", stops: 0, stop() { this.stops += 1; this.readyState = "ended"; }, addEventListener() {} };
          state.tracks.push(track);
          return { getTracks: () => [track] };
        },
      },
    },
  });
  return state;
}

function frameOf(rms, salt = 0) {
  const f = new Float32Array(320);
  const v = rms + salt * 0.0005;
  for (let i = 0; i < f.length; i += 1) f[i] = (i % 2 === 0 ? 1 : -1) * v;
  return f;
}

async function openCapture({ activeTurn = () => "T1", auto = () => true, onVoiceActivity } = {}) {
  const state = installCapture();
  const stop = await startCapture({
    shouldBuffer: auto,
    onVoiceActivity,
    getActiveTurn: activeTurn,
    onInterrupt(turn) { state.interrupts.push(turn); state.log.push(["interrupt", turn]); },
    onAudio(payload, meta) { state.frames.push(payload); state.log.push(["audio", meta || {}]); },
  });
  const push = (rms, salt = 0) => {
    fakeNow += 20;
    state.nodes.at(-1).port.onmessage({ data: frameOf(rms, salt) });
  };
  return { state, stop, push };
}

test("visual voice mask uses continuous local input, no audio payload or playback state", async () => {
  const pulses = [];
  const { state, stop, push } = await openCapture({ activeTurn: () => null,
    onVoiceActivity(...args) { pulses.push(args); throw Error("optional display offline"); }
  });
  try {
    for (const value of [.04, .04, 0, .04, .04]) push(value);
    assert.equal(pulses.length, 0);
    push(.04);
    assert.deepEqual(pulses, [[]]);
    push(0);
    assert.equal(pulses.length, 1);
    assert.equal(state.frames.length, 7);
    assert.equal(state.interrupts.length, 0);
  } finally { await stop(); }
});

function decodeFirst(base64) {
  const bytes = Buffer.from(base64, "base64");
  return bytes.readInt16LE(0);
}

test("T003: 自动监听播报中 6 帧 0.04，第 3 帧确认，1–6 帧各一次", async () => {
  for (let run = 0; run < 20; run += 1) {
    fakeNow = 1000 * run;
    const { state, stop, push } = await openCapture();
    for (let i = 1; i <= 6; i += 1) push(0.04, i);
    assert.equal(state.interrupts.length, 1, "cancel 只发一次");
    assert.equal(state.interrupts[0], "T1");
    assert.equal(state.log[0][0], "interrupt", "先 cancel 再补发候选帧");
    assert.equal(state.frames.length, 6, "1–6 帧全部送达且不重复");
    const firsts = state.frames.map((f) => decodeFirst(f.data));
    assert.equal(new Set(firsts).size, 6, "6 帧内容各不相同，各一次");
    assert.deepEqual([...firsts].sort((a, b) => a - b), firsts, "按原始顺序补发");
    for (let i = 1; i < state.frames.length; i += 1) {
      assert.equal(state.frames[i].t_ms - state.frames[i - 1].t_ms, 20, "原始 20 ms 时间差");
    }
    assert.equal(state.frames[0].data, state.frames[0].data);
    await stop();
  }
});

test("T004: 前 2 帧轻起音 0.012 后 4 帧 0.04，第 5 帧确认，6 帧全到", async () => {
  for (let run = 0; run < 20; run += 1) {
    fakeNow = 1000 * run;
    const { state, stop, push } = await openCapture();
    for (let i = 1; i <= 2; i += 1) push(0.012, i);
    assert.equal(state.interrupts.length, 0);
    assert.equal(state.frames.length, 0, "确认前不上传历史帧");
    for (let i = 3; i <= 6; i += 1) push(0.04, i);
    assert.equal(state.interrupts.length, 1);
    assert.equal(state.frames.length, 6);
    assert.equal(state.frames[1].t_ms - state.frames[0].t_ms, 20, "轻起音两帧保留原始 20 ms 间隔");
    assert.ok(decodeFirst(state.frames[0].data) < decodeFirst(state.frames[2].data), "轻起音帧在补发队列前面");
    await stop();
  }
});

test("T005: 40 ms 噪声与 6 帧恰等于阈值 0.02 都不触发、不上传、结束清缓存", async () => {
  for (let run = 0; run < 20; run += 1) {
    fakeNow = 1000 * run;
    // 2 帧 0.04 接 6 帧静音：不触发、不上传
    const a = await openCapture();
    a.push(0.04, 1); a.push(0.04, 2);
    for (let i = 0; i < 6; i += 1) a.push(0);
    assert.equal(a.state.interrupts.length, 0, "40 ms 噪声不误触发");
    assert.equal(a.state.frames.length, 0, "播报中未确认帧不上传");
    a.stop.clearBuffer();
    await a.stop();
    // 6 帧恰等于阈值 0.02：严格大于才算起音
    const b = await openCapture();
    for (let i = 0; i < 6; i += 1) b.push(0.02);
    assert.equal(b.state.interrupts.length, 0, "阈值边界不能用大于等于");
    assert.equal(b.state.frames.length, 0);
    await b.stop();
  }
  // 纯门状态：轮次结束或重置后缓存归零
  const gate = createBargeInGate();
  const p = { t_ms: 0 };
  gate.process({ level: 0.04, payload: p, tMs: 0, turnId: "T1", auto: true });
  gate.process({ level: 0, payload: p, tMs: 20, turnId: "T1", auto: true });
  assert.equal(gate.bufferSize, 2);
  gate.process({ level: 0, payload: p, tMs: 40, turnId: null, auto: true });
  assert.equal(gate.bufferSize, 0, "正常播完后结束缓存 0");
  gate.process({ level: 0.04, payload: p, tMs: 60, turnId: "T2", auto: true });
  assert.equal(gate.bufferSize, 1);
  gate.reset();
  assert.equal(gate.bufferSize, 0, "关麦/断线/失焦清 0");
});

test("T006: 冷却 700 ms 不重触发、701 ms 触发一次、无活动轮 0 次", async () => {
  for (let run = 0; run < 20; run += 1) {
    const gate = createBargeInGate();
    const p = { t_ms: 0 };
    // 首轮触发一次：t=0,20,40
    let out;
    for (const t of [0, 20, 40]) out = gate.process({ level: 0.04, payload: { t_ms: t }, tMs: t, turnId: "T1", auto: true });
    assert.equal(out.interrupt, "T1");
    // 上次后 700 ms 完成 60 ms 检测（t=700,720,740）：不重触发
    const late = [];
    for (const t of [700, 720, 740]) late.push(gate.process({ level: 0.04, payload: { t_ms: t }, tMs: t, turnId: "T1", auto: true }).interrupt);
    assert.deepEqual(late, [null, null, null], "700 ms 边界不重触发");
    // 独立试验：t=701,721,741 → 701 ms 触发一次
    const fresh = createBargeInGate();
    fresh.process({ level: 0.04, payload: p, tMs: 0, turnId: "T1", auto: true });
    fresh.process({ level: 0.04, payload: p, tMs: 20, turnId: "T1", auto: true });
    assert.equal(fresh.process({ level: 0.04, payload: p, tMs: 40, turnId: "T1", auto: true }).interrupt, "T1");
    let second = null;
    for (const t of [701, 721, 741]) second = fresh.process({ level: 0.04, payload: p, tMs: t, turnId: "T1", auto: true }).interrupt;
    assert.equal(second, "T1", "701 ms 触发一次");
    // 持续高能不会每帧 cancel：随后 760..800 之前不再触发
    let extra = 0;
    for (const t of [761, 781, 801, 821, 841]) {
      if (fresh.process({ level: 0.04, payload: p, tMs: t, turnId: "T1", auto: true }).interrupt) extra += 1;
    }
    assert.equal(extra, 0, "冷却内不重复 cancel");
    // 无活动轮 0 次
    const idle = createBargeInGate();
    let idleHits = 0;
    for (const t of [0, 20, 40, 60, 80, 100]) {
      if (idle.process({ level: 0.04, payload: p, tMs: t, turnId: null, auto: true }).interrupt) idleHits += 1;
    }
    assert.equal(idleHits, 0);
  }
});

test("T008: 手动直通每帧一次，旧候选不重复回填", async () => {
  const { state, stop, push } = await openCapture({ auto: () => false });
  for (let i = 1; i <= 6; i += 1) push(0.04, i);
  assert.equal(state.frames.length, 6);
  assert.equal(new Set(state.frames.map((f) => decodeFirst(f.data))).size, 6);
  await stop();
});
