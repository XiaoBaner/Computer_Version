// B038 P0 unit/flow coverage: A024, A026, A031.
// Development verification reduced runs (authorized 2026-12-24):
//   A024 runs=1 (all boundaries in one pass)
//   A026 runs=1 (all five records + tamper variants)
//   A031 runs=10 -> 3 representative branches (normal merge+migrate+restart,
//        migration failure preserving the only readable copy, delete tombstone
//        vs stale backup copy). Original cases/avatar.tsv runs column unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  inspectSubjectConsistency, inspectTransparentAsset, matte, subjectRegionCenters,
} from "../../web/avatar-preview/photo-fit.mjs";
import {
  buildRigManifest, photoRestoreGate,
} from "../../web/avatar-preview/v4/avatar-contract.mjs";
import { photoRigSaveGate } from "../../web/avatar-preview/v4/photo-upload.mjs";
import {
  defaultAnchors, manualRigManifest,
} from "../../web/avatar-preview/v4/photo-calibrate.mjs";
import { preparePhotoRestore } from "../../web/avatar-preview/v4/photo-restore.mjs";
import * as avatarStore from "../../web/avatar-preview/v4/avatar-store.mjs";

// ---------------------------------------------------------------- A024 helpers
const W = 240, H = 300;

function regionPoints() {
  const pts = Array.from({ length: 468 }, (_, i) => [W * 0.35 + (i % 11), H * 0.35 + (i % 7), 0]);
  const set = (id, x, y) => { pts[id] = [(x / 240) * W, (y / 300) * H, 0]; };
  set(10, 120, 60); set(152, 120, 210); set(234, 60, 150); set(454, 180, 150);
  set(1, 120, 145);
  set(33, 85, 125); set(133, 95, 125); set(362, 145, 125); set(263, 155, 125);
  set(159, 90, 122); set(145, 90, 128); set(386, 150, 122); set(374, 150, 128);
  set(61, 105, 171); set(291, 135, 171); set(13, 120, 170); set(14, 120, 172);
  return pts;
}

const normalFg = (x, y) => {
  const dx = (x - 120) / 70, dy = (y - 140) / 95;
  return dx * dx + dy * dy <= 1;
};
const hollowAt = (cx, cy, r = 6) => (x, y) => normalFg(x, y) && Math.hypot(x - cx, y - cy) > r;
const variants = {
  normal: normalFg,
  hollowEye: hollowAt(90, 125),
  hollowNose: hollowAt(120, 145),
  hollowMouth: hollowAt(120, 171),
  floatingFeatures: (x, y) => {
    if (!normalFg(x, y)) return false;
    const d = Math.hypot(x - 120, y - 158);
    return !(d >= 20 && d <= 26); // moat isolates a disk containing nose+mouth
  },
  halfFace: (x, y) => normalFg(x, y) && x <= 118,
  equalBackgroundBlock: (x, y) => {
    const dx = (x - 120) / 40, dy = (y - 140) / 55;
    const main = dx * dx + dy * dy <= 1;
    const block = x >= 100 && x <= 195 && y >= 210 && y <= 278;
    return main || block;
  },
};

function alphaFromFg(fg) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      data[i] = 120; data[i + 1] = 110; data[i + 2] = 90;
      data[i + 3] = fg(x, y) ? 255 : 0;
    }
  }
  return data;
}

function fakeMatteCanvas() {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 120; data[i * 4 + 1] = 110; data[i * 4 + 2] = 90; data[i * 4 + 3] = 255;
  }
  return {
    width: W, height: H,
    getContext() {
      return {
        getImageData() { return { data: data.slice(), width: W, height: H }; },
        putImageData(frame) { data.set(frame.data); },
      };
    },
  };
}
function maskFor(fg) {
  return {
    width: W, height: H,
    getAsFloat32Array() {
      const out = new Float32Array(W * H);
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) out[y * W + x] = fg(x, y) ? 1 : 0;
      return out;
    },
  };
}

