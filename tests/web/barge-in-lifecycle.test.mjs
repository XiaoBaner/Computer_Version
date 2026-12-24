// B002 / T007–T008：候选帧跨生命周期清零、手动直通与停止回答不改麦克风意图。
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindDevices } from "../../web/avatar-preview/devices.mjs";
import { createMicMode } from "../../web/avatar-preview/v4/mic-mode.mjs";
import { stopAnswer } from "../../web/avatar-preview/v4/turn-control.mjs";

let fakeNow = 0;
Object.defineProperty(globalThis, "performance", {
  value: { now: () => fakeNow }, configurable: true, writable: true,
});
const { startCapture } = await import("../../web/audio/index.js");

class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.hidden = false;
    this.checked = false;
    this.textContent = "";
    this.srcObject = null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    return true;
  }
  async play() { this.readyState = 2; return true; }
}

function makeTrack() {
  return {
    readyState: "live",
    stops: 0,
    listeners: {},
    stop() { this.stops += 1; this.readyState = "ended"; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    // 模拟系统/浏览器结束轨道（拔设备、撤销授权、失焦）；真实 stop() 不触发 ended。
    end() {
      this.readyState = "ended";
      for (const fn of [...(this.listeners.ended || [])]) fn({ type: "ended" });
    },
  };
}

function installEnv() {
  const state = {
    nodes: [], tracks: [], contexts: [], uplink: [], interrupts: [],
    captures: 0, resets: 0, log: [],
  };
  const ids = ["#microphone", "#camera", "#device-status", "#observation-video",
    "#microphone-option", "#camera-option"];
  const els = Object.fromEntries(ids.map((id) => [id, new FakeElement()]));
  els["#microphone-option"].hidden = false;
  els["#camera-option"].hidden = true;
  globalThis.document = { querySelector: (selector) => els[selector] || null };
  Object.defineProperty(globalThis, "CustomEvent", {
    value: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          const track = makeTrack();
          state.tracks.push(track);
          return { getTracks: () => [track] };
        },
      },
    },
  });
  class FakeSource { connect() {} disconnect() {} }
  class FakeNode {
    constructor() { this.port = { onmessage: null }; state.nodes.push(this); }
    connect() {} disconnect() {}
  }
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
  return { els, state };
}

function frameOf(rms, salt) {
  const f = new Float32Array(320);
  const v = rms + salt * 0.0005;
  for (let i = 0; i < f.length; i += 1) f[i] = (i % 2 === 0 ? 1 : -1) * v;
  return f;
}

function decodeFirst(base64) {
  return Buffer.from(base64, "base64").readInt16LE(0);
}

function pushFrame(state, rms, salt) {
  fakeNow += 20;
  state.nodes.at(-1).port.onmessage({ data: frameOf(rms, salt) });
}

const BOOTSTRAP = { features: { asr: true, vision: false, vision_revision: 2 } };

async function setup({ auto = true } = {}) {
  const { els, state } = installEnv();
  const session = {
    activeTurn: "T1",
    suppress: auto,
    seq: 0,
    emit(type, fields) {
      if (type === "input.audio") {
        state.uplink.push({ ...fields, seq: session.seq++ });
      }
      return true;
    },
    interrupt(reason, turn) { state.interrupts.push([reason, turn]); },
    getActiveTurn() { return session.activeTurn; },
  };
  const mode = createMicMode();
  if (auto) mode.applySetting(true);
  const devices = bindDevices(BOOTSTRAP, session, {
    startCapture: (options) => { state.captures += 1; return startCapture(options); },
    shouldSuppressAudio: () => Boolean(session.suppress),
    resetAudioEpoch: () => { state.resets += 1; session.seq = 0; },
    onMicrophoneIntent: (on) => { mode.userIntent(on); },
    onMicrophoneState: () => {},
    nowMs: () => fakeNow,
  });
  return { els, state, session, mode, devices };
}

