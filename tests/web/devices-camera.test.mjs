import assert from "node:assert/strict";
import { test } from "node:test";
import { bindDevices } from "../../web/avatar-preview/devices.mjs";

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

function fakeSession() {
  const emitted = [];
  return {
    emitted,
    emit(type, fields) { emitted.push([type, fields]); return true; },
    interrupt() {}, getActiveTurn() { return null; },
  };
}

const BOOTSTRAP = { features: { asr: true, vision: true, vision_revision: 2 } };

test("camera button opens getUserMedia -> startVision and announces on/off", async () => {
  let trackStop = 0, endedHandler, stoppedVision = 0, visionVideo = null, observe = null, report = null;
  const track = {
    readyState: "live",
    stop() { trackStop += 1; },
    addEventListener(type, fn) { if (type === "ended") endedHandler = fn; },
  };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  let requested = 0;
  const els = installDom({ getUserMedia: async (constraints) => { requested += 1; assert.deepEqual(constraints, { video: true }); return stream; } });
  const session = fakeSession();
  const states = [];
  const devices = bindDevices(BOOTSTRAP, session, {
    startCapture: async () => () => {},
    startVision: async (video, onObservation, isCurrent, reportState) => {
      visionVideo = video; observe = onObservation; report = reportState;
      return () => { stoppedVision += 1; };
    },
    nowMs: () => 42,
    onCameraState: (state, message) => states.push([state, message || ""]),
  });
  assert.equal(els["#camera-option"].hidden, false);
  assert.equal(els["#microphone-option"].hidden, false);
  devices.ready();  // initial unavailable observation takes seq 0

  els["#camera"].checked = true;
  els["#camera"].dispatchEvent({ type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(requested, 1);
  assert.equal(visionVideo, els["#observation-video"]);
  assert.equal(els["#observation-video"].srcObject, stream);
  assert.deepEqual(states.map((s) => s[0]), ["requesting", "on"]);
  assert.equal(typeof observe, "function");
  // observation forwarding uses the same page clock and v2 affect stream.
  observe({ t_ms: 123.4, event: "mouth_motion", quality: "good", confidence: 0.8 });
  assert.equal(session.emitted.some(([type, fields]) => type === "vision.event" && fields.t_ms === 123 && fields.seq === 1), true);
  report({ quality: "good", affect: { valence: 0.4, arousal: 0.5 } });
  assert.equal(session.emitted.some(([type, fields]) => type === "vision.event" && fields.event === "affect_state"), true);

  els["#camera"].checked = false;
  els["#camera"].dispatchEvent({ type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stoppedVision, 1);
  assert.ok(trackStop >= 1);
  assert.equal(states.at(-1)[0], "off");

  // Track ending externally resets the checkbox and reports off.
  els["#camera"].checked = true;
  els["#camera"].dispatchEvent({ type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(typeof endedHandler, "function");
  endedHandler();
  assert.equal(els["#camera"].checked, false);
  assert.equal(states.at(-1)[0], "disconnected");
  assert.match(states.at(-1)[1], /断开/);
  devices.dispose();
});

test("camera permission denial reports a clear permission error and leaves the checkbox off", async () => {
  const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
  const els = installDom({ getUserMedia: async () => { throw denied; } });
  const states = [];
  const devices = bindDevices(BOOTSTRAP, fakeSession(), {
    startCapture: async () => () => {},
    startVision: async () => () => {},
    nowMs: () => 0,
    onCameraState: (state, message) => states.push([state, message || ""]),
  });
  els["#camera"].checked = true;
  els["#camera"].dispatchEvent({ type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(els["#camera"].checked, false);
  assert.deepEqual(states.map((s) => s[0]), ["requesting", "denied"]);
  assert.match(states.at(-1)[1], /权限/);
  assert.match(els["#device-status"].textContent, /权限/);
  devices.dispose();
});

test("no startVision keeps the camera option hidden (features.vision alone is not enough)", () => {
  const els = installDom({ getUserMedia: async () => { throw new Error("should not call"); } });
  const devices = bindDevices(BOOTSTRAP, fakeSession(), { startCapture: async () => () => {}, nowMs: () => 0 });
  assert.equal(els["#camera-option"].hidden, true);
  devices.dispose();
});
