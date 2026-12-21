import assert from "node:assert/strict";
import { test } from "node:test";
import {
  anchorsFromLandmarks, anchorsValid, defaultAnchors, manualRigManifest, normalizeAnchors,
} from "../../web/avatar-preview/v4/photo-calibrate.mjs";
import { validatePhotoFile, progressOf, STEP_DEFS } from "../../web/avatar-preview/v4/photo-upload.mjs";
import { inspectFace, validateFace } from "../../web/avatar-preview/photo-fit.mjs";
import { validateRigManifest } from "../../web/avatar-preview/v4/avatar-contract.mjs";
import { mouthTargets, expressionTargets } from "../../web/avatar-preview/portrait-rig.mjs";

function faceLandmarks({ closeEyes = false, openMouth = false } = {}) {
  const points = Array.from({ length: 478 }, () => ({ x: .5, y: .5, z: 0 }));
  const set = (id, x, y) => { points[id] = { x, y, z: 0 }; };
  set(234, .25, .5); set(454, .75, .5); set(10, .5, .2); set(152, .5, .84);
  set(1, .5, .5); set(33, .35, .43); set(263, .65, .43);
  set(159, .35, closeEyes ? .47 : .43); set(145, .35, closeEyes ? .47 : .47);
  set(386, .65, closeEyes ? .47 : .43); set(374, .65, closeEyes ? .47 : .47);
  set(61, .41, .65); set(291, .59, .65);
  set(13, .5, openMouth ? .63 : .65); set(14, .5, openMouth ? .72 : .65);
  return points;
}

test("inspectFace reports structured person/single/eyes/mouth/pose/resolution checks", () => {
  const good = inspectFace([faceLandmarks()], 800, 900);
  assert.equal(good.ok, true);
  assert.deepEqual(good.checks, { person: true, single: true, eyes: true, mouth: true, pose: true, resolution: true });
  const none = inspectFace([], 800, 900);
  assert.equal(none.ok, false);
  assert.equal(none.checks.person, false);
  const multi = inspectFace([faceLandmarks(), faceLandmarks()], 800, 900);
  assert.equal(multi.checks.single, false);
  assert.match(multi.issues[0].message, /多张人脸/);
  const closed = inspectFace([faceLandmarks({ closeEyes: true })], 800, 900);
  assert.equal(closed.checks.eyes, false);
  assert.equal(closed.checks.mouth, true);
  const open = inspectFace([faceLandmarks({ openMouth: true })], 800, 900);
  assert.equal(open.checks.eyes, true);
  assert.equal(open.checks.mouth, false);
  // legacy validateFace still throws with the same user-facing message
  assert.throws(() => validateFace([], 800, 900), /没看清脸部/);
});

test("four-point normalization keeps eye/mouth/chin order and rejects squashed points", () => {
  const moved = normalizeAnchors({
    leftEye: { x: 0.7, y: 0.3 }, rightEye: { x: 0.2, y: 0.3 },
    mouth: { x: 0.5, y: 0.1 }, chin: { x: 0.5, y: 0.2 },
  });
  assert.ok(moved.leftEye.x < moved.rightEye.x);
  assert.ok(moved.mouth.y > (moved.leftEye.y + moved.rightEye.y) / 2);
  assert.ok(moved.chin.y > moved.mouth.y);
  assert.equal(anchorsValid(defaultAnchors()).ok, true);
  const repaired = anchorsValid({ ...defaultAnchors(), leftEye: { x: .49, y: .4 }, rightEye: { x: .51, y: .4 } });
  assert.equal(repaired.ok, true);
  assert.ok(repaired.anchors.rightEye.x - repaired.anchors.leftEye.x >= 0.2);
  const squashed = anchorsValid({
    leftEye: { x: .49, y: .01 }, rightEye: { x: .51, y: .01 },
    mouth: { x: .5, y: .95 }, chin: { x: .5, y: .99 },
  });
  assert.equal(squashed.ok, false);
  const fromLandmarks = anchorsFromLandmarks(faceLandmarks().map((p) => [p.x * 800, p.y * 900, 0]), 800, 900);
  assert.ok(fromLandmarks.leftEye.x < fromLandmarks.rightEye.x);
  assert.ok(fromLandmarks.chin.y > fromLandmarks.mouth.y);
});

test("manual four-point calibration produces a valid versioned RigManifest", () => {
  const anchors = defaultAnchors();
  const manifest = manualRigManifest(anchors, { width: 1086, height: 1448 }, { width: 800, height: 900 });
  assert.equal(manifest.type, "manual-4pt");
  assert.equal(manifest.rig.calibration, "four-point");
  assert.equal(manifest.eyelids.length, 3);
  assert.equal(manifest.mouths.length, 5);
  assert.equal(validateRigManifest(manifest).ok, true);
  assert.ok(manifest.anchors.leftEye.x < manifest.anchors.rightEye.x);
  assert.deepEqual(manifest.calibration.method, "four-point");
});

test("upload validation and detection progress are pure and bounded", () => {
  assert.equal(validatePhotoFile(null).ok, false);
  assert.equal(validatePhotoFile({ type: "image/gif", size: 10 }).ok, false);
  assert.equal(validatePhotoFile({ type: "image/png", size: 8 * 1024 * 1024 + 1 }).ok, false);
  assert.equal(validatePhotoFile({ type: "image/jpeg", size: 1024 }).ok, true);
  const steps = Object.fromEntries(STEP_DEFS.map((s) => [s.id, { status: "pending" }]));
  assert.equal(progressOf(steps).pct, 0);
  steps.person.status = "pass";
  steps.single.status = "fail";
  assert.deepEqual(progressOf(steps), { done: 2, total: STEP_DEFS.length, pct: Math.round(2 / STEP_DEFS.length * 100) });
});

test("five mouth shapes and three eyelids are represented in rig poses", () => {
  const posed = (mouth, amount = 0.8) => mouthTargets({ mouth, mouthTone: .45, jawLevel: .6 }, amount);
  assert.deepEqual(posed("pressed"), { gap: 0, width: 0.82, jaw: 0 });
  assert.equal(posed("closed").gap, 0);
  const round = posed("round"), wide = posed("wide"), slight = posed("slightly_open");
  assert.ok(round.width < slight.width && slight.width < wide.width);
  assert.ok(round.gap > 0 && slight.gap > 0 && wide.gap > 0);
  assert.equal(expressionTargets({ eyelid: "closed" }).blink, 1);
  assert.equal(expressionTargets({ eyelid: "half" }).blink, .52);
  assert.equal(expressionTargets({ eyelid: "open" }).blink, 0);
});