// ---------------------------------------------------------------- A024
test("A024 UNIT subject consistency rejects hollow eyes/nose/mouth, split foreground, half face and equal background block", () => {
  const points = regionPoints();
  const geometry = subjectRegionCenters(points);
  assert.equal(Math.round(geometry.faceWidth), 120);
  assert.equal(geometry.radius, 4, "radius = max(2, round(0.03*w))");

  const normal = inspectSubjectConsistency({ data: alphaFromFg(variants.normal), width: W, height: H, points });
  assert.equal(normal.ok, true, "normal control passes: " + JSON.stringify(normal));
  assert.equal(normal.reason, null);
  for (const key of ["leftEye", "rightEye", "nose", "mouth"]) {
    const region = normal.regions[key];
    assert.equal(region.ok, true, key + " ok");
    assert.equal(region.inBounds, true);
    assert.equal(region.foregroundRatio, 1);
    assert.equal(region.componentRatio, 1);
  }
  assert.ok(normal.subjectShare >= 0.85, "subjectShare=" + normal.subjectShare);
  assert.equal(normal.componentCount, 1);

  // Integration through matte(): normal control returns subject evidence.
  const matteNormal = matte(fakeMatteCanvas(), maskFor(variants.normal), points);
  assert.equal(matteNormal.subject.ok, true);
  assert.equal(matteNormal.subject.reason, null);
  assert.ok(matteNormal.coverage >= 0.04 && matteNormal.coverage <= 0.94);

  const expectReject = (name, expectedReason, expectedBad, checkShare) => {
    const direct = inspectSubjectConsistency({ data: alphaFromFg(variants[name]), width: W, height: H, points });
    assert.equal(direct.ok, false, name + " must be rejected");
    assert.equal(direct.reason, expectedReason, name + " reason=" + direct.reason);
    for (const key of expectedBad) {
      assert.equal(direct.regions[key].ok, false, name + ": " + key + " must be false");
    }
    assert.ok(direct.reasons.includes(expectedReason));
    if (checkShare) checkShare(direct);
    let thrown = null;
    try { matte(fakeMatteCanvas(), maskFor(variants[name]), points); }
    catch (error) { thrown = error; }
    assert.ok(thrown, name + " must throw through matte()");
    assert.equal(thrown.code, "subject_consistency");
    assert.equal(thrown.subject.ok, false);
    assert.equal(thrown.subject.reason, expectedReason);
    for (const key of expectedBad) assert.equal(thrown.subject.regions[key].ok, false);
    assert.match(thrown.message, /前景抠图未通过/);
    return { reason: direct.reason, bad: expectedBad.map((k) => `${k}:${direct.regions[k].ok}`), subjectShare: +direct.subjectShare.toFixed(3) };
  };

  const evidence = {};
  evidence.hollowEye = expectReject("hollowEye", "key_region_missing", ["leftEye"], (d) => {
    assert.equal(d.regions.rightEye.ok, true);
    assert.equal(d.regions.nose.ok, true);
    assert.equal(d.regions.mouth.ok, true);
    assert.ok(d.regions.leftEye.foregroundRatio < 0.9);
  });
  evidence.hollowNose = expectReject("hollowNose", "key_region_missing", ["nose"], (d) => {
    assert.equal(d.regions.leftEye.ok, true);
    assert.equal(d.regions.rightEye.ok, true);
    assert.equal(d.regions.mouth.ok, true);
    assert.ok(d.regions.nose.foregroundRatio < 0.9);
  });
  evidence.hollowMouth = expectReject("hollowMouth", "key_region_missing", ["mouth"], (d) => {
    assert.equal(d.regions.leftEye.ok, true);
    assert.equal(d.regions.rightEye.ok, true);
    assert.equal(d.regions.nose.ok, true);
    assert.ok(d.regions.mouth.foregroundRatio < 0.9);
  });
  evidence.floatingFeatures = expectReject("floatingFeatures", "subject_disconnected", ["nose", "mouth"], (d) => {
    // Floating nose/mouth circles are fully foreground but belong to another component.
    assert.ok(d.regions.nose.foregroundRatio >= 0.9);
    assert.ok(d.regions.mouth.foregroundRatio >= 0.9);
    assert.ok(d.regions.nose.componentRatio < 0.8);
    assert.ok(d.regions.mouth.componentRatio < 0.8);
    assert.equal(d.regions.leftEye.ok, true);
    assert.equal(d.regions.rightEye.ok, true);
    assert.ok(d.subjectShare >= 0.85);
  });
  evidence.halfFace = expectReject("halfFace", "key_region_missing", ["rightEye", "nose", "mouth"], (d) => {
    assert.ok(d.regions.rightEye.foregroundRatio < 0.9);
    assert.equal(d.regions.leftEye.ok, true);
  });
  evidence.equalBackgroundBlock = expectReject("equalBackgroundBlock", "subject_share_insufficient", [], (d) => {
    assert.ok(d.subjectShare < 0.85, "equal block share=" + d.subjectShare);
    assert.ok(d.foregroundArea > 0);
    assert.ok(d.regions.leftEye.ok && d.regions.nose.ok && d.regions.mouth.ok);
  });

  // Out-of-bounds key circle => localization incomplete.
  const edgePoints = regionPoints().map((p) => p.slice());
  edgePoints[33] = [1, 125 * H / 300, 0];
  edgePoints[133] = [1, 125 * H / 300, 0];
  const oob = inspectSubjectConsistency({ data: alphaFromFg(variants.normal), width: W, height: H, points: edgePoints });
  assert.equal(oob.ok, false);
  assert.equal(oob.reason, "localization_incomplete");
  assert.equal(oob.regions.leftEye.inBounds, false);

  // Restore-side composite check rejects the same bad assets too.
  const restoreBad = inspectTransparentAsset({ data: alphaFromFg(variants.hollowEye), width: W, height: H, points });
  assert.equal(restoreBad.ok, false);
  assert.equal(restoreBad.reason, "key_region_missing");
  assert.equal(restoreBad.errorCode, "asset_unverified");
  console.log("A024 evidence", JSON.stringify({ radius: geometry.radius, normalShare: +normal.subjectShare.toFixed(3), variants: evidence }));
});

