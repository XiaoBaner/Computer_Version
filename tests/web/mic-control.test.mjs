// B001 / T001–T002：关麦同步锁定、迟到权限释放、自动监听意图锁。
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindDevices } from "../../web/avatar-preview/devices.mjs";
import { createMicMode } from "../../web/avatar-preview/v4/mic-mode.mjs";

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

function installDom() {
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
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: {} }, configurable: true });
  return els;
}

function fakeSession() {
  const emitted = [];
  const state = { interrupt: [], activeTurn: null };
  return {
    emitted,
    state,
    emit(type, fields) { emitted.push({ type, ...fields }); return true; },
    interrupt(reason, turn) { state.interrupt.push([reason, turn]); },
    getActiveTurn() { return state.activeTurn; },
  };
}

const BOOTSTRAP = { features: { asr: true, vision: true, vision_revision: 2 } };

test("T001: 自动监听点关麦同步锁定、停轨、零上行，ready/播完/重连不重开", async () => {
  for (let run = 0; run < 20; run += 1) {
    const els = installDom();
    const session = fakeSession();
    const mode = createMicMode();
    let captures = 0;
    let stops = 0;
    let audioCallback = null;
    let resets = 0;
    const intents = [];
    const micStates = [];
    const startCapture = async ({ onAudio }) => {
      captures += 1;
      audioCallback = onAudio;
      return () => { stops += 1; };
    };
    const devices = bindDevices(BOOTSTRAP, session, {
      startCapture,
      shouldSuppressAudio: () => false,
      resetAudioEpoch: () => { resets += 1; },
      onMicrophoneIntent: (on, source) => { intents.push([on, source]); mode.userIntent(on); },
      onMicrophoneState: (ok, error) => micStates.push([ok, error || null]),
      nowMs: () => 0,
    });
    // 自动监听打开（设置 autoListen=true 的显式首开）
    assert.equal(mode.applySetting(true).autoListen, true);
    session.state.activeTurn = "T1";
    await devices.enableMicrophone("auto");
    assert.equal(captures, 1);
    assert.equal(els["#microphone"].checked, true);
    audioCallback({ t_ms: 20, sample_rate: 16000, codec: "pcm_s16le", data: "AAA=" });
    assert.equal(session.emitted.filter((m) => m.type === "input.audio").length, 1);

    // 用户点关麦：先记意图，再同步停轨、关闸、清控件
    const snapshot = mode.userIntent(false);
    assert.equal(snapshot.manualOff, true);
    assert.equal(snapshot.autoListen, false, "关麦取消自动监听");
    if (run % 2 === 0) {
      // 通过统一状态更新函数（live.mjs 按钮路径）
      els["#microphone"].checked = false;
      await devices.disableMicrophone("user");
    } else {
      // 通过复选框 change 事件（devices 内部同一函数）
      els["#microphone"].checked = false;
      await els["#microphone"].dispatchEvent({ type: "change" });
    }
    assert.equal(stops, 1, "所有轨道立即结束");
    assert.equal(els["#microphone"].checked, false);
    // 迟到的旧批次帧被拒绝
    audioCallback({ t_ms: 40, sample_rate: 16000, codec: "pcm_s16le", data: "BBB=" });
    assert.equal(session.emitted.filter((m) => m.type === "input.audio").length, 1, "关麦后上行 0 帧");

    // ready / 播完 / 重连：不重新勾选、不重新申请权限
    devices.ready();
    devices.clearCaptureBuffer();
    const disconnected = devices.disconnect();
    assert.equal(disconnected.microphone, false, "关麦状态下断线无麦克风可释放");
    // 设置再次下发同一个 autoListen=true（例如改音量）不解除锁定
    const again = mode.applySetting(true);
    assert.equal(again.autoListen, false);
    assert.equal(again.manualOff, true);
    assert.equal(mode.shouldAutoEnable({ asrAvailable: true, connected: true, wantMic: true, micOn: false }), false);
    // 新挂载（重连后）同一份设置也不自动申请
    const devices2 = bindDevices(BOOTSTRAP, session, {
      startCapture, shouldSuppressAudio: () => false,
      onMicrophoneIntent: (on, source) => { intents.push([on, source]); mode.userIntent(on); },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(captures, 1, "重连后未重新申请麦克风");
    assert.equal(els["#microphone"].checked, false);
    devices.dispose();
    devices2.dispose();
    // 新的显式开启（重新打开自动监听开关）才解除锁定
    mode.applySetting(false);
    const reopened = mode.applySetting(true);
    assert.equal(reopened.autoListen, true);
    assert.equal(reopened.manualOff, false);
  }
});

test("T002: 权限挂起时先关麦，迟到的流立即停止；拒绝后文字可用且不自动重试", async () => {
  for (let run = 0; run < 20; run += 1) {
    const els = installDom();
    const session = fakeSession();
    const mode = createMicMode();
    let captures = 0;
    let stopCalls = 0;
    let resolveCapture;
    const micStates = [];
    let rejectCapture;
    const devices = bindDevices(BOOTSTRAP, session, {
      startCapture: () => {
        captures += 1;
        return new Promise((resolve, reject) => { resolveCapture = resolve; rejectCapture = reject; });
      },
      onMicrophoneIntent: (on, source) => { mode.userIntent(on); },
      onMicrophoneState: (ok, error) => micStates.push([ok, error || null]),
    });
    const pending = devices.enableMicrophone("user");
    assert.equal(captures, 1);
    assert.equal(els["#microphone"].checked, true);
    // 用户点关麦（权限仍在挂起）
    mode.userIntent(false);
    await devices.disableMicrophone("user");
    assert.equal(els["#microphone"].checked, false);

    if (run % 2 === 0) {
      // 旧流迟到 resolve：立即 stop，不进入可用状态
      resolveCapture(() => { stopCalls += 1; });
      assert.equal(await pending, false);
      assert.equal(stopCalls, 1, "迟到的轨道立即 stop");
      assert.equal(mode.snapshot().manualOff, true);
      assert.equal(mode.snapshot().autoListen, false);
    } else {
      // 权限拒绝（挂起期间关麦后拒绝）：忽略旧批次，不提示错误
      rejectCapture(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
      assert.equal(await pending, false);
      assert.equal(micStates.some(([ok]) => ok), false);
      assert.equal(els["#microphone"].checked, false);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(captures, 1, "不会自动重试申请权限");

    // 当前请求被拒绝：复选框回退、错误回调一次、不重试、文本照常
    const els2 = installDom();
    const devices2 = bindDevices(BOOTSTRAP, session, {
      startCapture: async () => { captures += 1; throw Object.assign(new Error("denied"), { name: "NotAllowedError" }); },
      onMicrophoneIntent: (on) => { mode.userIntent(on); },
      onMicrophoneState: (ok, error) => micStates.push([ok, error ? error.name : null]),
    });
    const denied = await devices2.enableMicrophone("user");
    assert.equal(denied, false);
    assert.equal(els2["#microphone"].checked, false);
    assert.deepEqual(micStates.at(-1), [false, "NotAllowedError"]);
    const calls = captures;
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(captures, calls, "拒绝后无自动重试");
    // 拒绝后文字入口仍可用：session.emit 正常、没有残留异常
    assert.equal(session.emit("input.text", { input_id: "u1", text: "测试文本" }), true);
    devices.dispose();
    devices2.dispose();
  }
});

test("mic-mode: 关闭锁定只由新的显式开启或重新打开自动监听解除", () => {
  const mode = createMicMode();
  assert.deepEqual(mode.applySetting(true), {
    autoPref: true, autoSuspended: false, autoListen: true, manualOff: false, permission: "unknown", forceListen: false,
  });
  assert.equal(mode.userIntent(false).autoListen, false);
  assert.equal(mode.applySetting(true).autoListen, false, "重复下发不解除");
  assert.equal(mode.permissionOk().manualOff, false);
  assert.equal(mode.shouldAutoEnable({ asrAvailable: true, connected: true, wantMic: true, micOn: false }), false);
  assert.equal(mode.applySetting(false).autoPref, false);
  assert.equal(mode.applySetting(true).autoListen, true, "显式重新打开才恢复");
  assert.equal(mode.userIntent(false).manualOff, true);
  assert.equal(mode.userIntent(true).manualOff, false, "再点开麦解除锁定");
  assert.equal(mode.autoListen, true);
});
