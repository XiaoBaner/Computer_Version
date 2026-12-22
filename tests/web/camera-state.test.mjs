import assert from "node:assert/strict";
import { test } from "node:test";
import { bindDevices, resolveCameraAction } from "../../web/avatar-preview/devices.mjs";

class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.hidden = false;
    this.checked = false;
    this.textContent = "";
    this.srcObject = null;
    this.readyState = 0;
    this.detail = [];
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    if (event.type === "camera-state") this.detail.push(event.detail);
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    return true;
  }
  async play() { this.readyState = 2; return true; }
}

function installDom({ getUserMedia }) {
  const ids = ["#microphone", "#camera", "#device-status", "#observation-video",
    "#microphone-option", "#camera-option"];
  const els = Object.fromEntries(ids.map((id) => [id, new FakeElement()]));
  els["#microphone-option"].hidden = true;
  els["#camera-option"].hidden = true;
  globalThis.document = { querySelector: (selector) => els[selector] || null };
  Object.defineProperty(globalThis, "CustomEvent", {
    value: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { mediaDevices: { getUserMedia } }, configurable: true,
  });
  return els;
}

function makeTrack() {
  const track = {
    readyState: "live",
    stops: 0,
    ended: null,
    stop() { this.stops += 1; this.readyState = "ended"; },
    addEventListener(type, fn) { if (type === "ended") this.ended = fn; },
  };
  return track;
}

function makeSession() {
  const emitted = [];
  return {
    emitted,
    emit(type, fields) { emitted.push([type, fields]); return true; },
    interrupt() {}, getActiveTurn() { return null; },
  };
}

const BOOTSTRAP = { features: { asr: true, vision: true, vision_revision: 2 } };

test("resolveCameraAction explicitly enables camera on first mount when settings.camera=true (P0-1)", () => {
  // First mount must not silently absorb want=true as "initialized".
  assert.equal(resolveCameraAction({ initialized: false, applied: null, want: true, canObserve: true }), "enable");
  assert.equal(resolveCameraAction({ initialized: false, applied: null, want: false, canObserve: true }), "init-off");
  assert.equal(resolveCameraAction({ initialized: true, applied: true, want: true, canObserve: true }), "none");
  assert.equal(resolveCameraAction({ initialized: true, applied: true, want: false, canObserve: true }), "disable");
  assert.equal(resolveCameraAction({ initialized: true, applied: false, want: true, canObserve: true }), "enable");
  assert.equal(resolveCameraAction({ initialized: true, applied: false, want: true, canObserve: false }), "none");
});

test("enableCamera runs getUserMedia -> video.play -> startVision without relying on a change event", async () => {
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  let requested = 0, plays = 0, visionStarts = 0, visionStops = 0, visionVideo = null, playState = null;
  let getUserMediaCalled = null;
  const els = installDom({
    getUserMedia: async (constraints) => {
      requested += 1; getUserMediaCalled = constraints; return stream;
    },
  });
  const originalPlay = els["#observation-video"].play.bind(els["#observation-video"]);
  els["#observation-video"].play = async () => { plays += 1; playState = { src: els["#observation-video"].srcObject }; return originalPlay(); };
  const states = [];
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async (video) => {
      visionStarts += 1; visionVideo = video;
      return () => { visionStops += 1; };
    },
    nowMs: () => 42,
    onCameraState: (state) => states.push(state),
  });
  assert.equal(els["#camera-option"].hidden, false);
  assert.equal(typeof devices.enableCamera, "function", "bindDevices must expose enableCamera()");
  assert.equal(typeof devices.disableCamera, "function", "bindDevices must expose disableCamera()");
  assert.equal(devices.cameraState(), "off");

  const ok = await devices.enableCamera();
  assert.equal(ok, true);
  assert.deepEqual(getUserMediaCalled, { video: true });
  assert.equal(requested, 1);
  assert.equal(plays, 1);
  assert.deepEqual(playState, { src: stream });
  assert.equal(visionStarts, 1);
  assert.equal(visionVideo, els["#observation-video"]);
  assert.equal(els["#camera"].checked, true);
  assert.equal(els["#camera"].checked && track.readyState === "live", true);
  assert.ok(els["#observation-video"].readyState >= 2);
  assert.equal(els["#observation-video"].srcObject, stream);
  assert.deepEqual(states, ["requesting", "on"]);
  assert.equal(devices.cameraState(), "on");

  // Repeated enable while already on is idempotent.
  assert.equal(await devices.enableCamera(), true);
  assert.equal(requested, 1);
  assert.equal(plays, 1);
  assert.equal(visionStarts, 1);

  assert.equal(await devices.disableCamera(), true);
  assert.equal(track.stops, 1);
  assert.equal(track.readyState, "ended");
  assert.equal(visionStops, 1);
  assert.equal(els["#observation-video"].srcObject, null);
  assert.equal(els["#camera"].checked, false);
  assert.deepEqual(states, ["requesting", "on", "stopping", "off"]);
  assert.equal(devices.cameraState(), "off");
  devices.dispose();
});

