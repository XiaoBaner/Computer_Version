// V007: one snapshot drives every channel.  A good 2300 ms expression is
// adopted; at 2400 ms light drops and the mouth is moving.  Both the debug
// snapshot and the state channel must be low, zero low-quality affirmative
// events may leave the page, and the prior good suggestion is revoked once so
// the backend does not adopt it.  Channel delivery order must not matter.
import test from "node:test";
import assert from "node:assert/strict";

import { bindDevices } from "../web/avatar-preview/devices.mjs";
import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };
const AFFECT = { valence: 0.2, arousal: 0.82, confidence: 0.6, source: "blendshape-au-v2" };

async function flush() {
  for (let i = 0; i < 3; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function manualDevice(env) {
  const sent = [];
  const session = {
    emit(type, frame) { sent.push({ type, ...frame }); return true; },
    interrupt() {},
    getActiveTurn() { return null; },
  };
  const camera = env.fakeDocument.querySelector("#camera");
  let handlers = null;
  const devices = bindDevices(
    { features: { asr: false, vision: true, vision_revision: 2 } },
    session,
    {
      nowMs: () => env.state.now,
      videoTimeoutMs: 100,
      startVision(videoElement, observe, isCurrent, reportState, control = {}) {
        handlers = { observe, isCurrent, reportState, control };
        return Promise.resolve(() => {});
      },
    },
  );
  camera.checked = true;
  camera.dispatchEvent(new Event("change"));
  for (let i = 0; i < 30; i += 1) {
    await flush();
    if (devices.cameraState() === "on") break;
  }
  assert.equal(devices.cameraState(), "on", "manual camera should be on");
  return { sent, devices, handlers: () => handlers };
}

for (const mode of ["main", "worker"]) {
  test(`V007 ${mode}: low light with mouth action -> snapshot+state low, zero low affirmative events, one protocol revoke`, async () => {
    const env = installEnv();
    try {
      for (let run = 0; run < 10; run += 1) {
        const r = createDeviceRunner(env, { mode });
        await r.enable();
        for (let t = 0; t <= 1500; t += 100) await r.feed(t, { values: REST, light: 130, face: makeFace() });
        for (let t = 1600; t <= 2200; t += 100) await r.feed(t, { values: REST, light: 130, face: makeFace() });
        await r.feed(2300, { values: HOT, light: 130, face: makeFace() });
        for (let t = 2400; t <= 2700; t += 100) await r.feed(t, { values: HOT, light: 10, face: makeFace() });

        const good = r.sent.filter((m) => m.t_ms === 2300 && m.event === "affect_state");
        assert.equal(good.length, 1, `run ${run}: good 2300 affect_state emitted: ${JSON.stringify(r.sent.slice(-4))}`);
        assert.equal(good[0].quality, "good");
        assert.ok(good[0].affect.arousal >= 0.65, `run ${run}: good state carries adoptable arousal`);
        assert.ok(good[0].confidence >= 0.4, `run ${run}: good state carries adoptable confidence`);

        const lowFrames = [2400, 2500, 2600, 2700];
        for (const t of lowFrames) {
          const snapshot = r.debugs.find((d) => d.t_ms === t);
          assert.ok(snapshot, `run ${run}: debug snapshot exists for ${t}`);
          assert.equal(snapshot.quality, "low", `run ${run}: snapshot ${t} low: ${JSON.stringify(snapshot)}`);
          assert.ok(snapshot.reasons.includes("too_dark"), `run ${run}: snapshot ${t} reason too_dark`);
          assert.equal(snapshot.stale, false, `run ${run}: four low frames must not trigger recalibration`);
          const state = r.states.find((s) => s.t_ms === t);
          assert.ok(state, `run ${run}: state channel exists for ${t}`);
          assert.equal(state.quality, "low", `run ${run}: state ${t} low`);
          assert.equal(state.affect?.arousal, good[0].affect.arousal, `run ${run}: same snapshot drives state`);
        }

        const lowSent = r.sent.filter((m) => m.t_ms >= 2400 && m.t_ms <= 2700);
        assert.deepEqual(lowSent.map((m) => [m.t_ms, m.event, m.quality]), [
          [2400, "unavailable", "unavailable"],
        ], `run ${run}: only one protocol revoke on the loss frame: ${JSON.stringify(lowSent)}`);
        assert.equal(lowSent[0].confidence, 0);
        assert.equal(lowSent[0].events, undefined, "revoke carries no fabricated end");
        assert.equal(lowSent[0].affect, undefined, "revoke carries no affect");
        assert.equal(lowSent[0].reasons, undefined, "internal reasons stay local, not wire fields");
        assert.equal(r.sent.some((m) => m.quality === "low"), false,
          `run ${run}: zero low-quality affirmative events on any channel`);
        assert.equal(r.sent.some((m) => m.t_ms >= 2400 && m.event === "mouth_motion"), false,
          `run ${run}: low mouth_motion was not forwarded`);
        assert.equal(r.sent.some((m) => m.t_ms >= 2400 && m.event === "model_result"), false,
          `run ${run}: low model_result was not forwarded`);
        assert.equal(r.errors.length, 0, `run ${run}: no runtime errors: ${JSON.stringify(r.errors)}`);
        assert.equal(r.devices.cameraState(), "on");
        r.dispose();
      }
    } finally {
      env.restore();
    }
  });
}

test("V007 devices: mouth observation and emotion state on the same low frame are order-independent", async () => {
  const env = installEnv();
  try {
    const signatures = [];
    for (const order of ["observation-first", "state-first"]) {
      for (let run = 0; run < 5; run += 1) {
        const session = await manualDevice(env);
        try {
          const { sent, handlers } = session;
          handlers().reportState({ t_ms: 2300, quality: "good", affect: AFFECT, events: [] });
          assert.equal(sent.length, 1, "good state was sent first");
          assert.equal(sent[0].event, "affect_state");
          assert.equal(sent[0].quality, "good");
          const lowObservation = {
            t_ms: 2400, event: "mouth_motion", quality: "low", confidence: 0.95,
            phase: "start", start_ms: 2400, peak_ms: 2400, peak_value: 0.95, end_ms: null,
          };
          const lowState = {
            t_ms: 2400, quality: "low",
            affect: { ...AFFECT, confidence: 0.4 },
            events: [],
          };
          if (order === "observation-first") {
            handlers().observe(lowObservation);
            handlers().reportState(lowState);
          } else {
            handlers().reportState(lowState);
            handlers().observe(lowObservation);
          }
          const lowFrames = sent.filter((m) => m.t_ms === 2400);
          assert.deepEqual(lowFrames.map((m) => [m.event, m.quality, m.confidence]), [
            ["unavailable", "unavailable", 0],
          ], `${order} run ${run}: identical single protocol revoke in both orders: ${JSON.stringify(lowFrames)}`);
          assert.equal(sent.some((m) => m.quality === "low"), false,
            `${order} run ${run}: no low-quality affirmative event`);
          assert.equal(sent.some((m) => m.event === "mouth_motion"), false,
            `${order} run ${run}: low mouth observation dropped regardless of order`);
          assert.deepEqual(lowFrames[0].events, undefined);
          signatures.push(sent.map((m) => [m.t_ms, m.event, m.quality]));
          session.devices.dispose();
        } finally {
          session.devices.dispose();
        }
      }
    }
    assert.deepEqual(signatures[0], signatures[signatures.length - 1],
      "both channel orders must produce the same wire sequence");
  } finally {
    env.restore();
  }
});
