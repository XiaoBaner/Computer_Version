// B008 spec 05.1: every early-return frame updates the debug snapshot, and a
// face-loss/reset frame must not copy the previous frame's brightness, gaze or
// mouth/expression state.
import test from "node:test";
import assert from "node:assert/strict";

import { createSignalTracker } from "../vision/runtime/signals.js";

function centeredFace(overrides = {}) {
  const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  points[1] = { x: 0.5, y: 0.55 };
  points[10] = { x: 0.5, y: 0.3 };
  points[152] = { x: 0.5, y: 0.78 };
  points[33] = { x: 0.38, y: 0.45 };
  points[133] = { x: 0.46, y: 0.45 };
  points[362] = { x: 0.54, y: 0.45 };
  points[263] = { x: 0.62, y: 0.45 };
  points[468] = { x: 0.42, y: 0.45 };
  points[473] = { x: 0.58, y: 0.45 };
  return Object.assign(points, overrides);
}

function blend(pairs) {
  return [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
}

test("mouth_motion end frame updates debug before returning", () => {
  const tracker = createSignalTracker();
  const face = centeredFace();
  let talking = 0;
  for (let t = 0; t <= 240; t += 80) {
    const observation = tracker.push({
      t_ms: t,
      landmarks: face,
      blendshapes: blend([["jawOpen", 0.7]]),
      brightness: 130,
    });
    if (observation?.event === "mouth_motion") talking += 1;
    const debug = tracker.debug();
    assert.equal(debug.t_ms, t, `talking frame ${t} debug t_ms`);
  }
  assert.ok(talking >= 1, "mouth_motion started");
  // Now close the mouth and change brightness on the release frame.
  let release = null;
  for (let i = 0; i < 20 && !release; i += 1) {
    const at = 4000 + i * 40;
    const brightness = 77 + i;
    const observation = tracker.push({
      t_ms: at,
      landmarks: face,
      blendshapes: blend([["jawOpen", 0]]),
      brightness,
    });
    const debug = tracker.debug();
    assert.equal(debug.t_ms, at, `release frame ${at}: debug must be from this frame`);
    assert.equal(debug.brightness, brightness, `release frame ${at}: brightness updated`);
    if (observation?.event === "mouth_motion" && observation.phase === "end") {
      release = { at, brightness, debug, observation };
    }
  }
  assert.ok(release, "mouth_motion end frame observed");
  assert.equal(release.debug.mouthActive, false);
  assert.equal(release.debug.raw, 0);
  assert.ok(release.debug.smoothed < 0.1, `smoothed=${release.debug.smoothed}`);
});

test("head_turn end frame updates debug before returning", () => {
  const tracker = createSignalTracker();
  const rest = centeredFace();
  const turned = centeredFace({ 1: { x: 0.66, y: 0.55 } });
  let end = null;
  // Turn for enough frames to arm and emit the start event.
  for (let t = 0; t <= 1200; t += 80) {
    tracker.push({ t_ms: t, landmarks: t < 160 ? rest : turned, blendshapes: blend([["jawOpen", 0.02]]), brightness: 130 });
  }
  // Return gradually so the release condition accepts the frame.
  for (let i = 0; i < 20 && !end; i += 1) {
    const at = 2000 + i * 80;
    const landing = i % 2 === 0 ? rest : centeredFace({ 1: { x: 0.48 + (i % 3) * 0.01, y: 0.55 } });
    const observation = tracker.push({
      t_ms: at,
      landmarks: landing,
      blendshapes: blend([["jawOpen", 0.02]]),
      brightness: 99,
    });
    const debug = tracker.debug();
    assert.equal(debug.t_ms, at, `recall frame ${at}: debug t_ms updated`);
    if (observation?.event === "head_turn" && observation.phase === "end") {
      end = { at, debug, observation };
    }
  }
  assert.ok(end, "head_turn end frame observed");
  assert.equal(end.debug.t_ms, end.at);
  assert.equal(end.debug.headTurned, false);
  assert.equal(end.debug.brightness, 99);
  assert.equal(end.debug.yawRaw, 0, "centered final frame reports current pose, not previous yaw");
});

test("face loss and reset never copy previous brightness, gaze or mouth state", () => {
  const tracker = createSignalTracker();
  const face = centeredFace();
  tracker.push({ t_ms: 0, landmarks: face, blendshapes: blend([["jawOpen", 0.6]]), brightness: 131 });
  tracker.push({ t_ms: 100, landmarks: face, blendshapes: blend([["jawOpen", 0.6]]), brightness: 131 });
  const withFace = tracker.debug();
  assert.equal(withFace.face, true);
  assert.equal(withFace.brightness, 131);

  tracker.push({ t_ms: 180, landmarks: null, blendshapes: null, brightness: 44 });
  const lost = tracker.debug();
  assert.equal(lost.t_ms, 180);
  assert.equal(lost.face, false);
  assert.equal(lost.quality, "unavailable");
  assert.deepEqual(lost.reasons, ["no_face"]);
  assert.equal(lost.brightness, 44, "uses this frame's brightness, not the last face frame's");
  assert.equal(lost.gazeX, null);
  assert.equal(lost.gazeY, null);
  assert.equal(lost.raw, 0);
  assert.equal(lost.smoothed, 0);
  assert.equal(lost.mouthActive, false);
  assert.equal(lost.yawRaw, 0);

  tracker.push({ t_ms: 260, landmarks: null, blendshapes: null, brightness: null });
  const missing = tracker.debug();
  assert.equal(missing.brightness, null, "missing brightness stays null");

  tracker.reset();
  const reset = tracker.debug();
  assert.equal(reset.face, false);
  assert.equal(reset.quality, "unavailable");
  assert.deepEqual(reset.reasons, ["no_face"]);
  assert.equal(reset.brightness, null);
  assert.equal(reset.gazeX, null);
  assert.equal(reset.gazeY, null);
  assert.equal(reset.raw, 0);
  assert.equal(reset.smoothed, 0);
  assert.equal(reset.mouthActive, false);
  assert.equal(reset.headTurned, false);
  assert.equal(reset.t_ms, null);
});