test("camera failures map to denied / no-device / unsupported / error and roll back state", async () => {
  const cases = [
    ["NotAllowedError", "denied", /权限/],
    ["SecurityError", "denied", /权限/],
    ["NotFoundError", "no-device", /没有找到/],
    ["NotReadableError", "error", /占用/],
    ["NotSupportedError", "unsupported", /不支持|没有找到|设备/],
  ];
  for (const [name, expectedState, messagePattern] of cases) {
    const error = Object.assign(new Error(name), { name });
    const els = installDom({ getUserMedia: async () => { throw error; } });
    const states = [];
    const devices = bindDevices(BOOTSTRAP, makeSession(), {
      startCapture: async () => () => {},
      startVision: async () => () => {},
      nowMs: () => 0,
      onCameraState: (state, message) => states.push([state, message || ""]),
    });
    assert.equal(await devices.enableCamera(), false);
    assert.equal(els["#camera"].checked, false, name);
    assert.deepEqual(states.map((s) => s[0]), ["requesting", expectedState], name);
    assert.match(states.at(-1)[1], messagePattern, name);
    assert.equal(devices.cameraState(), expectedState, name);
    devices.dispose();
  }

  // startVision rejection is a vision error, not a permission problem.
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const els = installDom({ getUserMedia: async () => stream });
  const states = [];
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => { throw new Error("model load failed"); },
    nowMs: () => 0,
    onCameraState: (state, message) => states.push([state, message || ""]),
  });
  assert.equal(await devices.enableCamera(), false);
  assert.deepEqual(states.map((s) => s[0]), ["requesting", "error"]);
  assert.match(states.at(-1)[1], /视觉模块/);
  assert.equal(track.stops, 1);
  assert.equal(els["#observation-video"].srcObject, null);
  assert.equal(devices.cameraState(), "error");
  devices.dispose();
});

test("disableCamera during pending getUserMedia cancels the late stream without starting vision", async () => {
  let resolveMedia;
  const mediaPromise = new Promise((resolve) => { resolveMedia = resolve; });
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  let visionStarts = 0;
  const els = installDom({ getUserMedia: () => mediaPromise });
  const states = [];
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => { visionStarts += 1; return () => {}; },
    nowMs: () => 0,
    onCameraState: (state) => states.push(state),
  });
  const pending = devices.enableCamera();
  assert.equal(devices.cameraState(), "requesting");
  assert.equal(await devices.disableCamera(), true);
  assert.equal(devices.cameraState(), "off");
  resolveMedia(stream);
  assert.equal(await pending, false);
  assert.equal(visionStarts, 0);
  assert.equal(track.stops, 1);
  assert.equal(els["#camera"].checked, false);
  assert.deepEqual(states, ["requesting", "stopping", "off"]);
  devices.dispose();
});

test("external track end maps to disconnected and leaves camera released", async () => {
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  let visionStops = 0;
  const els = installDom({ getUserMedia: async () => stream });
  const states = [];
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => () => { visionStops += 1; },
    nowMs: () => 0,
    onCameraState: (state, message) => states.push([state, message || ""]),
  });
  assert.equal(await devices.enableCamera(), true);
  assert.equal(typeof track.ended, "function");
  track.ended();
  assert.equal(els["#camera"].checked, false);
  assert.equal(visionStops, 1);
  assert.equal(els["#observation-video"].srcObject, null);
  assert.equal(devices.cameraState(), "disconnected");
  assert.deepEqual(states.map((s) => s[0]), ["requesting", "on", "disconnected"]);
  assert.match(states.at(-1)[1], /断开/);
  devices.dispose();
});

test("dispose releases hardware without firing settings-off (saved camera=true survives teardown)", async () => {
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  let visionStops = 0;
  const els = installDom({ getUserMedia: async () => stream });
  const states = [];
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => () => { visionStops += 1; },
    nowMs: () => 0,
    onCameraState: (state) => states.push(state),
  });
  assert.equal(await devices.enableCamera(), true);
  assert.deepEqual(states, ["requesting", "on"]);
  devices.dispose();
  assert.equal(track.stops, 1);
  assert.equal(visionStops, 1);
  assert.equal(els["#observation-video"].srcObject, null);
  assert.equal(els["#camera"].checked, false);
  // Teardown still emits its DOM state event, but does not tell the settings
  // hook camera=false (otherwise reload/remount would lose saved camera=true).
  assert.deepEqual(states, ["requesting", "on"]);
  assert.equal(els["#observation-video"].detail.at(-1).state, "off");
  assert.equal(devices.cameraState(), "off");
});


