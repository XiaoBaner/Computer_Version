// B037 P0 unit/flow tests: A016, A018 (core status), A020, A021, A022, A023.
// Development verification reduced runs (authorized 2026-12-24): UNIT each
// boundary executed once; original runs column untouched. A016 also has a
// real Chrome decode/pickFile leg in tests/browser/b037_browser.mjs, and A018
// full click/retry/timeout flow runs there against a real dialog.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectFace, inspectionSteps, matte } from "../../web/avatar-preview/photo-fit.mjs";
import { buildRigManifest, qualityFromFace } from "../../web/avatar-preview/v4/avatar-contract.mjs";
import {
  validatePhotoFile, inspectPhotoBytes, photoDimensionsGate, photoRigSaveGate,
  MAX_PHOTO_BYTES, PHOTO_TYPES,
} from "../../web/avatar-preview/v4/photo-upload.mjs";
import { photoModelStatus, photoModelFailureMessage, PHOTO_MODEL_FILES, PHOTO_PREFLIGHT_TIMEOUT_MS } from "../../web/avatar-preview/v4/photo-models.mjs";
import {
  VALID_JPEG, VALID_PNG, VALID_WEBP, ANIMATED_WEBP, ANIMATED_PNG, makePaddedPng, makeCorruptBodyPng,
} from "./b037-fixtures.mjs";

// ---------------------------------------------------------------- face helpers
function pixelFace({
  width = 1024, height = 1024,
  w = 1000, h = 1000, cx = 512,
  yawDiff = 0, tiltDy = 0,
  eyeLeft = null, eyeRight = null,
  mouthWidth = null, lipGap = null, cornersCoincide = false,
} = {}) {
  const p = Array.from({ length: 468 }, (_, i) => [100 + (i % 20) * 10, 100 + Math.floor(i / 20) * 10, 0]);
  const set = (i, x, y) => { p[i] = [x, y, 0]; };
  const top = (height - h) / 2;
  const eyeY = top + 0.25 * h;
  const cheekY = top + 0.65 * h;
  const mouthY = top + 0.78 * h;
  set(234, cx - w / 2, cheekY); set(454, cx + w / 2, cheekY);
  set(10, cx, top); set(152, cx, top + h);
  set(1, cx + yawDiff / 2, cheekY);
  const eyeLx = cx - 0.35 * w, eyeRx = cx + 0.35 * w;
  set(33, eyeLx, eyeY); set(263, eyeRx, eyeY + tiltDy);
  const el = eyeLeft ?? 0.1 * w, er = eyeRight ?? 0.1 * w;
  set(159, eyeLx, eyeY - el / 2); set(145, eyeLx, eyeY + el / 2);
  set(386, eyeRx, eyeY + tiltDy - er / 2); set(374, eyeRx, eyeY + tiltDy + er / 2);
  const mw = mouthWidth ?? 0.5 * w;
  if (cornersCoincide) { set(61, cx, mouthY); set(291, cx, mouthY); }
  else { set(61, cx - mw / 2, mouthY); set(291, cx + mw / 2, mouthY); }
  const gap = lipGap ?? 0.02 * w;
  set(13, cx, mouthY - gap / 2); set(14, cx, mouthY + gap / 2);
  return p;
}

function landmarksOf(points, width = 1024, height = 1024) {
  return points.map(([x, y, z]) => ({ x: x / width, y: y / height, z: (z || 0) / width }));
}

function faceInput(options = {}) {
  const { width, height, ...rest } = options;
  const W = width || 1024, H = height || 1024;
  const pts = pixelFace({ width: W, height: H, ...rest });
  return { face: landmarksOf(pts, W, H), width: W, height: H, points: pts };
}