// ---------------------------------------------------------------- A026
const QUALITY_OK = { faceConfidence: 0.8, eyesScore: 0.8, mouthScore: 0.8, matteScore: 0.81, poseScore: 0.8, occlusionScore: 0.8, resolutionScore: 0.8 };
const NORMAL_PIXELS = alphaFromFg(variants.normal);

function validPhotoRecord(avatarId = "unit-photo-valid") {
  const points = regionPoints();
  const manifest = buildRigManifest({
    source: "photo", canvas: { width: 1086, height: 1448 },
    landmarks: { points, width: W, height: H },
    rig: { type: "pr65-webgl2", sourceCanvas: { width: W, height: H } },
    textures: [{ role: "face", width: W, height: H, format: "image/png" }],
    extra: { detector: "unit-fixture", segmenter: "unit-fixture" },
  });
  return {
    avatarId, version: 1, source: "photo",
    sourceImage: "data:image/png;base64,UNIT", previewImage: "data:image/png;base64,UNIT",
    transparentAsset: "data:image/png;base64,UNIT",
    landmarks: { points, width: W, height: H, anchors: manifest.anchors },
    rigManifest: manifest,
    quality: { ...QUALITY_OK },
    detection: {
      manual: false,
      checks: { person: true, single: true, eyes: true, mouth: true, pose: true, resolution: true, matteEdge: true, subjectConsistency: true, mouthRig: true },
      issues: [],
      subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 },
    },
  };
}

function manualPhotoRecord() {
  const manifest = manualRigManifest(defaultAnchors(), { width: 1086, height: 1448 }, { width: W, height: H });
  return {
    avatarId: "unit-photo-manual", version: 1, source: "photo",
    sourceImage: "data:image/png;base64,UNIT", previewImage: "data:image/png;base64,UNIT",
    transparentAsset: "data:image/png;base64,UNIT",
    landmarks: { points: [], width: W, height: H },
    rigManifest: manifest,
    quality: { ...QUALITY_OK, matteScore: 0 },
    detection: { manual: true, checks: { matteEdge: false, mouthRig: true }, issues: ["manual"] },
  };
}

function fakePhotoCanvas(width, height, initialData = null) {
  const canvas = {
    width, height, _data: initialData ? new Uint8ClampedArray(initialData) : new Uint8ClampedArray(width * height * 4),
  };
  const ctx = {
    canvas,
    getImageData() { return { data: new Uint8ClampedArray(canvas._data), width: canvas.width, height: canvas.height }; },
    putImageData(frame) { canvas._data = new Uint8ClampedArray(frame.data); },
    drawImage(image) {
      if (image && image._data) {
        canvas._data = new Uint8ClampedArray(image._data);
      } else if (image && image.naturalWidth === W && image.naturalHeight === H) {
        canvas._data = new Uint8ClampedArray(NORMAL_PIXELS);
      }
    },
    fillRect(x, y, w, h) {
      for (let yy = Math.max(0, y); yy < Math.min(canvas.height, y + h); yy += 1) {
        for (let xx = Math.max(0, x); xx < Math.min(canvas.width, x + w); xx += 1) {
          const i = (yy * canvas.width + xx) * 4;
          canvas._data[i] = 200; canvas._data[i + 1] = 170; canvas._data[i + 2] = 150; canvas._data[i + 3] = 255;
        }
      }
    },
    clearRect() { canvas._data.fill(0); },
  };
  canvas.getContext = () => ctx;
  return canvas;
}

function restoreDeps({ pixels = NORMAL_PIXELS, paintFirstFrame = true, throwOnRender = null } = {}) {
  const stats = { previewCalls: 0, disposeCalls: 0, createCalls: 0 };
  const deps = {
    loadImage: async () => ({ naturalWidth: W, naturalHeight: H, _data: new Uint8ClampedArray(pixels) }),
    createCanvas: (width, height) => fakePhotoCanvas(width, height),
    createPortrait: async () => {
      stats.createCalls += 1;
      if (throwOnRender) throw throwOnRender;
      return {
        draw() {}, thumbnail() {},
        renderPreview(ctx) {
          stats.previewCalls += 1;
          if (paintFirstFrame) ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        },
        setErrorHandler() {},
        dispose() { stats.disposeCalls += 1; },
      };
    },
    FaceLandmarker: {},
  };
  return { deps, stats };
}