test("video.play never resolving times out, releases tracks, and does not block a retry", async () => {
  const track1 = makeTrack();
  const stream1 = { getTracks: () => [track1], getVideoTracks: () => [track1] };
  const track2 = makeTrack();
  const stream2 = { getTracks: () => [track2], getVideoTracks: () => [track2] };
  let calls = 0;
  const els = installDom({ getUserMedia: async () => (++calls === 1 ? stream1 : stream2) });
  els["#observation-video"].play = () => {
    if (calls === 1) return new Promise(() => {});
    els["#observation-video"].readyState = 2;
    return Promise.resolve();
  };
  const states = [];
  const t0 = Date.now();
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => () => {},
    nowMs: () => 0, videoTimeoutMs: 30,
    onCameraState: (state) => states.push(state),
  });
  const ok = await devices.enableCamera();
  assert.equal(ok, false);
  assert.ok(Date.now() - t0 >= 20);
  assert.equal(track1.stops, 1);
  assert.equal(els["#camera"].checked, false);
  assert.equal(els["#observation-video"].srcObject, null);
  assert.deepEqual(states, ["requesting", "error"]);
  assert.equal(devices.cameraState(), "error");
  // A second attempt is not stuck behind the timed-out promise.
  assert.equal(await devices.enableCamera(), true);
  assert.equal(track2.readyState, "live");
  assert.equal(devices.cameraState(), "on");
  devices.dispose();
});

test("disableCamera cancels a hanging video.play immediately and late resolution cannot mark on", async () => {
  let resolvePlay;
  const playPromise = new Promise((resolve) => { resolvePlay = resolve; });
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const els = installDom({ getUserMedia: async () => stream });
  els["#observation-video"].play = () => playPromise;
  const states = [];
  let visionStarts = 0;
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => { visionStarts += 1; return () => {}; },
    nowMs: () => 0, videoTimeoutMs: 5000,
    onCameraState: (state) => states.push(state),
  });
  const pending = devices.enableCamera();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await devices.disableCamera(), true);
  assert.equal(track.stops, 1);
  assert.equal(devices.cameraState(), "off");
  resolvePlay();
  assert.equal(await pending, false);
  assert.equal(visionStarts, 0);
  assert.equal(devices.cameraState(), "off");
  assert.deepEqual(states, ["requesting", "stopping", "off"]);
  devices.dispose();
});

test("track ending while startVision is loading never reaches on", async () => {
  let resolveVision;
  const visionPromise = new Promise((resolve) => { resolveVision = resolve; });
  const track = makeTrack();
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const els = installDom({ getUserMedia: async () => stream });
  let visionStops = 0;
  const states = [];
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => {},
    startVision: async () => visionPromise,
    nowMs: () => 0,
    onCameraState: (state) => states.push(state),
  });
  const pending = devices.enableCamera();
  await new Promise((resolve) => setTimeout(resolve, 5));
  track.readyState = "ended";
  track.ended();
  assert.equal(devices.cameraState(), "disconnected");
  resolveVision(() => { visionStops += 1; });
  assert.equal(await pending, false);
  assert.equal(visionStops, 1);
  assert.deepEqual(states, ["requesting", "disconnected"]);
  assert.equal(els["#camera"].checked, false);
  devices.dispose();
});

test("insecure context hides camera and reports insecure-context without getUserMedia", async () => {
  const els = installDom({ getUserMedia: async () => { throw new Error("must not call"); } });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  Object.defineProperty(globalThis, "isSecureContext", { value: false, configurable: true });
  try {
    const states = [];
    const devices = bindDevices(BOOTSTRAP, makeSession(), {
      startCapture: async () => () => {},
      startVision: async () => () => {},
      onCameraState: (state, message) => states.push([state, message || ""]),
    });
    assert.equal(els["#camera-option"].hidden, true);
    assert.equal(els["#microphone-option"].hidden, true);
    assert.deepEqual(states.map((s) => s[0]), ["insecure-context"]);
    assert.match(states[0][1], /HTTPS|localhost/);
    assert.equal(devices.cameraState(), "insecure-context");
    assert.equal(await devices.enableCamera(), false);
    devices.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, "isSecureContext", previous);
    else delete globalThis.isSecureContext;
  }
});

test("disconnect releases camera and microphone tracks and notifies settings-off", async () => {
  const camTrack = makeTrack();
  const camStream = { getTracks: () => [camTrack], getVideoTracks: () => [camTrack] };
  const micStream = { getTracks: () => [{ stop() { this.stopped = true; }, stopped: false }] };
  const els = installDom({
    getUserMedia: async (constraints) => constraints.video ? camStream : micStream,
  });
  let visionStops = 0, capStops = 0, micState = null;
  const devices = bindDevices(BOOTSTRAP, makeSession(), {
    startCapture: async () => () => { capStops += 1; },
    startVision: async () => () => { visionStops += 1; },
    nowMs: () => 0,
    onCameraState: () => {},
    onMicrophoneState: (ok) => { micState = ok; },
  });
  assert.equal(await devices.enableCamera(), true);
  els["#microphone"].checked = true;
  els["#microphone"].dispatchEvent({ type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const result = devices.disconnect();
  assert.deepEqual(result, { camera: true, microphone: true });
  assert.equal(camTrack.readyState, "ended");
  assert.equal(visionStops, 1);
  assert.equal(capStops, 1);
  assert.equal(els["#camera"].checked, false);
  assert.equal(els["#microphone"].checked, false);
  assert.equal(devices.cameraState(), "disconnected");
  assert.equal(micState, false);
  devices.dispose();
});