// ------------------------------------------------------------------ A016 UNIT
test("A016 file gate: real encoding, size tiers, disguised and animated files", () => {
  assert.deepEqual([...PHOTO_TYPES], ["image/jpeg", "image/png", "image/webp"]);
  assert.equal(MAX_PHOTO_BYTES, 8 * 1024 * 1024);
  const meta = [
    ["missing", validatePhotoFile(null), false, "missing_file"],
    ["unsupported", validatePhotoFile({ type: "image/gif", size: 16 }), false, "unsupported_type"],
    ["empty", validatePhotoFile({ type: "image/jpeg", size: 0 }), false, "empty_file"],
    ["min-1B", validatePhotoFile({ type: "image/jpeg", size: 1 }), true, null],
    ["8MiB", validatePhotoFile({ type: "image/png", size: 8 * 1024 * 1024 }), true, null],
    ["8MiB+1", validatePhotoFile({ type: "image/png", size: 8 * 1024 * 1024 + 1 }), false, "size_over_limit"],
    ["webp", validatePhotoFile({ type: "image/webp", size: 128 }), true, null],
  ];
  for (const [label, res, ok, code] of meta) {
    assert.equal(res.ok, ok, label);
    assert.equal(res.code, code, label);
  }

  const valid = [
    ["jpeg", VALID_JPEG, "image/jpeg"],
    ["png", VALID_PNG, "image/png"],
    ["webp", VALID_WEBP, "image/webp"],
  ];
  const bytesEvidence = [];
  for (const [label, bytes, type] of valid) {
    const info = inspectPhotoBytes(bytes, type);
    assert.equal(info.ok, true, label + " valid encoding must pass");
    assert.equal(info.type, type, label);
    assert.equal(info.width, 160, label);
    assert.equal(info.height, 160, label);
    assert.equal(info.animated, false, label);
    bytesEvidence.push({ label, bytes: bytes.length, type: info.type, width: info.width, height: info.height });
  }

  const padded = makePaddedPng(VALID_PNG, 8 * 1024 * 1024);
  assert.equal(padded.length, 8 * 1024 * 1024);
  const maxFile = inspectPhotoBytes(padded, "image/png");
  assert.equal(maxFile.ok, true, "exactly 8 MiB valid sample passes the gate");
  assert.equal(maxFile.width, 160);
  const over = inspectPhotoBytes(new Uint8Array([...padded, 0]), "image/png");
  assert.equal(over.ok, false);
  assert.equal(over.code, "size_over_limit");
  const empty = inspectPhotoBytes(new Uint8Array(0), "image/jpeg");
  assert.equal(empty.ok, false);
  assert.equal(empty.code, "empty_file");

  const invalidEncodings = [
    ["jpeg-truncated", VALID_JPEG.slice(0, 40), "image/jpeg", "invalid_encoding"],
    ["png-truncated", VALID_PNG.slice(0, 30), "image/png", "invalid_encoding"],
    ["webp-truncated", VALID_WEBP.slice(0, 20), "image/webp", "invalid_encoding"],
  ];
  for (const [label, bytes, type, code] of invalidEncodings) {
    const res = inspectPhotoBytes(bytes, type);
    assert.equal(res.ok, false, label);
    assert.equal(res.code, code, label);
  }

  const text = new TextEncoder().encode("this is not an image, only disguised as .jpg");
  const gif = new TextEncoder().encode("GIF89a" + "\0".repeat(20));
  const disguised = [
    ["text-as-jpg", text, "image/jpeg", "invalid_encoding"],
    ["gif-as-png", gif, "image/png", "invalid_encoding"],
    ["png-as-jpg", VALID_PNG, "image/jpeg", "type_mismatch"],
    ["webp-as-png", VALID_WEBP, "image/png", "type_mismatch"],
    ["jpeg-as-png", VALID_JPEG, "image/png", "type_mismatch"],
    ["declared-gif", VALID_PNG, "image/gif", "unsupported_type"],
  ];
  for (const [label, bytes, type, code] of disguised) {
    const res = inspectPhotoBytes(bytes, type);
    assert.equal(res.ok, false, label);
    assert.equal(res.code, code, label);
  }

  const animWebp = inspectPhotoBytes(ANIMATED_WEBP, "image/webp");
  assert.equal(animWebp.ok, false);
  assert.equal(animWebp.code, "animated_not_allowed");
  const animPng = inspectPhotoBytes(ANIMATED_PNG, "image/png");
  assert.equal(animPng.ok, false);
  assert.equal(animPng.code, "animated_not_allowed");

  // Corrupt body passes the header precheck but must be caught by real decode (browser leg).
  const corrupt = inspectPhotoBytes(makeCorruptBodyPng(VALID_PNG), "image/png");
  assert.equal(corrupt.ok, true, "header precheck sees valid IHDR/IDAT/IEND; decode leg must reject");

  const dims = [
    [127, 500, "dimensions_too_small", false],
    [500, 127, "dimensions_too_small", false],
    [128, 128, null, true],
    [6000, 4000, null, true],
    [6000, 4001, "pixels_too_large", false],
    [0, 100, "dimensions_invalid", false],
    [NaN, 100, "dimensions_invalid", false],
  ];
  for (const [w, h, code, ok] of dims) {
    const res = photoDimensionsGate(w, h);
    assert.equal(res.ok, ok, `dims ${w}x${h}`);
    assert.equal(res.code, code, `dims ${w}x${h}`);
  }
  console.log("[B037-A016-UNIT]", JSON.stringify({
    valid: bytesEvidence, max: { bytes: padded.length, code: maxFile.code, ok: maxFile.ok },
    over: { bytes: padded.length + 1, code: over.code }, empty: empty.code,
    invalidEncodings: invalidEncodings.map(([label, , , code]) => ({ label, code })),
    disguised: disguised.map(([label, , , code]) => ({ label, code })),
    animated: { webp: animWebp.code, png: animPng.code },
  }));
});