test("A026 UNIT save/restore gates reject manual, evidence-free, zero-matte and unbound records; only the legal record renders before enabling", async () => {
  const valid = validPhotoRecord();
  const manual = manualPhotoRecord();
  const legacy = structuredClone(valid); delete legacy.detection; legacy.avatarId = "unit-photo-legacy";
  const zeroMatte = structuredClone(valid); zeroMatte.avatarId = "unit-photo-zero"; zeroMatte.quality.matteScore = 0;
  const unbound = structuredClone(valid); unbound.avatarId = "unit-photo-unbound"; unbound.detection.checks.mouthRig = false;

  const cases = [
    { name: "manual", record: manual, saveReason: "manual_fallback", restoreReason: "manual_fallback" },
    { name: "legacyMissingEvidence", record: legacy, saveReason: "missing_checks", restoreReason: "missing_detection_checks" },
    { name: "zeroMatte", record: zeroMatte, saveReason: "matte_not_verified", restoreReason: "matte_not_verified" },
    { name: "missingBinding", record: unbound, saveReason: "missing_binding", restoreReason: "missing_binding" },
    { name: "legal", record: valid, saveReason: null, restoreReason: null },
  ];
  const summary = {};
  let formalCount = 0, enabledCount = 0;
  for (const item of cases) {
    const saveGate = photoRigSaveGate(item.record);
    const restoreGate = photoRestoreGate(item.record);
    const { deps, stats } = restoreDeps();
    const prepared = await preparePhotoRestore(item.record, deps);
    summary[item.name] = {
      saveOk: saveGate.ok, saveReason: saveGate.reason || null,
      restoreOk: restoreGate.ok, restoreReason: restoreGate.reason || null,
      preparedOk: prepared.ok, preparedReason: prepared.reason || null,
      rendered: prepared.rendered, previewCalls: stats.previewCalls,
    };
    if (item.name === "legal") {
      assert.equal(saveGate.ok, true);
      assert.equal(restoreGate.ok, true);
      assert.equal(prepared.ok, true, "legal record prepared: " + JSON.stringify(prepared));
      assert.equal(prepared.rendered, true);
      assert.ok(stats.previewCalls >= 1, "legal record must actually render before enabling");
      assert.equal(prepared.checks.asset.ok, true);
      formalCount += 1;
      if (prepared.ok) enabledCount += 1; // enabled only after render verification
    } else {
      assert.equal(saveGate.ok, false, item.name + " save gate");
      assert.equal(saveGate.reason, item.saveReason, item.name + " save reason");
      assert.equal(restoreGate.ok, false, item.name + " restore gate");
      assert.equal(restoreGate.reason, item.restoreReason, item.name + " restore reason");
      assert.equal(prepared.ok, false, item.name + " restore must not enable");
      assert.equal(prepared.rendered, false);
      assert.equal(stats.previewCalls, 0, item.name + " must not reach rendering");
    }
  }
  assert.equal(formalCount, 1);
  assert.equal(enabledCount, 1);

  // "通过修改标记补造自动检测结果" must still be rejected.
  const tamperedA = structuredClone(manual);
  tamperedA.detection = { manual: false, checks: { matteEdge: true, subjectConsistency: true, mouthRig: true }, issues: [] };
  tamperedA.quality = { ...QUALITY_OK };
  tamperedA.rigManifest = { ...tamperedA.rigManifest, type: "pr65-webgl2" }; // keep four-point calibration markers
  const saveA = photoRigSaveGate(tamperedA), restoreA = photoRestoreGate(tamperedA);
  const prepA = await preparePhotoRestore(tamperedA, restoreDeps().deps);
  assert.equal(saveA.ok, false); assert.equal(saveA.reason, "manual_fallback");
  assert.equal(restoreA.ok, false); assert.equal(restoreA.reason, "manual_fallback");
  assert.equal(prepA.ok, false); assert.equal(prepA.rendered, false);

  const tamperedB = structuredClone(tamperedA);
  tamperedB.rigManifest = { ...tamperedB.rigManifest, rig: { type: "pr65-webgl2" } };
  delete tamperedB.rigManifest.calibration;
  const saveB = photoRigSaveGate(tamperedB), restoreB = photoRestoreGate(tamperedB);
  const prepB = await preparePhotoRestore(tamperedB, restoreDeps().deps);
  assert.equal(saveB.ok, false); assert.equal(saveB.reason, "missing_binding");
  assert.equal(restoreB.ok, false); assert.equal(restoreB.reason, "missing_landmarks");
  assert.equal(prepB.ok, false);

  // Forged flags on a structurally "valid" record cannot pass actual asset verification.
  const blankPixels = new Uint8ClampedArray(W * H * 4); // fully transparent
  const opaquePixels = alphaFromFg(() => true); // 100% opaque / background not separated
  const assetReasons = {};
  for (const [label, pixels, expectedReason] of [["transparent", blankPixels, "coverage_too_low"], ["opaque", opaquePixels, "coverage_too_high"]]) {
    const { deps, stats } = restoreDeps({ pixels });
    const prepared = await preparePhotoRestore(valid, deps);
    assert.equal(prepared.ok, false, label + " asset must fail");
    assert.equal(prepared.reason, expectedReason);
    assert.equal(prepared.errorCode, "asset_unverified");
    assert.equal(stats.previewCalls, 0, label + " must fail before render");
    assetReasons[label] = { reason: prepared.reason, errorCode: prepared.errorCode };
  }

  // Actual rendering failures (first frame transparent / WebGL unavailable) keep the record disabled.
  const transparentRender = restoreDeps({ paintFirstFrame: false });
  const prepTransparent = await preparePhotoRestore(valid, transparentRender.deps);
  assert.equal(prepTransparent.ok, false);
  assert.equal(prepTransparent.errorCode, "first_frame_transparent");
  assert.equal(prepTransparent.rendered, false);
  assert.ok(transparentRender.stats.disposeCalls >= 1, "temporary rig cleaned up once");
  const webglMissing = restoreDeps({ throwOnRender: Object.assign(new Error("webgl2 unavailable"), { code: "webgl2_unavailable" }) });
  const prepWebgl = await preparePhotoRestore(valid, webglMissing.deps);
  assert.equal(prepWebgl.ok, false);
  assert.equal(prepWebgl.errorCode, "webgl2_unavailable");
  assert.equal(prepWebgl.rendered, false);

  console.log("A026 evidence", JSON.stringify({
    formalCount, enabledCount,
    decisions: summary,
    tamper: {
      flagsFlipped: { save: saveA.reason, restore: restoreA.reason },
      flagsAndCalibrationStripped: { save: saveB.reason, restore: restoreB.reason },
      forgedFlagsAssetChecks: assetReasons,
      renderFailure: prepTransparent.errorCode,
      webglMissing: prepWebgl.errorCode,
    },
  }));
});

