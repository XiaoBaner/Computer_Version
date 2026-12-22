import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AVATAR_VERSION, QUALITY_KEYS, EYELID_STATES, MOUTH_SHAPES,
  buildAvatarContract, buildRigManifest, validateAvatarContract, validateRigManifest,
  qualityFromFace, qualitySummary,
} from "../../web/avatar-preview/v4/avatar-contract.mjs";
import {
  stripTone, visemeForSyllable, mouthForViseme, buildVisemeTimeline, visemeAt,
} from "../../web/avatar-preview/v4/viseme.mjs";

function facePoints({ width = 1086, height = 1448, shift = 0, closeEyes = false, openMouth = false } = {}) {
  const points = Array.from({ length: 468 }, (_, i) => [100 + (i % 20) * 10, 100 + Math.floor(i / 20) * 10, 0]);
  const set = (i, x, y) => { points[i] = [x, y, 0]; };
  // 234/454 face width 400px; 10/152 height 460; 33/263 eyes level; 1 centred
  set(234, 343, 500); set(454, 743, 500);
  set(10, 543, 300); set(152, 543, 760);
  set(1, 543, 520); set(33, 450, 430); set(263, 636, 430);
  set(159, 450, 424); set(145, 450, 436);
  set(386, 636, 424); set(374, 636, 436);
  set(61, 500, 600); set(291, 586, 600);
  set(13, 543, openMouth ? 590 : 610); set(14, 543, openMouth ? 650 : 610);
  for (const p of points) { p[0] += shift; }
  return { points, width, height };
}

test("avatar contract requires versioned fields and clamps quality", () => {
  const record = buildAvatarContract({
    avatarId: "local-photo-1", source: "photo", sourceImage: "data:a", previewImage: "data:b",
    transparentAsset: "data:c", landmarks: { points: [] }, rigManifest: buildRigManifest({ source: "photo", rig: { type: "pr65-webgl2" } }),
    quality: { faceConfidence: 1.2, poseScore: 0.8, occlusionScore: -0.1, resolutionScore: 0.6 },
  });
  assert.equal(record.version, AVATAR_VERSION);
  assert.equal(record.quality.faceConfidence, 1);
  assert.equal(record.quality.occlusionScore, 0);
  assert.equal(validateAvatarContract(record).ok, true);
  assert.equal(validateAvatarContract({ ...record, version: 2 }).ok, false);
  assert.equal(validateAvatarContract({ ...record, source: "unknown" }).ok, false);
  assert.equal(validateAvatarContract({ ...record, quality: { ...record.quality, poseScore: 2 } }).ok, false);
  assert.throws(() => buildAvatarContract({ avatarId: "x", source: "nope" }));
  assert.match(qualitySummary(record.quality), /人脸 100%/);
  for (const key of QUALITY_KEYS) assert.equal(typeof record.quality[key], "number", key);
  assert.equal(validateRigManifest(record.rigManifest).ok, true);
  assert.equal(validateAvatarContract({ ...record, rigManifest: { ...record.rigManifest, version: 2, eyelids: ["open"], mouths: ["closed"] } }).ok, false);
});

test("quality gates flag multi-face, small faces, tilt, closed eyes and open mouth", () => {
  const good = qualityFromFace({ ...facePoints(), faceCount: 1 });
  assert.deepEqual(good.issues, []);
  assert.ok(good.quality.faceConfidence > 0.8);
  assert.ok(good.quality.poseScore > 0.9);
  assert.ok(good.quality.occlusionScore > 0.9);
  assert.ok(good.quality.resolutionScore >= 1);
  assert.ok(good.quality.eyesScore > 0.9);
  assert.ok(good.quality.mouthScore > 0.9);
  assert.ok("matteScore" in good.quality);
  const multi = qualityFromFace({ ...facePoints(), faceCount: 2 });
  assert.equal(multi.quality.faceConfidence, 0);
  assert.ok(multi.issues.some((x) => x.includes("多张人脸")));
  const small = qualityFromFace({ ...facePoints({ width: 300, height: 400 }), faceCount: 1 });
  const smallPoints = facePoints();
  for (const p of smallPoints.points) p[0] = (p[0] - 543) * 0.2 + 543;
  for (const p of smallPoints.points) p[1] = (p[1] - 520) * 0.2 + 520;
  const tiny = qualityFromFace({ ...smallPoints, faceCount: 1 });
  assert.ok(tiny.issues.some((x) => x.includes("脸部像素不足")));
  assert.ok(tiny.quality.resolutionScore < 1);
  const tilted = facePoints();
  tilted.points[263][1] += 70;
  const shift = qualityFromFace({ ...tilted, faceCount: 1 });
  assert.ok(shift.quality.poseScore < good.quality.poseScore);
  assert.ok(shift.issues.some((x) => x.includes("平视")));
  const mouth = qualityFromFace({ ...facePoints({ openMouth: true }), faceCount: 1 });
  assert.ok(mouth.issues.some((x) => x.includes("嘴唇")));
  const points = facePoints();
  points.points[145][1] = points.points[145][1] - 2; // nearly closed eyes
  points.points[159][1] = points.points[159][1] + 2;
  points.points[374][1] = points.points[374][1] - 2;
  points.points[386][1] = points.points[386][1] + 2;
  const eyes = qualityFromFace({ ...points, faceCount: 1 });
  assert.ok(eyes.issues.some((x) => x.includes("双眼")));
});