// ---------------------------------------------- A018 FLOW (preflight core)
test("A018 preflight status distinguishes missing, mismatch, corrupt and contradiction", async () => {
  assert.equal(PHOTO_PREFLIGHT_TIMEOUT_MS, 3000);
  assert.equal(PHOTO_MODEL_FILES.length, 7);
  const body = (obj, status = 200) => async () => ({ ok: status < 400, status, json: async () => obj });
  const missing = await photoModelStatus(body({ components: { photo_avatar: { ready: false, reason: "missing_local_models", missing: ["face_landmarker.task"], mismatched: [] } } }, 503), "https://example.test/models/");
  assert.equal(missing.ready, false);
  assert.equal(missing.reason, "missing_local_models");
  assert.match(photoModelFailureMessage(missing), /缺失/);
  const mismatch = await photoModelStatus(body({ components: { photo_avatar: { ready: false, reason: "model_hash_mismatch", missing: [], mismatched: ["wasm/vision_wasm_internal.wasm"] } } }, 503), "https://example.test/models/");
  assert.equal(mismatch.ready, false);
  assert.equal(mismatch.reason, "model_hash_mismatch");
  assert.match(photoModelFailureMessage(mismatch), /哈希校验失败/);
  const corruptJson = await photoModelStatus(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }), "https://example.test/models/");
  assert.equal(corruptJson.ready, false);
  assert.equal(corruptJson.reason, "readiness_corrupt");
  assert.match(photoModelFailureMessage(corruptJson), /响应损坏|损坏|矛盾/);
  const contradictory = await photoModelStatus(body({ components: { photo_avatar: { ready: true, reason: null, missing: ["selfie_segmenter.tflite"], mismatched: [] } } }), "https://example.test/models/");
  assert.equal(contradictory.ready, false);
  assert.equal(contradictory.reason, "missing_local_models");
  const ready = await photoModelStatus(body({ components: { photo_avatar: { ready: true, reason: null, missing: [], mismatched: [] } } }), "https://example.test/models/");
  assert.equal(ready.ready, true);
  assert.equal(ready.reason, null);
  console.log("[B037-A018-UNIT]", JSON.stringify({
    missing: missing.reason, mismatch: mismatch.reason, corrupt: corruptJson.reason,
    contradictory: contradictory.reason, ready: ready.ready, checked: ready.checked,
  }));
});