// ---------------------------------------------------------------- A031 helpers
function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }

function createFakeIndexedDB() {
  const raw = new Map(); // dbName -> Map(storeName -> Map(avatarId -> row))
  const state = { failPut: false, failDelete: false, blocked: false };

  function makeDb(name) {
    const dbMap = raw.get(name);
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null,
      transaction(storeName, mode) {
        if (!dbMap || !dbMap.has(storeName)) throw Object.assign(new Error("store missing"), { name: "NotFoundError" });
        const data = dbMap.get(storeName);
        const transaction = { error: null, oncomplete: null, onerror: null, onabort: null, objectStore: () => store };
        const abortWith = (err) => {
          transaction.error = err;
          queueMicrotask(() => {
            try { transaction.onerror?.({ target: transaction }); } catch (e) {}
            try { transaction.onabort?.({ target: transaction }); } catch (e) {}
          });
        };
        const store = {
          put(row) {
            if (state.failPut) { abortWith(new DOMException("quota full", "QuotaExceededError")); return {}; }
            data.set(row.avatarId, clone(row));
            queueMicrotask(() => { try { transaction.oncomplete?.({ target: transaction }); } catch (e) {} });
            return {};
          },
          delete(id) {
            if (state.failDelete) { abortWith(new DOMException("delete failed", "QuotaExceededError")); return {}; }
            data.delete(id);
            queueMicrotask(() => { try { transaction.oncomplete?.({ target: transaction }); } catch (e) {} });
            return {};
          },
          get(id) {
            const req = {};
            const row = data.get(id);
            queueMicrotask(() => { req.result = row ? clone(row) : undefined; try { req.onsuccess?.({ target: req }); } catch (e) {} });
            return req;
          },
          getAll() {
            const req = {};
            const rows = [...data.values()].map(clone);
            queueMicrotask(() => { req.result = rows; try { req.onsuccess?.({ target: req }); } catch (e) {} });
            return req;
          },
        };
        return transaction;
      },
      close() {},
      objectStoreNames: {
        contains(storeName) { return Boolean(raw.get(name) && raw.get(name).has(storeName)); },
      },
      createObjectStore(storeName) {
        if (!raw.get(name)) raw.set(name, new Map());
        raw.get(name).set(storeName, new Map());
        return {};
      },
    };
    return tx;
  }

  return {
    _raw: raw, state,
    open(name, version) {
      const req = {};
      queueMicrotask(() => {
        try {
          if (state.blocked) { req.onerror?.({ target: req }); return; }
          let dbMap = raw.get(name);
          const upgrade = !dbMap;
          if (upgrade) { dbMap = new Map(); raw.set(name, dbMap); }
          req.result = makeDb(name);
          if (upgrade) req.onupgradeneeded?.({ target: req });
          req.onsuccess?.({ target: req });
        } catch (error) { req.onerror?.({ target: req }); }
      });
      return req;
    },
  };
}

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
    key(i) { return [...map.keys()][i] ?? null; },
    get length() { return map.size; },
  };
}