test("T007: 自动监听两帧候选沿五条生命周期清零，新轮收到旧帧 0", async () => {
  for (let run = 0; run < 20; run += 1) {
    fakeNow = run * 1_000_000;
    const branches = ["revoke", "ended", "disconnect", "playback-end", "manual-off"];
    for (let b = 0; b < branches.length; b += 1) {
      const branch = branches[b];
      fakeNow += 10_000;
      const { state, session, mode, devices } = await setup();
      const baseSalt = 100 + b * 20 + run * 0; // 每个分支使用独立内容标记
      session.activeTurn = "T1";
      session.suppress = true;
      await devices.enableMicrophone("auto");
      assert.equal(state.captures, 1);
      pushFrame(state, 0.04, baseSalt + 1);
      pushFrame(state, 0.04, baseSalt + 2);
      assert.equal(state.uplink.length, 0, "两帧候选未达 60ms，不上行");
      assert.equal(state.interrupts.length, 0);

      if (branch === "revoke") {
        await devices.disableMicrophone("auto");
        assert.equal(devices.microphoneOn(), false);
        assert.equal(state.tracks[0].stops, 1, "撤权停轨");
      } else if (branch === "ended") {
        state.tracks[0].end();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(devices.microphoneOn(), false, "轨道 ended 立即释放");
        assert.equal(state.tracks[0].stops, 1);
      } else if (branch === "disconnect") {
        const released = devices.disconnect();
        assert.equal(released.microphone, true, "断线关闭麦克风");
        assert.equal(devices.microphoneOn(), false);
        assert.equal(state.tracks[0].stops, 1);
      } else if (branch === "playback-end") {
        // 正常播完：live.mjs onView 离开 speaking 时调用 clearCaptureBuffer
        session.activeTurn = null;
        session.suppress = false;
        devices.clearCaptureBuffer();
        assert.equal(devices.microphoneOn(), true, "正常播完不关麦");
      } else if (branch === "manual-off") {
        mode.userIntent(false);
        await devices.disableMicrophone("user");
        assert.equal(devices.microphoneOn(), false);
        assert.equal(mode.snapshot().manualOff, true);
        assert.equal(state.tracks[0].stops, 1);
      }

      // 随后新开：新轮重新进入自动监听候选区，只应看到新帧
      fakeNow += 5_000;
      const beforeUplink = state.uplink.length;
      const beforeInterrupts = state.interrupts.length;
      session.activeTurn = "T2";
      session.suppress = true;
      if (!devices.microphoneOn()) {
        if (branch === "manual-off") mode.userIntent(true);
        await devices.enableMicrophone(branch === "manual-off" ? "user" : "auto");
      }
      pushFrame(state, 0.04, baseSalt + 10);
      pushFrame(state, 0.04, baseSalt + 11);
      assert.equal(state.uplink.length, beforeUplink, `${branch}: 旧帧不得残留（2 帧新候选仍不上行）`);
      pushFrame(state, 0.04, baseSalt + 12);
      const emitted = state.uplink.slice(beforeUplink);
      assert.equal(emitted.length, 3, `${branch}: 新轮只补发 3 帧新候选`);
      const values = emitted.map((m) => decodeFirst(m.data));
      for (let i = 1; i < values.length; i += 1) {
        assert.ok(values[i] > values[i - 1], `${branch}: 新帧按序且旧帧未混入`);
      }
      const oldFirst = Math.round((0.04 + (baseSalt + 1) * 0.0005) * 32767);
      const oldSecond = Math.round((0.04 + (baseSalt + 2) * 0.0005) * 32767);
      assert.ok(!values.some((v) => Math.abs(v - oldFirst) <= 3), `${branch}: 旧帧1不得回填`);
      assert.ok(!values.some((v) => Math.abs(v - oldSecond) <= 3), `${branch}: 旧帧2不得回填`);
      assert.equal(state.interrupts.length - beforeInterrupts, 1, `${branch}: 仅确认时 cancel 一次`);
      assert.deepEqual(state.interrupts.at(-1), ["barge_in", "T2"]);
      assert.deepEqual(emitted.map((m) => m.seq), [0, 1, 2], `${branch}: 新批次 seq 从 0 连续`);
      devices.dispose();
    }
  }
});

test("T008: 手动开麦关闭自动监听时直通每帧一次，停止回答不改麦克风意图", async () => {
  for (let run = 0; run < 20; run += 1) {
    fakeNow = run * 1_000_000;
    const { state, session, mode, devices } = await setup({ auto: false });
    session.activeTurn = "T1";
    session.suppress = false;
    await devices.enableMicrophone("user");
    assert.equal(state.captures, 1);
    assert.equal(devices.microphoneOn(), true);
    for (let i = 1; i <= 6; i += 1) pushFrame(state, 0.04, i);
    assert.equal(state.uplink.length, 6, "6 帧各直通 1 次");
    const values = state.uplink.map((m) => decodeFirst(m.data));
    assert.equal(new Set(values).size, 6, "无重复回填");
    for (let i = 1; i < values.length; i += 1) {
      assert.ok(values[i] > values[i - 1], "帧顺序保持");
      assert.equal(state.uplink[i].t_ms - state.uplink[i - 1].t_ms, 20);
    }
    assert.equal(state.interrupts.length, 1, "手动直通也只 cancel 一次");

    const before = mode.snapshot();
    let forceListenCalls = 0;
    const auto = stopAnswer({
      autoListen: false,
      session,
      onForceListen: () => { forceListenCalls += 1; },
    });
    assert.equal(auto, false);
    assert.equal(forceListenCalls, 0, "手动模式停止回答不触碰自动监听");
    assert.deepEqual(mode.snapshot(), before, "停止回答不改麦克风意图");
    assert.equal(state.interrupts.at(-1)[0], "barge_in");
    assert.equal(devices.microphoneOn(), true, "停止回答不关麦");
    assert.equal(state.captures, 1, "停止回答不重新申请麦克风");
    assert.equal(state.tracks[0].stops, 0, "轨道保持 live");
    assert.equal(state.tracks[0].readyState, "live");
    // 停止回答之后麦克风仍能继续上行
    pushFrame(state, 0.04, 7);
    assert.equal(state.uplink.length, 7, "停止回答后手动麦克风继续直通");
    devices.dispose();
  }
});
