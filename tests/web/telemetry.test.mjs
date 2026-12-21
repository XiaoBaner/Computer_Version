import assert from "node:assert/strict";
import { test } from "node:test";
import { createTelemetry, summarizeLatency } from "../../web/avatar-preview/v4/telemetry.mjs";

test("telemetry bounds the event ring while keeping the newest entries", () => {
  let clock = 1000;
  const telemetry = createTelemetry({ now: () => clock++, eventLimit: 3 });
  for (let i = 0; i < 6; i += 1) telemetry.log("ws", "reply.delta", { turnId: "T1", i });
  const snap = telemetry.snapshot();
  assert.deepEqual(snap.events.map((e) => e.i), [3, 4, 5]);
  assert.equal(snap.events.at(-1).source, "ws");
});

test("turn timing computes each latency segment once the endpoints arrive", () => {
  let clock = 100;
  const telemetry = createTelemetry({ now: () => clock });
  telemetry.turn("T1", { submitAt: 100 });
  clock = 180; telemetry.turn("T1", { firstDeltaAt: 180 });
  clock = 220; telemetry.turn("T1", { firstTextAt: 220 });
  clock = 520; telemetry.turn("T1", { firstAudioAt: 520 });
  clock = 690; telemetry.finishTurn("T1", { playbackStartedAt: 690, errorCode: null });
  const record = telemetry.snapshot().turns[0];
  assert.deepEqual(record.latency, {
    submitToFirstDelta: 80,
    firstDeltaToFirstText: 40,
    firstTextToFirstAudio: 300,
    firstAudioToPlayback: 170,
    firstTextToPlayback: 470,
    submitToPlayback: 590,
    totalMs: 590,
  });
  assert.equal(record.errorCode, null);
});

test("missing timing endpoints stay null instead of fabricating zero", () => {
  assert.deepEqual(summarizeLatency({ submitAt: 10, firstTextAt: 30 }), {
    submitToFirstDelta: null,
    firstDeltaToFirstText: null,
    firstTextToFirstAudio: null,
    firstAudioToPlayback: null,
    firstTextToPlayback: null,
    submitToPlayback: null,
    totalMs: null,
  });
});

test("vision/scene/audio/model snapshots are isolated from later mutation", () => {
  const telemetry = createTelemetry();
  telemetry.setVision({ cameraState: "on", fps: 12 });
  telemetry.setScene({ scene: "room", ducking: false });
  const snap = telemetry.snapshot();
  telemetry.setVision({ cameraState: "off" });
  assert.equal(snap.vision.cameraState, "on");
  assert.equal(snap.vision.fps, 12);
  assert.equal(snap.scene.scene, "room");
  assert.equal(telemetry.snapshot().vision.cameraState, "off");
});

test("turn history keeps the newest turns and never exceeds the limit", () => {
  let clock = 0;
  const telemetry = createTelemetry({ now: () => clock++, turnLimit: 2 });
  telemetry.turn("T1", { submitAt: 1 });
  telemetry.turn("T2", { submitAt: 2 });
  telemetry.turn("T3", { submitAt: 3 });
  assert.deepEqual(telemetry.snapshot().turns.map((t) => t.turnId), ["T3", "T2"]);
});