// ------------------------------------------------------------------ A020 UNIT
test("A020 inspectFace rejects zero/two/broken faces and marks unexecuted eye/mouth checks untested", () => {
  const good = faceInput();
  const goodRes = inspectFace([good.face], good.width, good.height);
  assert.equal(goodRes.ok, true);
  assert.deepEqual(goodRes.checks, { person: true, single: true, resolution: true, pose: true, eyes: true, mouth: true });
  const goodSteps = inspectionSteps(goodRes, 1);
  assert.equal(goodSteps.person.status, "pass");
  assert.equal(goodSteps.single.status, "pass");
  assert.equal(goodSteps.eyes.status, "pass");
  assert.equal(goodSteps.mouth.status, "pass");
  assert.equal(goodSteps.matteEdge.status, "untested");

  const zero = inspectFace([], 1024, 1024);
  assert.equal(zero.ok, false);
  assert.equal(zero.points, null);
  assert.equal(zero.checks.person, false);
  assert.equal(zero.checks.single, false);
  assert.equal(zero.checks.eyes, null, "zero face: eyes must be untested, not failed");
  assert.equal(zero.checks.mouth, null, "zero face: mouth must be untested, not failed");
  assert.equal(zero.checks.pose, null);
  assert.equal(zero.checks.resolution, null);
  assert.equal(zero.issues[0].code, "face_not_found");
  const zeroSteps = inspectionSteps(zero, 0);
  assert.equal(zeroSteps.person.status, "fail");
  assert.equal(zeroSteps.person.detail, "未检测到人物");
  assert.equal(zeroSteps.single.status, "fail");
  assert.equal(zeroSteps.single.detail, "检测到 0 张人脸");
  assert.equal(zeroSteps.eyes.status, "untested");
  assert.equal(zeroSteps.eyes.detail, "未检测");
  assert.equal(zeroSteps.mouth.status, "untested");
  assert.equal(zeroSteps.mouth.detail, "未检测");
  assert.ok(!Object.values(zeroSteps).some((s) => s.detail === "眼睛闭合或遮挡" || s.detail === "嘴部张开过大"));

  const other = faceInput({ w: 900, h: 900 });
  const multi = inspectFace([good.face, other.face], 1024, 1024);
  assert.equal(multi.ok, false);
  assert.equal(multi.points, null, "must not auto-pick one of two faces");
  assert.equal(multi.checks.person, true);
  assert.equal(multi.checks.single, false);
  assert.equal(multi.checks.eyes, null, "two faces: eyes must be untested, not failed");
  assert.equal(multi.checks.mouth, null, "two faces: mouth must be untested, not failed");
  assert.equal(multi.checks.pose, null);
  assert.equal(multi.checks.resolution, null);
  assert.equal(multi.issues.length, 1);
  assert.equal(multi.issues[0].key, "single");
  assert.equal(multi.issues[0].code, "multiple_faces");
  const multiSteps = inspectionSteps(multi, 2);
  assert.equal(multiSteps.single.status, "fail");
  assert.equal(multiSteps.single.detail, "检测到 2 张人脸");
  assert.equal(multiSteps.person.status, "untested", "untested quality checks must not be reported as pass/fail");
  assert.equal(multiSteps.eyes.status, "untested");
  assert.equal(multiSteps.mouth.status, "untested");

  const missingLandmarks = faceInput();
  const shortFace = missingLandmarks.face.slice(0, 467);
  const missing = inspectFace([shortFace], 1024, 1024);
  assert.equal(missing.ok, false);
  assert.equal(missing.points, null);
  assert.equal(missing.checks.person, false);
  assert.equal(missing.checks.single, true);
  assert.equal(missing.checks.eyes, null);
  assert.equal(missing.checks.mouth, null);
  assert.equal(missing.checks.pose, null);
  assert.equal(missing.issues[0].code, "landmarks_incomplete");
  const missingSteps = inspectionSteps(missing, 1);
  assert.equal(missingSteps.person.status, "fail");
  assert.equal(missingSteps.single.status, "pass");
  assert.equal(missingSteps.eyes.status, "untested");
  assert.equal(missingSteps.mouth.status, "untested");

  const nonFiniteFace = faceInput().face.map((p) => ({ ...p }));
  nonFiniteFace[33] = { ...nonFiniteFace[33], x: Number.NaN };
  const nonFinite = inspectFace([nonFiniteFace], 1024, 1024);
  assert.equal(nonFinite.ok, false);
  assert.equal(nonFinite.points, null);
  assert.equal(nonFinite.checks.person, false);
  assert.equal(nonFinite.checks.single, true);
  assert.equal(nonFinite.checks.eyes, null);
  assert.equal(nonFinite.checks.mouth, null);
  assert.equal(nonFinite.issues[0].code, "landmarks_non_finite");
  assert.equal(inspectionSteps(nonFinite, 1).eyes.status, "untested");

  const brokenEntry = faceInput().face.slice();
  brokenEntry[10] = null;
  const broken = inspectFace([brokenEntry], 1024, 1024);
  assert.equal(broken.ok, false);
  assert.equal(broken.points, null);
  assert.equal(broken.checks.person, false);
  assert.equal(broken.issues[0].code, "landmarks_invalid");

  const closedEyes = faceInput({ eyeLeft: 0, eyeRight: 0 });
  const closedRes = inspectFace([closedEyes.face], 1024, 1024);
  assert.equal(closedRes.ok, false);
  assert.equal(closedRes.checks.eyes, false);
  assert.equal(closedRes.checks.mouth, true);
  const closedSteps = inspectionSteps(closedRes, 1);
  assert.equal(closedSteps.eyes.status, "fail");
  assert.equal(closedSteps.mouth.status, "pass", "executed mouth check reports pass, not untested");

  console.log("[B037-A020]", JSON.stringify({
    valid: { ok: goodRes.ok, steps: Object.fromEntries(["person", "single", "eyes", "mouth"].map((k) => [k, goodSteps[k].status])) },
    zero: { failed: ["person", "single"].filter((k) => zeroSteps[k].status === "fail"), untested: ["eyes", "mouth"].filter((k) => zeroSteps[k].status === "untested"), code: zero.issues[0].code },
    two: { failed: multiSteps.single, untested: ["eyes", "mouth"].filter((k) => multiSteps[k].status === "untested"), code: multi.issues[0].code, points: multi.points },
    missing: { failed: missingSteps.person, untested: ["eyes", "mouth"].filter((k) => missingSteps[k].status === "untested"), code: missing.issues[0].code },
    nonFinite: { code: nonFinite.issues[0].code, eyes: inspectionSteps(nonFinite, 1).eyes.status },
    closedEyes: { eyes: closedSteps.eyes.status, mouth: closedSteps.mouth.status },
  }));
});