function installStorageEnv() {
  const idb = createFakeIndexedDB();
  const storage = createMemoryStorage();
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: idb });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  return { idb, storage };
}

function seedIdb(idb, rows) {
  const dbName = avatarStore.AVATAR_STORE_KEYS.dbName;
  const storeName = avatarStore.AVATAR_STORE_KEYS.store;
  let dbMap = idb._raw.get(dbName);
  if (!dbMap) { dbMap = new Map(); idb._raw.set(dbName, dbMap); }
  const store = new Map();
  for (const row of rows) store.set(row.avatarId, clone(row));
  dbMap.set(storeName, store);
}

function seedLocal(storage, { records = {}, tombstones = {} }) {
  storage.setItem(avatarStore.AVATAR_STORE_KEYS.meta, JSON.stringify({
    __psycheStore: 2, records: clone(records), tombstones: clone(tombstones),
  }));
}

function readLocalRecords(storage) {
  const raw = storage.getItem(avatarStore.AVATAR_STORE_KEYS.meta);
  if (!raw) return { records: {}, tombstones: {} };
  return JSON.parse(raw);
}

function storedAvatar(id, extra = {}) {
  return {
    avatarId: id, version: 1, source: "photo", baseId: "photo", label: id,
    sourceImage: "", previewImage: "", transparentAsset: "", landmarks: {},
    rigManifest: { type: "pr65-webgl2", version: 2 },
    quality: {}, createdAt: 1000, updatedAt: 1000, ...extra,
  };
}

let restartSeq = 0;
async function freshStoreModule() {
  restartSeq += 1;
  const base = new URL("../../web/avatar-preview/v4/avatar-store.mjs", import.meta.url).href;
  return import(base + "?restart=" + restartSeq);
}

