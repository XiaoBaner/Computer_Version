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

import { photoModelFailureMessage, photoModelStatus, PHOTO_MODEL_FILES } from "../../web/avatar-preview/v4/photo-models.mjs";
import { photoRigSaveGate } from "../../web/avatar-preview/v4/photo-upload.mjs";
import { buildAvatarContract, buildRigManifest, photoRestoreGate } from "../../web/avatar-preview/v4/avatar-contract.mjs";
import { matte } from "../../web/avatar-preview/photo-fit.mjs";

test("photo model preflight consumes /ready and fails closed on hash mismatch", async () => {
  const seen = [];
  const readyPayload = {
    ready: false, components: { photo_avatar: { ready: true, reason: null, missing: [], mismatched: [] } },
  };
  const ready = await photoModelStatus(async (url, opts) => {
    seen.push([url.pathname, opts.method]);
    return {
      ok: false, status: 503,
      json: async () => (url.pathname === "/ready" ? readyPayload : { ok: true }),
    };
  }, "https://example.test/models/");
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.missing, []);
  assert.equal(ready.source, "ready");
  assert.equal(ready.checked, PHOTO_MODEL_FILES.length);
  assert.deepEqual(seen, [["/ready", "GET"]]);

  const mismatched = await photoModelStatus(async (url) => {
    assert.equal(url.pathname, "/ready");
    return {
      ok: false, status: 503,
      json: async () => ({
        ready: false, reason: "model_hash_mismatch",
        components: {
          photo_avatar: {
            ready: false, reason: "model_hash_mismatch", missing: [],
            mismatched: ["face_landmarker.task"],
          },
        },
      }),
    };
  }, "https://example.test/models/");
  assert.equal(mismatched.ready, false);
  assert.equal(mismatched.reason, "model_hash_mismatch");
  assert.deepEqual(mismatched.mismatched, ["face_landmarker.task"]);
  assert.match(photoModelFailureMessage(mismatched), /哈希校验失败/);

  const missing = await photoModelStatus(async () => ({
    ok: true,
    json: async () => ({
      components: {
        photo_avatar: {
          ready: false, reason: "missing_local_models",
          missing: ["selfie_segmenter.tflite"], mismatched: [],
        },
      },
    }),
  }), "https://example.test/models/");
  assert.equal(missing.ready, false);
  assert.deepEqual(missing.missing, ["selfie_segmenter.tflite"]);

  const offline = await photoModelStatus(async () => { throw new Error("offline"); });
  assert.equal(offline.ready, false);
  assert.equal(offline.reason, "readiness_unavailable");
  assert.match(photoModelFailureMessage(offline), /\/ready/);
});

test("manual four-point photo rigs cannot pass the formal save gate", () => {
  const manual = {
    rigManifest: { type: "manual-4pt" },
    detection: { manual: true, checks: { matteEdge: false, mouthRig: true } },
    quality: { matteScore: 0 },
  };
  const blocked = photoRigSaveGate(manual);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "manual_fallback");
  assert.match(blocked.message, /不能保存/);

  const noMatte = {
    rigManifest: { type: "pr65-webgl2" },
    detection: { manual: false, checks: { matteEdge: false, mouthRig: true } },
    quality: { matteScore: 0.8 },
  };
  assert.equal(photoRigSaveGate(noMatte).reason, "missing_checks");
  const zeroMatte = {
    rigManifest: { type: "pr65-webgl2" },
    detection: { manual: false, checks: { matteEdge: true, mouthRig: true } },
    quality: { matteScore: 0 },
  };
  assert.equal(photoRigSaveGate(zeroMatte).reason, "matte_not_verified");
  const autoPoints = faceLandmarks().map((p) => [p.x * 800, p.y * 900, 0]);
  const autoManifest = buildRigManifest({
    source: "photo", canvas: { width: 1086, height: 1448 },
    landmarks: { points: autoPoints, width: 800, height: 900 },
    rig: { type: "pr65-webgl2" },
    textures: [{ role: "face", width: 800, height: 900, format: "image/png" }],
  });
  const autoSubject = { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 };
  const auto = {
    rigManifest: autoManifest,
    landmarks: { points: autoPoints, width: 800, height: 900 },
    detection: { manual: false, checks: { matteEdge: true, subjectConsistency: true, mouthRig: true }, subject: autoSubject },
    quality: { matteScore: 0.81 },
  };
  assert.equal(photoRigSaveGate(auto).ok, true);
  const noSubject = { ...auto, detection: { manual: false, checks: { matteEdge: true, mouthRig: true } } };
  assert.equal(photoRigSaveGate(noSubject).ok, false);
  assert.equal(photoRigSaveGate(noSubject).reason, "subject_not_verified");
  const badSubject = {
    ...auto,
    detection: {
      manual: false, checks: { matteEdge: true, mouthRig: true },
      subject: { ok: false, reason: "subject_face_missing", centralCoverage: 0, componentRatio: 1, minComponentCoverage: 0 },
    },
  };
  assert.equal(photoRigSaveGate(badSubject).ok, false);
  assert.equal(photoRigSaveGate(badSubject).reason, "subject_face_missing");
});