// ------------------------------------------------------------------ A021 UNIT
test("A021 geometry thresholds: both sides and exact equality, targeted codes, no score offset", () => {
  const matrix = [
    // threshold, below, at, above, belowOk?, atOk?, aboveOk?
    { name: "w>=96", opts: (v) => ({ w: v, h: 140 }), values: [95.5, 96, 96.5], expect: [false, true, true], code: "face_width_small", thresholdKey: "w>=96", direction: "below", message: /宽度不足/, failIndex: 0 },
    { name: "h>=112", opts: (v) => ({ w: 120, h: v }), values: [111.5, 112, 112.5], expect: [false, true, true], code: "face_height_small", thresholdKey: "h>=112", direction: "below", message: /高度不足/, failIndex: 0 },
    { name: "h/w>=0.89", opts: (v) => ({ w: 500, h: v }), values: [444.75, 445, 445.25], expect: [false, true, true], code: "face_aspect_low", thresholdKey: "h/w>=0.89", direction: "below", message: /横向偏宽/, failIndex: 0 },
    { name: "h/w<=1.7", opts: (v) => ({ w: 500, h: v }), values: [849.5, 850, 850.5], expect: [true, true, false], code: "face_aspect_high", thresholdKey: "h/w<=1.7", direction: "above", message: /纵向偏长/, failIndex: 2 },
    { name: "yaw<=0.18", opts: (v) => ({ w: 500, h: 750, yawDiff: v }), values: [89.5, 90, 90.5], expect: [true, true, false], code: "yaw_asymmetry", thresholdKey: "yaw<=0.18", direction: "above", message: /朝向偏侧/, failIndex: 2 },
    { name: "tilt<=0.16", opts: (v) => ({ w: 500, h: 750, tiltDy: v }), values: [79.5, 80, 80.5], expect: [true, true, false], code: "eye_line_tilt", thresholdKey: "tilt<=0.16", direction: "above", message: /平视/, failIndex: 2 },
  ];
  const evidence = [];
  const messages = new Set();
  for (const row of matrix) {
    for (let i = 0; i < row.values.length; i += 1) {
      const value = row.values[i];
      const side = i === 0 ? "below" : i === 1 ? "equal" : "above";
      const face = faceInput(row.opts(value));
      const res = inspectFace([face.face], face.width, face.height);
      assert.equal(res.ok, row.expect[i], `${row.name} ${side} (${value}) ok`);
      if (!row.expect[i]) {
        assert.equal(res.issues.length, 1, `${row.name} ${side}: no total-score offset`);
        const issue = res.issues[0];
        assert.equal(issue.code, row.code, row.name);
        assert.equal(issue.thresholdKey, row.thresholdKey, row.name);
        assert.equal(issue.direction, row.direction, row.name);
        assert.match(issue.message, row.message, row.name);
        assert.equal(res.checks[issue.key], false, row.name);
        assert.equal(res.checks.single, true, row.name);
        for (const key of ["resolution", "pose", "eyes", "mouth"]) {
          if (key !== issue.key) assert.equal(res.checks[key], true, `${row.name} ${key} stays true`);
        }
        messages.add(issue.message);
        evidence.push({ threshold: row.thresholdKey, side, measured: issue.measured, limit: issue.limit, code: issue.code, direction: issue.direction });
      } else {
        assert.deepEqual(res.issues, [], `${row.name} ${side} must pass cleanly`);
        evidence.push({ threshold: row.thresholdKey, side, measured: value, verdict: "pass" });
      }
    }
  }
  assert.equal(messages.size, 6, "each failed threshold has a distinct targeted retake hint");
  // Exact values really equal the chapter thresholds under IEEE-754 for this fixture.
  assert.equal(96 / 1, 96);
  assert.equal(445 / 500, 0.89);
  assert.equal(850 / 500, 1.7);
  console.log("[B037-A021]", JSON.stringify({ boundaries: evidence.length, evidence }));
});