// ---------------------------------------------------------------- A031
test("A031 FLOW run1: two-store merge/dedupe/migration/restart keeps newest unique record and deleted tombstone", async () => {
  const { idb, storage } = installStorageEnv();
  const localOld = storedAvatar("dup-1", { version: 1, updatedAt: 100, label: "local-old" });
  const idbNew = storedAvatar("dup-1", { version: 2, updatedAt: 200, label: "idb-new" });
  const idbOld = storedAvatar("dup-2", { version: 1, updatedAt: 100, label: "idb-old" });
  const localNew = storedAvatar("dup-2", { version: 2, updatedAt: 200, label: "local-new" });
  const idbTie = storedAvatar("tie-1", { version: 1, updatedAt: 300, label: "idb-tie" });
  const localTie = storedAvatar("tie-1", { version: 1, updatedAt: 300, label: "local-tie" });
  const localOnly = storedAvatar("solo-1", { version: 1, updatedAt: 150, label: "local-only" });
  const delLocalOld = storedAvatar("del-1", { version: 1, updatedAt: 50, label: "deleted-old-local" });
  const delIdbOld = storedAvatar("del-1", { version: 1, updatedAt: 50, label: "deleted-old-idb" });
  seedIdb(idb, [idbNew, idbOld, idbTie, delIdbOld]);
  seedLocal(storage, {
    records: { "dup-1": localOld, "dup-2": localNew, "tie-1": localTie, "solo-1": localOnly, "del-1": delLocalOld },
    tombstones: { "del-1": { avatarId: "del-1", deletedAt: 500, state: "confirmed" } },
  });

  // Read BEFORE migration: dedupe picks newest per id; tombstone hides deleted old copy.
  const before = await avatarStore.readAvatarStore({ migrate: false });
  const beforeIds = before.list.map((row) => row.avatarId);
  assert.deepEqual(before.counts.before, { idb: 4, local: 5, tombstones: 1 });
  const entryBefore = (id) => before.entries.find((entry) => entry.avatarId === id);
  assert.equal(entryBefore("dup-1").source, "both");
  assert.equal(entryBefore("dup-1").duplicateCount, 1);
  assert.equal(entryBefore("dup-1").chosenFrom, "idb");
  assert.equal(entryBefore("dup-2").chosenFrom, "local");
  assert.equal(entryBefore("tie-1").chosenFrom, "idb", "fixed source priority picks primary on ties");
  assert.equal(entryBefore("solo-1").source, "local");
  assert.equal(entryBefore("del-1").tombstoned, true);
  assert.equal(beforeIds.includes("del-1"), false);
  assert.equal(entryBefore("del-1").source, "both");
  assert.equal(entryBefore("del-1").duplicateCount, 1);

  // Read/list triggers migration: write first, verify readback, then clean local copies.
  const after = await avatarStore.readAvatarStore();
  const listed = after.list;
  const byId = Object.fromEntries(listed.map((row) => [row.avatarId, row]));
  assert.equal(byId["dup-1"].label, "idb-new");
  assert.equal(byId["dup-2"].label, "local-new");
  assert.equal(byId["tie-1"].label, "idb-tie");
  assert.equal(byId["solo-1"].label, "local-only");
  assert.equal(byId["del-1"], undefined, "deleted old copy must not resurrect");
  assert.equal(after.migration.written >= 2, true, "local-new + local-only written to primary: " + JSON.stringify(after.migration));
  assert.ok(after.migration.cleanedIds.includes("dup-1"));
  assert.ok(after.migration.cleanedIds.includes("dup-2"));
  assert.ok(after.migration.cleanedIds.includes("solo-1"));
  assert.equal(after.counts.before.idb, 4);
  assert.equal(after.counts.after.idb, 4);
  assert.equal(after.counts.after.local, 0);
  assert.equal(after.counts.after.tombstones, 1);
  const entryAfter = (id) => after.entries.find((entry) => entry.avatarId === id);
  assert.equal(entryAfter("dup-1").source, "idb");
  assert.equal(entryAfter("dup-1").duplicateCount, 0);
  assert.equal(entryAfter("dup-2").source, "idb");
  assert.equal(after.tombstoneIds.includes("del-1"), true, "tombstone retained after cleanup");
  assert.equal(entryAfter("del-1"), undefined, "no stale copies remain for deleted id");
  // List and single lookup must agree on every visible id.
  for (const row of listed) {
    const single = await avatarStore.getAvatar(row.avatarId);
    assert.equal(single?.["label"], row.label, "list/get consistent for " + row.avatarId);
  }
  assert.equal(await avatarStore.getAvatar("del-1"), null);
  const rawAfter = readLocalRecords(storage);
  assert.deepEqual(Object.keys(rawAfter.records), []);
  assert.equal(rawAfter.tombstones["del-1"].state, "confirmed");

  // Restart: a fresh module instance sees the same store without resurrecting del-1.
  const fresh = await freshStoreModule();
  const restarted = await fresh.listAvatars();
  assert.deepEqual(restarted.map((row) => row.avatarId).sort(), listed.map((row) => row.avatarId).sort());
  assert.equal((await fresh.getAvatar("dup-2")).label, "local-new");
  assert.equal((await fresh.getAvatar("tie-1")).label, "idb-tie");
  assert.equal(await fresh.getAvatar("del-1"), null);
  console.log("A031 run1 evidence", JSON.stringify({
    sourcesBefore: before.entries.map((e) => [e.avatarId, e.source, e.duplicateCount, e.chosenFrom]),
    counts: after.counts,
    migration: { written: after.migration.written, cleaned: after.migration.cleaned, tombstoned: after.migration.tombstoned, cleanedIds: after.migration.cleanedIds },
    sourcesAfter: after.entries.map((e) => [e.avatarId, e.source, e.chosenFrom]),
  }));
});