test("avatar contract persists detection and restore refuses manual or evidence-free records", () => {
  const points = faceLandmarks().map((p) => [p.x, p.y, 0]);
  const detection = {
    manual: false, checks: { matteEdge: true, mouthRig: true }, issues: [],
    subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 },
  };
  const manifest = buildRigManifest({
    source: "photo", canvas: { width: 1086, height: 1448 },
    landmarks: { points, width: 800, height: 900 },
    rig: { type: "pr65-webgl2" },
    textures: [{ role: "face", width: 800, height: 900, format: "image/png" }],
  });
  const record = buildAvatarContract({
    avatarId: "a1", source: "photo", transparentAsset: "data:image/png;base64,AA==",
    landmarks: { points, width: 800, height: 900 }, rigManifest: manifest,
    quality: { matteScore: 0.8 }, detection,
  });
  assert.deepEqual(record.detection, detection);
  assert.equal(photoRestoreGate(record).ok, true);

  const legacyManual = { ...record, rigManifest: { type: "manual-4pt", version: 2 },
    detection: { manual: true, checks: { matteEdge: false, mouthRig: true } }, quality: { matteScore: 0 } };
  assert.equal(photoRestoreGate(legacyManual).ok, false);
  assert.equal(photoRestoreGate(legacyManual).reason, "manual_fallback");
  const legacyNoEvidence = { ...record };
  delete legacyNoEvidence.detection;
  assert.equal(photoRestoreGate(legacyNoEvidence).ok, false);
  assert.equal(photoRestoreGate(legacyNoEvidence).reason, "missing_detection_checks");
  const fakeChecks = { ...record, detection: { manual: false, checks: {} } };
  assert.equal(photoRestoreGate(fakeChecks).ok, false);
  const noSubject = { ...record, detection: { manual: false, checks: { matteEdge: true, mouthRig: true } } };
  assert.equal(photoRestoreGate(noSubject).ok, false);
  assert.equal(photoRestoreGate(noSubject).reason, "subject_not_verified");
});

function fakeMatteCanvas(W, H) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 120; data[i * 4 + 1] = 110; data[i * 4 + 2] = 90; data[i * 4 + 3] = 255;
  }
  const canvas = {
    width: W, height: H,
    getContext() {
      return {
        getImageData() { return { data: data.slice(), width: W, height: H }; },
        putImageData(frame) { data.set(frame.data); },
      };
    },
  };
  const maskWith = (fn) => ({
    width: W, height: H,
    getAsFloat32Array() {
      const out = new Float32Array(W * H);
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) out[y * W + x] = fn(x, y);
      return out;
    },
  });
  return { canvas, maskWith };
}

test("matte enforces transparent corners and rejects a rectangle of opaque background", () => {
  const { canvas, maskWith } = fakeMatteCanvas(20, 20);
  // Corners stay opaque while coverage remains in range.
  const cornerOpaque = maskWith((x, y) => {
    const corner = (x < 3 || x >= 17) && (y < 3 || y >= 17);
    const center = x >= 6 && x < 14 && y >= 6 && y < 14;
    return corner || center ? 1 : 0;
  });
  assert.throws(() => matte(canvas, cornerOpaque), /四角仍不透明/);
  // The whole frame as foreground is also rejected (no background separated).
  assert.throws(() => matte(canvas, maskWith(() => 1)), /背景没有被分离/);
  // Center-only foreground yields transparent corners and passes.
  const center = maskWith((x, y) => (x >= 5 && x < 15 && y >= 5 && y < 15 ? 1 : 0));
  const result = matte(canvas, center);
  assert.ok(result.cornerAlpha.every((alpha) => alpha <= 16));
  assert.ok(result.coverage >= 0.04 && result.coverage <= 0.94);
  assert.ok(result.score > 0);
});

import { placesModelFailureMessage, placesModelStatus, PLACES_MODEL_FILES } from "../../web/avatar-preview/places365.mjs";

test("Places365 preflight consumes /ready and rejects hash mismatches", async () => {
  const seen = [];
  const ok = await placesModelStatus(async (url, opts) => {
    seen.push([url.pathname, opts.method]);
    return {
      ok: false, status: 503,
      json: async () => ({ components: { scene_model: {
        ready: true, reason: null, missing: [], mismatched: [], checked: PLACES_MODEL_FILES.length,
      } } }),
    };
  }, "https://example.test/places365/");
  assert.equal(ok.ready, true);
  assert.equal(ok.checked, PLACES_MODEL_FILES.length);
  assert.deepEqual(seen, [["/ready", "GET"]]);

  const mismatched = await placesModelStatus(async () => ({
    ok: false, status: 503,
    json: async () => ({ components: { scene_model: {
      ready: false, reason: "model_hash_mismatch", missing: [], mismatched: ["places365.onnx"],
    } } }),
  }), "https://example.test/places365/");
  assert.equal(mismatched.ready, false);
  assert.equal(mismatched.reason, "model_hash_mismatch");
  assert.deepEqual(mismatched.mismatched, ["places365.onnx"]);
  assert.match(placesModelFailureMessage(mismatched), /哈希校验失败/);

  const missing = await placesModelStatus(async () => ({
    ok: true,
    json: async () => ({ components: { scene_model: {
      ready: false, reason: "missing_local_models",
      missing: ["places365.onnx"], mismatched: [],
    } } }),
  }), "https://example.test/places365/");
  assert.equal(missing.ready, false);
  assert.deepEqual(missing.missing, ["places365.onnx"]);

  const offline = await placesModelStatus(async () => { throw new Error("offline"); });
  assert.equal(offline.ready, false);
  assert.equal(offline.reason, "readiness_unavailable");
  assert.match(placesModelFailureMessage(offline), /\/ready/);
});