// ------------------------------------------------------------------ A022 UNIT
test("A022 eye openness and lip separation: no eye averaging, no divide-by-zero pass", () => {
  const base = { w: 1000, h: 1000, mouthWidth: 500 };
  const run = (label, opts) => {
    const face = faceInput({ ...base, ...opts });
    return { label, res: inspectFace([face.face], face.width, face.height) };
  };
  const evidence = [];

  // Single eye below threshold while the other eye is wide open (average would pass).
  for (const [label, opts, code] of [
    ["left-below", { eyeLeft: 22.5, eyeRight: 60 }, "eye_left_closed"],
    ["right-below", { eyeLeft: 60, eyeRight: 22.5 }, "eye_right_closed"],
  ]) {
    const { res } = run(label, opts);
    assert.equal(res.ok, false, label);
    assert.equal(res.checks.eyes, false, label);
    assert.equal(res.checks.mouth, true, label);
    assert.equal(res.issues.length, 1, label);
    const issue = res.issues[0];
    assert.equal(issue.key, "eyes", label);
    assert.equal(issue.code, code, label);
    assert.equal(issue.thresholdKey, "eyeOpen>=0.023w", label);
    assert.equal(issue.direction, "below", label);
    assert.ok(Math.abs(issue.measured - 0.0225) < 1e-12, label + " measured");
    evidence.push({ variant: label, verdict: "reject", code: issue.code, threshold: issue.thresholdKey, direction: issue.direction, measured: issue.measured, otherEye: 60, wouldPassMean: (22.5 + 60) / 2 >= 23 });
  }

  // Both eyes exactly at threshold pass.
  const bothAt = run("both-equal", { eyeLeft: 23, eyeRight: 23 });
  assert.equal(bothAt.res.ok, true);
  assert.equal(bothAt.res.checks.eyes, true);
  assert.equal(bothAt.res.checks.mouth, true);
  evidence.push({ variant: "both-exactly-0.023w", verdict: "pass", eyes: bothAt.res.checks.eyes });

  // Lip gap exactly 20% of mouth width passes; above threshold is rejected.
  assert.equal(500 * 0.2, 100);
  const lipAt = run("lip-equal", { eyeLeft: 23, eyeRight: 23, lipGap: 100 });
  assert.equal(lipAt.res.ok, true);
  assert.equal(lipAt.res.checks.mouth, true);
  evidence.push({ variant: "lips-exactly-20%", verdict: "pass", mouth: lipAt.res.checks.mouth });
  const lipOver = run("lip-over", { eyeLeft: 23, eyeRight: 23, lipGap: 100.5 });
  assert.equal(lipOver.res.ok, false);
  assert.equal(lipOver.res.checks.mouth, false);
  assert.equal(lipOver.res.checks.eyes, true);
  assert.equal(lipOver.res.issues.length, 1);
  const overIssue = lipOver.res.issues[0];
  assert.equal(overIssue.key, "mouth");
  assert.equal(overIssue.code, "mouth_too_open");
  assert.equal(overIssue.thresholdKey, "lipGap<=0.2*mouthWidth");
  assert.equal(overIssue.direction, "above");
  assert.ok(Math.abs(overIssue.measured - 0.201) < 1e-12);
  evidence.push({ variant: "lips-201%", verdict: "reject", code: overIssue.code, threshold: overIssue.thresholdKey, direction: overIssue.direction, measured: overIssue.measured });

  // Coincident mouth corners (the old code passed when lip gap was also zero).
  for (const [label, gap] of [["corners-coincident-zero-gap", 0], ["corners-coincident-small-gap", 10]]) {
    const { res } = run(label, { eyeLeft: 23, eyeRight: 23, cornersCoincide: true, lipGap: gap });
    assert.equal(res.ok, false, label);
    assert.equal(res.checks.mouth, false, label);
    assert.equal(res.checks.eyes, true, label);
    assert.equal(res.issues.length, 1, label);
    const issue = res.issues[0];
    assert.equal(issue.key, "mouth", label);
    assert.equal(issue.code, "mouth_corners_coincident", label);
    assert.equal(issue.thresholdKey, "mouthWidth>0", label);
    assert.equal(issue.direction, "not_above", label);
    assert.equal(issue.measured, 0, label);
    assert.ok(Number.isFinite(issue.measured), label + " no NaN from division by zero");
    evidence.push({ variant: label, verdict: "reject", code: issue.code, threshold: issue.thresholdKey, direction: issue.direction, measured: issue.measured, gap });
  }

  // The legacy seven-score helper must not hide a single closed eye or a zero mouth width.
  const oneEyePts = faceInput({ ...base, eyeLeft: 22.5, eyeRight: 60 }).points;
  const oneEyeQuality = qualityFromFace({ points: oneEyePts, width: 1024, height: 1024, faceCount: 1 });
  assert.ok(oneEyeQuality.issues.some((msg) => msg.includes("双眼")), "quality helper keeps min-eye gate, not mean");
  assert.ok(oneEyeQuality.quality.eyesScore < 1);
  const cornerPts = faceInput({ ...base, cornersCoincide: true, lipGap: 0 }).points;
  const cornerQuality = qualityFromFace({ points: cornerPts, width: 1024, height: 1024, faceCount: 1 });
  assert.ok(cornerQuality.issues.some((msg) => msg.includes("嘴角")), "quality helper flags coincident mouth corners");
  assert.equal(cornerQuality.quality.mouthScore, 0);
  assert.ok(Number.isFinite(cornerQuality.quality.occlusionScore));
  console.log("[B037-A022]", JSON.stringify({ evidence, qualityIssues: { oneEye: oneEyeQuality.issues, corners: cornerQuality.issues } }));
});