test("A031 FLOW run2: migration write failure keeps the only readable local copy; retry migrates after store recovers", async () => {
  const { idb, storage } = installStorageEnv();
  const solo = storedAvatar("solo-1", { version: 1, updatedAt: 150, label: "local-only" });
  const oldIdb = storedAvatar("dup-2", { version: 1, updatedAt: 100, label: "idb-old" });
  const newLocal = storedAvatar("dup-2", { version: 2, updatedAt: 200, label: "local-new" });
  seedIdb(idb, [oldIdb]);
  seedLocal(storage, { records: { "solo-1": solo, "dup-2": newLocal }, tombstones: {} });
  idb.state.failPut = true; // primary store write fails (quota)

  const firstRead = await avatarStore.readAvatarStore();
  const first = firstRead.list;
  const firstMap = Object.fromEntries(first.map((row) => [row.avatarId, row]));
  assert.equal(firstMap["solo-1"].label, "local-only", "local-only record remains readable through failed migration");
  assert.equal(firstMap["dup-2"].label, "local-new", "newer local record wins even when primary has an older copy");
  assert.equal((await avatarStore.getAvatar("solo-1")).label, "local-only");
  const snapFail = firstRead;
  assert.ok(snapFail.migration.failed >= 2, "both local records failed migration");
  assert.ok(snapFail.migration.errors.every((err) => err.code === "quota_exceeded"));
  assert.equal(snapFail.counts.after.idb, 1, "primary still has only old row");
  const localAfterFail = readLocalRecords(storage);
  assert.equal(localAfterFail.records["solo-1"].label, "local-only", "only readable copy must NOT be deleted");
  assert.equal(localAfterFail.records["dup-2"].label, "local-new", "newer copy preserved locally");
  assert.equal(await avatarStore.getAvatar("del-never"), null);

  // Primary recovers: next read migrates, verifies readback and cleans local duplicates.
  idb.state.failPut = false;
  const recoveredRead = await avatarStore.readAvatarStore();
  const recovered = recoveredRead.list;
  const recMap = Object.fromEntries(recovered.map((row) => [row.avatarId, row]));
  assert.equal(recMap["solo-1"].label, "local-only");
  assert.equal(recMap["dup-2"].label, "local-new");
  const snapOk = recoveredRead;
  assert.equal(snapOk.migration.written, 2);
  assert.equal(snapOk.migration.failed, 0);
  assert.ok(snapOk.migration.cleanedIds.includes("solo-1"));
  assert.ok(snapOk.migration.cleanedIds.includes("dup-2"));
  assert.equal(snapOk.counts.after.idb, 2);
  assert.equal(snapOk.counts.after.local, 0);
  const rawAfter = readLocalRecords(storage);
  assert.deepEqual(Object.keys(rawAfter.records), []);

  const fresh = await freshStoreModule();
  const restarted = await fresh.listAvatars();
  assert.deepEqual(restarted.map((row) => [row.avatarId, row.label]).sort(), [["dup-2", "local-new"], ["solo-1", "local-only"]]);
  console.log("A031 run2 evidence", JSON.stringify({
    failedMigration: { failed: snapFail.migration.failed, errors: snapFail.migration.errors, counts: snapFail.counts },
    recoveredMigration: { written: snapOk.migration.written, cleaned: snapOk.migration.cleaned, counts: snapOk.counts },
  }));
});

test("A031 FLOW run3: partial delete keeps tombstone, blocks stale backup copies, and cleans them after recovery", async () => {
  const { idb, storage } = installStorageEnv();
  const rec = storedAvatar("del-2", { version: 1, updatedAt: 100, label: "to-delete" });
  seedIdb(idb, [rec]);
  seedLocal(storage, { records: { "del-2": rec }, tombstones: {} });
  idb.state.failDelete = true; // primary delete transaction aborts

  const partialDelete = await avatarStore.deleteAvatar("del-2");
  assert.equal(partialDelete.ok, false, "partial delete must report failure");
  assert.equal(partialDelete.category, "partial", "partial delete category");
  const localMid = readLocalRecords(storage);
  assert.equal(localMid.tombstones["del-2"].state, "pending_cleanup", "pending tombstone retained after partial delete");
  assert.equal(localMid.records["del-2"], undefined, "local copy removed");
  assert.equal(idb._raw.get(avatarStore.AVATAR_STORE_KEYS.dbName).get(avatarStore.AVATAR_STORE_KEYS.store).has("del-2"), true, "primary copy still present due to failed tx");
  assert.equal(await avatarStore.getAvatar("del-2"), null, "tombstone blocks primary leftover");
  assert.deepEqual((await avatarStore.listAvatars()).map((row) => row.avatarId), []);

  // Restore an old backup copy locally: must stay hidden, never silently resurrect.
  const backup = readLocalRecords(storage);
  backup.records["del-2"] = storedAvatar("del-2", { version: 1, updatedAt: 90, label: "stale-backup" });
  storage.setItem(avatarStore.AVATAR_STORE_KEYS.meta, JSON.stringify(backup));
  assert.equal(await avatarStore.getAvatar("del-2"), null, "stale local backup blocked by tombstone");
  assert.deepEqual((await avatarStore.listAvatars()).map((row) => row.avatarId), []);

  // Primary recovers: migration applies the tombstone, deletes the primary copy and stale backup.
  idb.state.failDelete = false;
  const snap = await avatarStore.readAvatarStore();
  assert.ok(snap.migration.tombstoned >= 1);
  assert.ok(snap.counts.after.idb === 0);
  assert.equal(snap.counts.after.local, 0);
  assert.equal(snap.counts.after.tombstones, 1);
  const finalLocal = readLocalRecords(storage);
  assert.equal(finalLocal.tombstones["del-2"].state, "confirmed");
  assert.equal(await avatarStore.getAvatar("del-2"), null);

  const fresh = await freshStoreModule();
  assert.equal(await fresh.getAvatar("del-2"), null, "deleted object not resurrected after restart");
  assert.deepEqual((await fresh.listAvatars()).map((row) => row.avatarId), []);
  console.log("A031 run3 evidence", JSON.stringify({
    pendingState: localMid.tombstones["del-2"].state,
    staleBackupBlocked: true,
    migration: { tombstoned: snap.migration.tombstoned, errors: snap.migration.errors },
    countsAfter: snap.counts.after,
  }));
});