test("invalid point input returns zero quality with an explicit issue", () => {
  const bad = qualityFromFace({ points: [], width: 0, height: 0 });
  assert.deepEqual(bad.quality, {
    faceConfidence: 0, eyesScore: 0, mouthScore: 0, matteScore: 0,
    poseScore: 0, occlusionScore: 0, resolutionScore: 0,
  });
  assert.ok(bad.issues.length > 0);
});

test("RigManifest is auto-built for all sources with 3 eyelids and 5 mouth shapes", () => {
  assert.deepEqual([...EYELID_STATES], ["open", "half", "closed"]);
  assert.deepEqual([...MOUTH_SHAPES], ["closed", "slightly_open", "wide", "round", "pressed"]);
  for (const source of ["photo", "sculpt", "preset"]) {
    const manifest = buildRigManifest({
      source,
      canvas: { width: 1086, height: 1448 },
      anchors: { leftEye: { x: 1, y: 2 }, rightEye: { x: 3, y: 2 }, mouth: { x: 2, y: 4 }, chin: { x: 2, y: 6 } },
      landmarks: { points: facePoints().points, width: 1086, height: 1448 },
      rig: { type: source === "photo" ? "manual-4pt" : source === "sculpt" ? "humanforge" : "canvas-preset" },
    });
    assert.equal(manifest.version, 2);
    assert.equal(manifest.source, source);
    assert.equal(manifest.landmarks.count, 468);
    assert.match(manifest.landmarks.digest, /^fnv1a-/);
    assert.deepEqual([...manifest.eyelids], ["open", "half", "closed"]);
    assert.deepEqual([...manifest.mouths], ["closed", "slightly_open", "wide", "round", "pressed"]);
    assert.deepEqual(validateRigManifest(manifest), { ok: true, errors: [] });
  }
  const withMatte = qualityFromFace({ ...facePoints(), faceCount: 1, matteScore: 0.82 });
  assert.equal(withMatte.quality.matteScore, 0.82);
});

test("syllable to viseme mapping covers main Mandarin finals and tones", () => {
  assert.equal(stripTone("nǐ"), "ni");
  assert.equal(stripTone("lǜ"), "lv");
  assert.equal(stripTone("hao3"), "hao");
  assert.equal(visemeForSyllable("ma"), "A");
  assert.equal(visemeForSyllable("hao3"), "A");
  assert.equal(visemeForSyllable("wo"), "O");
  assert.equal(visemeForSyllable("ge"), "E");
  assert.equal(visemeForSyllable("ni3"), "I");
  assert.equal(visemeForSyllable("shi4"), "I");
  assert.equal(visemeForSyllable("du"), "U");
  assert.equal(visemeForSyllable("lü4"), "NV");
  assert.equal(visemeForSyllable("n"), "M");
  assert.equal(visemeForSyllable("fu"), "U");
  assert.equal(mouthForViseme("A").mouth, "wide");
  assert.equal(mouthForViseme("CLOSED").mouth, "closed");
  assert.ok(mouthForViseme("A", 0.5).mouthLevel > mouthForViseme("I", 0.5).mouthLevel);
});

test("viseme timeline selects active syllable and closes outside ranges", () => {
  const timeline = buildVisemeTimeline([
    { text: "你", pinyin: "ni3", startMs: 0, endMs: 200 },
    { text: "好", pinyin: "hao3", startMs: 200, endMs: 450 },
    { text: "bad", pinyin: "ma", startMs: 500, endMs: 400 },
  ]);
  assert.equal(timeline.length, 2);
  assert.equal(visemeAt(timeline, 100).viseme, "I");
  assert.equal(visemeAt(timeline, 300).mouth, "wide");
  assert.equal(visemeAt(timeline, 600).viseme, "CLOSED");
  assert.equal(visemeAt([], 0).mouth, "closed");
});