// ------------------------------------------------------------------ A023 UNIT
function makeMatteCanvas(W = 20, H = 20) {
  const original = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    original[i * 4] = 120; original[i * 4 + 1] = 110; original[i * 4 + 2] = 90; original[i * 4 + 3] = 255;
  }
  let data = original.slice();
  const state = { writes: 0 };
  const canvas = {
    width: W, height: H, state,
    get original() { return original; },
    get current() { return data; },
    getContext() {
      return {
        getImageData() { return { data: data.slice(), width: W, height: H }; },
        putImageData(frame) { state.writes += 1; data = frame.data.slice(); },
      };
    },
  };
  return canvas;
}

function maskOf(W, H, fn, { outWidth = W, outHeight = H, length = null, mutate = null } = {}) {
  const arr = new Float32Array(W * H);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) arr[y * W + x] = fn(x, y);
  if (mutate) mutate(arr);
  let out = arr;
  if (length !== null) {
    if (length <= arr.length) out = arr.subarray(0, length);
    else { const big = new Float32Array(length); big.set(arr); out = big; }
  }
  return { width: outWidth, height: outHeight, getAsFloat32Array() { return out; } };
}

test("A023 matte validates mask inputs and fails closed without writing assets", () => {
  // Fixed valid face and size alongside the fixed mask canvas.
  const fixedFace = faceInput();
  assert.equal(inspectFace([fixedFace.face], fixedFace.width, fixedFace.height).ok, true);

  const center10 = (x, y) => (x >= 5 && x < 15 && y >= 5 && y < 15 ? 1 : 0);
  const center8 = (x, y) => (x >= 6 && x < 14 && y >= 6 && y < 14 ? 1 : 0);
  const cases = [
    { name: "size-non-integer", build: () => maskOf(20, 20, center10, { outWidth: 20.5 }), code: "mask_size_invalid" },
    { name: "size-zero", build: () => ({ width: 0, height: 20, getAsFloat32Array() { return new Float32Array(0); } }), code: "mask_size_invalid" },
    { name: "length-short", build: () => maskOf(20, 20, center10, { length: 399 }), code: "mask_length_mismatch" },
    { name: "length-long", build: () => maskOf(20, 20, center10, { length: 401 }), code: "mask_length_mismatch" },
    { name: "non-finite-nan", build: () => maskOf(20, 20, center10, { mutate: (a) => { a[100] = Number.NaN; } }), code: "mask_non_finite" },
    { name: "non-finite-inf", build: () => maskOf(20, 20, center10, { mutate: (a) => { a[101] = Number.POSITIVE_INFINITY; } }), code: "mask_non_finite" },
    { name: "out-of-range-high", build: () => maskOf(20, 20, center10, { mutate: (a) => { a[102] = 1.5; } }), code: "mask_out_of_range" },
    { name: "out-of-range-low", build: () => maskOf(20, 20, center10, { mutate: (a) => { a[103] = -0.1; } }), code: "mask_out_of_range" },
    { name: "all-transparent", build: () => maskOf(20, 20, () => 0), code: "coverage_too_low" },
    { name: "all-opaque", build: () => maskOf(20, 20, () => 1), code: "coverage_too_high" },
    {
      name: "corners-over-limit",
      build: () => maskOf(20, 20, (x, y) => (center10(x, y) || ((x === 0 || x === 19) && (y === 0 || y === 19)) ? 1 : 0)),
      code: "corner_opaque",
    },
    {
      name: "single-corner-over-limit",
      build: () => maskOf(20, 20, (x, y) => (center10(x, y) || (x === 0 && y === 0) ? 1 : 0)),
      code: "corner_opaque",
    },
    {
      name: "top-edge-over-limit",
      build: () => maskOf(20, 20, (x, y) => (center8(x, y) || (y === 0 && x >= 1 && x <= 18) ? 1 : 0)),
      code: "border_overflow",
    },
    {
      name: "left-edge-over-limit",
      build: () => maskOf(20, 20, (x, y) => (center8(x, y) || (x === 0 && y >= 1 && y <= 18) ? 1 : 0)),
      code: "border_overflow",
    },
    {
      name: "right-edge-over-limit",
      build: () => maskOf(20, 20, (x, y) => (center8(x, y) || (x === 19 && y >= 1 && y <= 18) ? 1 : 0)),
      code: "border_overflow",
    },
  ];

  let formalWrites = 0;
  const evidence = [];
  for (const item of cases) {
    const canvas = makeMatteCanvas(20, 20);
    let error = null;
    try { matte(canvas, item.build()); } catch (caught) { error = caught; }
    assert.ok(error, item.name + " must fail");
    assert.equal(error.code, item.code, item.name);
    assert.equal(canvas.state.writes, 0, item.name + " must not write canvas/asset");
    assert.deepEqual(canvas.current, canvas.original, item.name + " leaves canvas untouched");
    const meta = {
      rigManifest: { type: "pr65-webgl2" },
      detection: { manual: false, checks: { matteEdge: false, mouthRig: true } },
      quality: { matteScore: 0.99 },
    };
    const gate = photoRigSaveGate(meta);
    assert.equal(gate.ok, false, item.name + " save gate must reject");
    assert.equal(gate.reason, "missing_checks", item.name);
    if (gate.ok) formalWrites += 1;
    assert.equal(formalWrites, 0, item.name + " formal writes stay 0");
    evidence.push({ case: item.name, failed: true, code: error.code, writes: canvas.state.writes, saveGate: gate.reason, formalWrites });
  }

  // Normal mask passes with explicit check evidence.
  const normalCanvas = makeMatteCanvas(20, 20);
  const normal = matte(normalCanvas, maskOf(20, 20, center10));
  assert.equal(normalCanvas.state.writes, 1);
  assert.equal(normal.mask.width, 20);
  assert.equal(normal.mask.height, 20);
  assert.deepEqual(normal.checks, { size: true, length: true, finite: true, range: true, coverage: true, corners: true, border: true });
  assert.ok(normal.coverage >= 0.04 && normal.coverage <= 0.94);
  assert.ok(normal.cornerAlpha.every((a) => a <= 16));
  assert.ok(normal.borderRatio <= 0.22);
  assert.ok(normal.score > 0);
  const gatePoints = Array.from({ length: 468 }, (_, i) => [i % 20, Math.floor(i / 20), 0]);
  const gateManifest = buildRigManifest({
    source: "photo", canvas: { width: 20, height: 20 },
    landmarks: { points: gatePoints, width: 20, height: 20 }, rig: { type: "pr65-webgl2" },
    textures: [{ role: "face", width: 20, height: 20, format: "image/png" }],
  });
  const normalGate = photoRigSaveGate({
    rigManifest: gateManifest,
    landmarks: { points: gatePoints, width: 20, height: 20 },
    detection: { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true },
      subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 } },
    quality: { matteScore: normal.score },
  });
  assert.equal(normalGate.ok, true, "normal gate: " + JSON.stringify(normalGate));
  if (normalGate.ok) formalWrites += 1;
  assert.equal(formalWrites, 1);
  evidence.push({ case: "normal-mask", failed: false, coverage: normal.coverage, borderRatio: normal.borderRatio, score: normal.score, checks: normal.checks, writes: normalCanvas.state.writes, formalWrites });

  // Allowed: model mask resolution differs from source canvas, mapped to the same coordinate space.
  const scaledCanvas = makeMatteCanvas(40, 40);
  const scaled = matte(scaledCanvas, maskOf(20, 20, center10));
  assert.equal(scaledCanvas.state.writes, 1);
  assert.ok(Math.abs(scaled.coverage - 0.25) < 1e-9);
  assert.ok(scaled.cornerAlpha.every((a) => a <= 16));
  assert.ok(scaled.borderRatio <= 0.22);
  evidence.push({ case: "normal-mask-scaled-40x40-from-20x20", failed: false, coverage: scaled.coverage, checks: scaled.checks, writes: scaledCanvas.state.writes });

  console.log("[B037-A023]", JSON.stringify({ cases: evidence, formalWrites }));
});
