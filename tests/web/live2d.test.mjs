import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AVATAR_VERSION, buildAvatarContract, buildRigManifest, live2dRestoreGate, photoRestoreGate,
  validateAvatarContract, validateRigManifest,
} from "../../web/avatar-preview/v4/avatar-contract.mjs";
import { reviewAvatarRecord } from "../../web/avatar-preview/v4/avatar-store.mjs";
import {
  DEFAULT_LIVE2D_ANCHORS, LIVE2D_MOTION_MODEL, LIVE2D_RIG_TYPE, LIVE2D_SOURCE,
  applyMaskToImageData, buildLive2DManifest, createLive2DRig, fitLive2DRect,
  normalizeLive2DAnchors,
} from "../../web/avatar-preview/v4/live2d.mjs";
import {
  LIVE2D_MAX_BYTES, validateLive2DFile,
} from "../../web/avatar-preview/v4/live2d-upload.mjs";
import { preparePatch } from "../../web/avatar-preview/v4/illustration-features.mjs";
import { calibrationError, portraitRect, upperBodyBounds } from "../../web/avatar-preview/v4/illustration-geometry.mjs";
import { articulate, createLipTransition, previewSpeech } from "../../web/avatar-preview/v4/articulation.mjs";
import { savedPreset } from "../../web/avatar-preview/portraits.mjs";

function fakeCanvas(width, height, { throwOnDraw = false } = {}) {
  const canvas = { width, height, calls: [] };
  const target = { canvas };
  const ctx = new Proxy(target, {
    get(obj, key) {
      if (key in obj) return obj[key];
      if (key === "measureText") return (text) => ({ width: String(text).length * 7 });
      if (key === "getImageData") {
        return (x, y, w, h) => {
          const data = new Uint8ClampedArray(Math.max(1, w * h * 4));
          for (let i = 0; i < data.length; i += 4) { data[i] = 224; data[i + 1] = 196; data[i + 2] = 176; data[i + 3] = 255; }
          return { data, width: w, height: h };
        };
      }
      if (key === "drawImage" && throwOnDraw) {
        return (...args) => { canvas.calls.push([key, ...args]); throw new Error("draw failed"); };
      }
      return (...args) => { canvas.calls.push([key, ...args]); };
    },
    set(obj, key, value) { obj[key] = value; return true; },
  });
  canvas.getContext = () => ctx;
  return canvas;
}

function fakeBufferCanvas(width, height) {
  const canvas = { width, height, frames: [], calls: [] };
  const ctx = {
    canvas,
    createImageData(cw, ch) { return { data: new Uint8ClampedArray(cw * ch * 4), width: cw, height: ch }; },
    putImageData(frame) { canvas.frames.push(frame); },
    clearRect() {},
    drawImage(...args) { canvas.calls.push(["drawImage", ...args]); },
  };
  canvas.getContext = () => ctx;
  return canvas;
}

function names(canvas) { return canvas.calls.map((call) => call[0]); }
function made(record) {
  return buildAvatarContract({
    avatarId: "local-live2d-test", source: LIVE2D_SOURCE,
    previewImage: "data:image/png;base64,AAAA",
    transparentAsset: "data:image/png;base64,BBBB",
    landmarks: { anchors: DEFAULT_LIVE2D_ANCHORS, width: 690, height: 1215 },
    rigManifest: record,
    quality: {},
  });
}

test("Live2D anchors normalize, clamp and keep defaults for invalid input", () => {
  assert.deepEqual(normalizeLive2DAnchors(), {
    leftEye: { x: 0.43, y: 0.34 }, rightEye: { x: 0.57, y: 0.34 }, mouth: { x: 0.5, y: 0.43 },
  });
  const clamped = normalizeLive2DAnchors({
    leftEye: { x: -3, y: 99 }, rightEye: { x: 0.6, y: "bad" }, mouth: { x: 0.5, y: 0.7 },
  });
  assert.deepEqual(clamped.leftEye, { x: 0.02, y: 0.98 });
  assert.deepEqual(clamped.rightEye, { x: 0.6, y: 0.34 });
  assert.deepEqual(clamped.mouth, { x: 0.5, y: 0.7 });
  assert.notEqual(clamped.leftEye, DEFAULT_LIVE2D_ANCHORS.leftEye);
});

// Realistic tilted head on a tall input, with substantial padding below the waist.
const tilted = {
  leftEye: { x: 306 / 690, y: 176 / 1215 }, rightEye: { x: 366 / 690, y: 157 / 1215 },
  mouth: { x: 345 / 690, y: 208 / 1215 },
};

test("face calibration validates source pixels and rejects anchors on clothing or outside the face", () => {
  const check = overrides => calibrationError({ ...tilted, ...overrides }, 690, 1215);
  assert.equal(check({}), "");
  assert.ok(check({ mouth: { x: 0.5, y: 0.28 } }), "a misplaced mouth on the collar must not pass");
  assert.ok(check({ mouth: { x: .65, y: tilted.mouth.y } }));
  assert.ok(check({ mouth: { x: .47, y: .09 } }));
  assert.ok(check({ rightEye: tilted.leftEye }));
  assert.ok(check({ rightEye: tilted.leftEye, leftEye: tilted.rightEye }));
  assert.ok(check({ leftEye: { x: -1, y: .2 } }));
  assert.ok(check({ mouth: null }));
});

test("waist-up crop remaps all anchors without offsets, independent of original bottom padding", () => {
  const box = upperBodyBounds(690, 1215, tilted);
  assert.ok(box.top >= 0 && box.left >= 0 && box.left + box.width <= 690);
  assert.ok(box.top + box.height < 1215 / 2, "legs must stay outside the saved canvas");
  assert.ok(box.top + box.height > 208 + 3 * 60, "keep shoulders and upper body");
  assert.equal(calibrationError(box.anchors, box.width, box.height), "");
  for (const [key, anchor] of Object.entries(tilted)) {
    assert.ok(Math.abs(box.left + box.anchors[key].x * box.width - anchor.x * 690) < 1e-6);
    assert.ok(Math.abs(box.top + box.anchors[key].y * box.height - anchor.y * 1215) < 1e-6);
  }
  const padded = Object.fromEntries(Object.entries(tilted).map(([k, p]) => [k, { x: p.x, y: p.y / 2 }]));
  assert.deepEqual(upperBodyBounds(690, 2430, padded), box);
  const second = upperBodyBounds(box.width, box.height, box.anchors);
  assert.equal(second.width, box.width);
  assert.equal(second.height, box.height, "reopening a saved portrait must not crop a second time");
});

test("stage zoom and inverse picking keep both eyes and mouth visible in narrow and wide views", () => {
  const rig = createLive2DRig({ canvas: fakeCanvas(690, 1215), anchors: tilted });
  for (const [w, h] of [[1086, 1448], [320, 620], [640, 360], [180, 180]]) {
    rig.zoom(0);
    const far = rig.imageRect(w, h);
    rig.zoom(100);
    const near = rig.imageRect(w, h);
    assert.ok(near.scale > far.scale);
    for (const rect of [far, near, portraitRect(w, h, 690, 1215, tilted, 50, true)]) {
      assert.ok(Math.abs(rect.w / rect.h - 690 / 1215) < 1e-8, "keep source proportions");
      assert.ok(rect.y + rect.h * .60 > h, "even the far camera keeps legs outside the viewport");
      const eyeX = (tilted.leftEye.x + tilted.rightEye.x) / 2;
      assert.ok(Math.abs(rect.x + rect.w * eyeX - w / 2) < 1e-6);
      for (const p of Object.values(tilted)) {
        const px = rect.x + rect.w * p.x, py = rect.y + rect.h * p.y;
        assert.ok(px > 0 && px < w && py > 0 && py < h);
        assert.ok(Math.abs((px - rect.x) / rect.w - p.x) < 1e-6);
        assert.ok(Math.abs((py - rect.y) / rect.h - p.y) < 1e-6);
      }
    }
  }
});

test("contain fit centers any aspect ratio inside the target canvas", () => {
  const fit = fitLive2DRect(1086, 1448, 690, 1215);
  assert.ok(Math.abs(fit.h - 1448) < 1e-6);
  assert.ok(Math.abs(fit.w / fit.h - 690 / 1215) < 1e-9);
  assert.ok(Math.abs(fit.x - (1086 - fit.w) / 2) < 1e-6);
  assert.ok(Math.abs(fit.y) < 1e-6);
  const wide = fitLive2DRect(400, 400, 1000, 500);
  assert.ok(Math.abs(wide.w - 400) < 1e-6 && Math.abs(wide.h - 200) < 1e-6);
  assert.ok(Math.abs(wide.y - 100) < 1e-6 && Math.abs(wide.x) < 1e-9);
  const degenerate = fitLive2DRect(0, -1, 0, 0);
  assert.ok(Object.values(degenerate).every((value) => Number.isFinite(value)));
});

test("selfie mask thresholds alpha and reports opaque coverage", () => {
  const data = new Uint8ClampedArray(16).fill(255);
  const mask = new Float32Array([0, 1, 0.5, 0.75]);
  const stats = applyMaskToImageData(data, 2, 2, mask, 2, 2);
  assert.equal(stats.ok, true);
  assert.equal(data[3], 0);
  assert.equal(data[7], 255);
  assert.ok(data[11] > 100 && data[11] < 255);
  assert.equal(data[15], 255);
  assert.equal(stats.opaque, 3);
  assert.equal(stats.opaqueRatio, 0.75);
  // Existing alpha is multiplied, not replaced.
  const existing = new Uint8ClampedArray(4).fill(0);
  existing[3] = 255;
  const once = applyMaskToImageData(existing, 1, 1, new Float32Array([0.2]), 1, 1);
  assert.equal(once.ok, true);
  assert.equal(existing[3], 0);
  assert.equal(applyMaskToImageData(null, 1, 1, new Float32Array([1]), 1, 1).reason, "invalid_data");
  assert.equal(applyMaskToImageData(new Uint8ClampedArray(4), 1, 1, null, 1, 1).reason, "invalid_mask");
  assert.equal(applyMaskToImageData(new Uint8ClampedArray(4), 1, 1, new Float32Array(0), 1, 1).ok, false);
});

test("Live2D manifest is a valid versioned rig manifest with normalized anchors", () => {
  const anchors = { leftEye: { x: 0.4, y: 0.3 }, rightEye: { x: 0.6, y: 0.3 }, mouth: { x: 0.5, y: 0.45 } };
  const manifest = buildLive2DManifest({ width: 690, height: 1215, anchors });
  assert.equal(manifest.source, LIVE2D_SOURCE);
  assert.equal(manifest.type, LIVE2D_RIG_TYPE);
  assert.equal(manifest.rig.motion, LIVE2D_MOTION_MODEL);
  assert.equal(manifest.rig.mesh, "live2d-procedural");
  assert.equal(manifest.landmarks.width, 690);
  assert.equal(manifest.landmarks.height, 1215);
  assert.deepEqual(manifest.anchors, anchors);
  assert.deepEqual(validateRigManifest(manifest), { ok: true, errors: [] });
  const moved = buildLive2DManifest({ width: 690, height: 1215, anchors: { ...anchors, mouth: { x: 0.52, y: 0.5 } } });
  assert.notEqual(manifest.landmarks.digest, moved.landmarks.digest, "digest must bind object anchors");
  assert.equal(validateRigManifest({ ...manifest, type: "humanforge" }).ok, false);
  assert.equal(validateRigManifest({ ...manifest, anchors: { leftEye: { x: 0.4, y: 0.3 } } }).ok, false);
  assert.equal(validateRigManifest({ ...manifest, anchors: { ...anchors, mouth: { x: 1.2, y: 0.5 } } }).ok, false);
});

test("Live2D records pass their own contract and restore gate, not the photo gate", () => {
  const manifest = buildLive2DManifest({ width: 690, height: 1215 });
  const record = made(manifest);
  assert.equal(record.source, "live2d");
  assert.equal(record.version, AVATAR_VERSION);
  assert.deepEqual(validateAvatarContract(record), { ok: true, errors: [] });
  const gate = live2dRestoreGate(record);
  assert.deepEqual(gate, { ok: true, reason: null });
  assert.equal(photoRestoreGate(record).ok, false);
  assert.equal(live2dRestoreGate({ ...record, source: "photo" }).ok, false);
  assert.equal(live2dRestoreGate({ ...record, transparentAsset: "javascript:alert(1)" }).reason, "missing_asset");
  assert.equal(live2dRestoreGate({ ...record, transparentAsset: "" }).reason, "missing_asset");
  assert.equal(live2dRestoreGate({ ...record, rigManifest: { ...manifest, type: "canvas-preset" } }).reason, "missing_binding");
  assert.equal(live2dRestoreGate({ ...record, rigManifest: { ...manifest, version: 1 } }).reason, "missing_binding");
  assert.equal(live2dRestoreGate({ ...record, landmarks: { anchors: { leftEye: { x: 0.4, y: 0.3 } } } }).reason, "missing_anchors");
  assert.equal(live2dRestoreGate({ ...record, landmarks: { anchors: {} } }).reason, "missing_anchors");
  assert.equal(live2dRestoreGate({ ...record, landmarks: {}, rigManifest: { ...manifest, anchors: {} } }).reason, "missing_binding");
  const badType = { ...record, rigManifest: { ...manifest, type: "canvas-preset" } };
  assert.equal(validateAvatarContract(badType).ok, false);
});

test("store review accepts intact Live2D records and rejects tampered assets or anchors", () => {
  const manifest = buildLive2DManifest({ width: 690, height: 1215 });
  const record = made(manifest);
  assert.equal(reviewAvatarRecord(record).usable, true);
  const noAsset = reviewAvatarRecord({ ...record, transparentAsset: "" });
  assert.equal(noAsset.usable, false);
  assert.equal(noAsset.reason, "unverifiable_live2d");
  assert.equal(noAsset.gate, "missing_asset");
  const badAnchors = reviewAvatarRecord({
    ...record, landmarks: { anchors: {} }, rigManifest: { ...manifest, anchors: {} },
  });
  assert.equal(badAnchors.usable, false);
  const badType = reviewAvatarRecord({ ...record, rigManifest: { ...manifest, type: "canvas-preset" } });
  assert.equal(badType.usable, false);
  const sourceRejected = reviewAvatarRecord({ ...record, source: "live2d-unknown" });
  assert.equal(sourceRejected.usable, false);
});

test("rig draws image, thumbnail and deterministic preview in target canvas size", () => {
  const source = fakeCanvas(690, 1215);
  const rig = createLive2DRig({
    canvas: source, avatarId: "local-live2d-draw",
    transparentAsset: "data:image/png;base64,BBBB",
  });
  assert.equal(rig.avatarMeta.source, "live2d");
  assert.equal(rig.avatarMeta.avatarId, "local-live2d-draw");
  assert.equal(rig.avatarMeta.rigManifest.type, "canvas-live2d");
  assert.deepEqual(rig.anchors(), DEFAULT_LIVE2D_ANCHORS);

  const thumb = fakeCanvas(180, 180);
  rig.thumbnail(thumb.getContext("2d"));
  assert.equal(names(thumb).filter((name) => name === "drawImage").length, 1);
  const projection = portraitRect(180, 180, 690, 1215, rig.anchors(), 85);
  const [_, tx, ty] = thumb.calls.find(([op]) => op === "translate");
  assert.deepEqual([tx, ty], [projection.x, projection.y]);
  assert.ok(projection.h > 180, "thumbnail uses a portrait crop");

  const previewA = fakeCanvas(271, 362);
  const previewB = fakeCanvas(271, 362);
  rig.renderPreview(previewA.getContext("2d"), { eyelid: "open", mouth: "closed", expression: "neutral", state: "ready" });
  rig.renderPreview(previewB.getContext("2d"), { eyelid: "open", mouth: "closed", expression: "neutral", state: "ready", now: 99999 });
  assert.deepEqual(previewA.calls, previewB.calls, "renderPreview is motion-off and deterministic");
  const clear = previewA.calls.find((call) => call[0] === "clearRect");
  assert.deepEqual(clear.slice(1), [0, 0, 271, 362]);
  const drawn = previewA.calls.find((call) => call[0] === "drawImage");
  assert.deepEqual(drawn.slice(1, 6), [source, 0, 0, 690, 1215], "rig draws the intrinsic cutout inside the fitted transform");
  const fit = rig.imageRect(271, 362);
  const scale = previewA.calls.find(([op]) => op === "scale");
  assert.ok(Math.abs(scale[1] - fit.scale) < 1e-9 && Math.abs(scale[2] - fit.scale) < 1e-9);

  const live = fakeCanvas(1086, 1448);
  rig.draw(live.getContext("2d"), {
    state: "ready", expression: "neutral", mouth: "closed", eyelid: "open",
    gazeX: 0, gazeY: 0, motionLevel: "full", now: 1000,
  }, 0);
  const live2 = fakeCanvas(1086, 1448);
  rig.draw(live2.getContext("2d"), {
    state: "ready", expression: "neutral", mouth: "closed", eyelid: "open",
    gazeX: 0, gazeY: 0, motionLevel: "full", now: 4200,
  }, 0);
  assert.equal(names(live).filter((name) => name === "drawImage").length, 1);
  const t1 = live.calls.find((call) => call[0] === "translate");
  const t2 = live2.calls.find((call) => call[0] === "translate");
  assert.notDeepEqual(t1, t2, "breathing/sway must vary over time");
  assert.equal(rig.getRenderError(), null);
});

// Synthetic ink makes the test independent of local photos, Canvas2D and licensed art.
const skin = [238, 202, 182, 255];
function paintedFeature(w, h, span, eye = false) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const u = (x - (w - 1) / 2) / span;
    const v = (y - (h - 1) / 2) / span;
    const inside = (u / .205) ** 2 + (v / .106) ** 2 < 1;
    const pigment = eye ? [25, 62, 177, 255] : (v < 0 ? [107, 28, 48, 255] : [201, 72, 95, 255]);
    data.set(inside ? pigment : skin, 4 * (y * w + x));
  }
  return data;
}

function visibleInk(data, w) {
  let count = 0;
  const xs = new Set(), ys = new Set();
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset + 1] >= 130) continue;
    count++;
    xs.add((offset / 4) % w);
    ys.add(Math.floor(offset / (4 * w)));
  }
  return { count, width: xs.size, height: ys.size };
}

test("closing an originally open mouth preserves the source seam, skin, alpha and outer pixels", () => {
  const w = 75, h = 69;
  const axes = { span: 80, cos: 1, sin: 0 };
  const src = paintedFeature(w, h, axes.span);
  src[4 * (34 * w + 40) + 3] = 0;
  const untouched = src.slice();
  const patch = preparePatch(src, w, h, axes, "mouth");
  assert.equal(patch.hasInk, true);
  const closed = patch.render({ open: 0 }).slice();
  const opened = patch.render({ open: .86 }).slice();
  const seam = visibleInk(closed, w);
  assert.ok(seam.width > w / 4 && seam.height < 5, "a thin visible seam should remain");
  assert.ok(visibleInk(opened, w).count > seam.count * 4, "opening changes the actual painted area");
  const pixel = (data, x, y) => Array.from(data.slice(4 * (y * w + x), 4 * (y * w + x) + 4));
  for (const y of [31, 38]) {
    assert.deepEqual(pixel(opened, 37, y), pixel(src, 37, y), "original top and bottom pigments survive");
  }
  for (const frame of [opened, closed]) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = 4 * (y * w + x) + 3;
      assert.equal(frame[a], src[a]);
      if (!src[a] || !x || !y || y === h - 1 || x === w - 1)
        assert.deepEqual(pixel(frame, x, y), pixel(src, x, y));
    }
  }
  assert.deepEqual(src, untouched);
  assert.deepEqual(patch.render({ open: 0 }), closed, "frames must not accumulate distortions");
});

test("a pale pink lip line opens but blank skin and isolated marks do not count as lips", () => {
  const w=91, h=81, span=100;
  function make(halfWidth, pigment) {
    const source = new Uint8ClampedArray(w*h*4);
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const ink = Math.abs(x-45)<halfWidth && Math.abs(y-40)<2;
      source.set([...(ink ? pigment : [248,220,207]),255],(y*w+x)*4);
    }
    return preparePatch(source,w,h,{span,cos:1,sin:0},"mouth");
  }
  for (const pigment of [[255,196,190],[245,204,198]]) {
    const lips=make(20,pigment);
    assert.equal(lips.hasInk,true);
    const rest=lips.render({open:0}).slice();
    const active=lips.render({open:.9});
    const at=(44*w+45)*4+1;
    assert.ok(active[at]<rest[at]-20, "opening must alter pixels away from the seam");
    assert.equal(make(2,pigment).hasInk,false);
    assert.equal(make(0,pigment).hasInk,false);
  }
});

test("rig renders different mouth silhouettes, expression changes and deterministic interrupted closure", () => {
  const source = fakeCanvas(600, 1100);
  const anchors = {
    leftEye: { x: 260 / 600, y: 160 / 1100 }, rightEye: { x: 340 / 600, y: 160 / 1100 },
    mouth: { x: .5, y: 222 / 1100 },
  };
  source.getContext("2d").getImageData = (x, y, w, h) => ({
    data: paintedFeature(w, h, 80, y + h / 2 < 190), width: w, height: h,
  });
  const rig = createLive2DRig({ canvas: source, anchors, canvasFactory: fakeBufferCanvas });
  function render(mouth, amount, pose = {}) {
    const target = fakeCanvas(1086, 1448);
    rig.renderPreview(target.getContext("2d"), { mouth, state: "speaking", eyelid: "open", ...pose }, amount);
    assert.ok(!names(target).includes("ellipse"), "no replacement eye/mouth shapes");
    const draws = target.calls.filter(([op]) => op === "drawImage");
    const patch = draws.find(([, buffer,, y]) => buffer !== source && y + buffer.height / 2 > 190)?.[1];
    assert.ok(patch, "even during silence the original smiling mouth needs a closed patch");
    const data = patch.frames.at(-1).data.slice();
    return { data, ink: visibleInk(data, patch.width), draws };
  }
  const silent = render("closed", 0);
  const wide = render("wide", .84);
  const round = render("round", .84);
  const soft = render("slightly_open", .32);
  assert.ok(wide.ink.height > soft.ink.height && soft.ink.height > silent.ink.height);
  assert.ok(round.ink.width < wide.ink.width * .85, "rounded lips must narrow at identical amplitude");
  assert.notDeepEqual(render("wide", .48, { expression: "happy" }).data,
    render("wide", .48, { expression: "concern" }).data);
  for (const state of ["interrupted", "closing", "closed", "ended"]) {
    assert.deepEqual(render("round", .8, { state }).data, silent.data, state);
  }
  assert.deepEqual(render("wide", 0).data, silent.data);
  const pressed = render("pressed", 0);
  assert.ok(pressed.ink.width > 0 && pressed.ink.width < silent.ink.width);
  assert.ok(pressed.ink.height <= silent.ink.height, "pressed lips never form an open cavity");
  assert.deepEqual(render("pressed", .8).data, pressed.data);
  assert.deepEqual(render("pressed", .8, { state: "interrupted" }).data, silent.data);
  assert.equal(silent.draws.length, 2);
  for (const eyelid of ["closed", "half"]) {
    const blink = render("wide", .84, { eyelid });
    assert.equal(blink.draws.length, 4, "base, both eyes and mouth");
    assert.deepEqual(blink.data, wide.data, "blinking cannot change the mouth");
    for (const [, eye] of blink.draws.slice(1, 3)) {
      const original = paintedFeature(eye.width, eye.height, 80, true);
      const ink = visibleInk(eye.frames.at(-1).data, eye.width);
      assert.ok(ink.count > 0 && ink.count < visibleInk(original, eye.width).count);
    }
  }
  const fallback = createLive2DRig({ canvas: source, anchors, canvasFactory: () => null });
  const target = fakeCanvas(300, 400);
  fallback.draw(target.getContext("2d"), { eyelid: "closed", mouth: "wide" }, .8);
  assert.equal(names(target).filter(op => op === "drawImage").length, 1, "render base if no buffers are available");
});

test("preview articulates all five visemes, with silence and message interruption overriding stale jaw levels", () => {
  const states = new Set();
  for (let ms = 0; ms < 3000; ms += 20) {
    const sample = previewSpeech(ms);
    const lips = articulate(sample);
    assert.ok(lips.gap >= 0 && lips.gap <= 1 && lips.width > 0);
    if (sample.mouth === "closed" || sample.mouth === "pressed") assert.equal(lips.gap, 0);
    if (lips.gap > 0 || sample.mouthLevel === 0) states.add(lips.shape);
    assert.equal(articulate({ ...sample, state: "interrupted", jawLevel: 1 }).gap, 0);
    assert.equal(articulate({ ...sample, jawLevel: 1 }, 0).gap, 0);
  }
  assert.deepEqual(states, new Set(["closed", "pressed", "slightly_open", "round", "wide"]));
  assert.deepEqual(previewSpeech(0), previewSpeech(3000));
});

test("a single cutout keeps its proportions and jaw energy never moves the shoulders", () => {
  const rig = createLive2DRig({canvas:fakeCanvas(600,1200)});
  const posture = {yaw:.04, pitch:.05, roll:.011, breath:.6};
  const draw = (now, mouth, amount, extra={}) => {
    const target = fakeCanvas(1086,1448);
    rig.draw(target.getContext("2d"), {now,mouth,state:"speaking",posture,jawLevel:amount,...extra}, amount);
    return target.calls.filter(([op])=>["translate","scale","rotate"].includes(op));
  };
  const rest = draw(0,"closed",0);
  const vowel = draw(16,"wide",1);
  assert.deepEqual(vowel,rest);
  assert.ok(vowel.filter(([op])=>op==="scale").every(([,x,y])=>x===y));
  assert.equal(vowel.find(([op])=>op==="rotate")[1],posture.roll);
  const still = draw(32,"wide",1,{motionLevel:"off"});
  assert.deepEqual(still,draw(48,"closed",0,{motionLevel:"off"}));
  assert.deepEqual(still,draw(64,"wide",1,{motionLevel:"reduce"}));
  assert.deepEqual(still,draw(80,"wide",1,{state:"cancelling"}));
  assert.equal(still.find(([op])=>op==="rotate")[1],0);
  assert.ok(vowel[0][2]>still[0][2], "nod shifts downward");
});

test("lip rounding follows elapsed time; contact, silence and cancellation are immediate", () => {
  const wide = articulate({mouth:"wide"},.74), round = articulate({mouth:"round"},.74);
  const sample = step => {
    const advance = createLipTransition();
    advance(wide,0);
    let shape;
    for (let t=step;t<=96;t+=step) {
      shape = advance(round,t);
      assert.equal(shape.gap,round.gap);
      assert.ok(round.width < shape.width && shape.width < wide.width);
    }
    const press = articulate({mouth:"pressed"},0);
    assert.deepEqual(advance(press,100),press);
    assert.deepEqual(advance(wide,102),wide);
    for (const stop of [{state:"interrupting"},{state:"cancelling"},{connected:false},
      {replyProgress:{interrupted:true}},{state:"offline"}]) {
      const frame = advance(articulate({mouth:"wide",...stop},.74),115);
      assert.equal(frame.gap,0);
      assert.equal(frame.width,1);
    }
    return shape;
  };
  const slow = sample(32), fast = sample(8);
  assert.ok(Math.abs(slow.width-fast.width)<1e-8);
  assert.ok(slow.round>.84 && slow.round<1);
});

test("blank areas do not receive synthetic lips even on speech frames", () => {
  const rig = createLive2DRig({ canvas: fakeCanvas(690, 1215), canvasFactory: fakeBufferCanvas });
  const target = fakeCanvas(271, 362);
  rig.draw(target.getContext("2d"), { mouth: "wide", state: "speaking", eyelid: "open" }, .88);
  assert.equal(names(target).filter(op => op === "drawImage").length, 1);
});

test("recalibrating a rig updates anchor coordinates and manifest digest together", () => {
  const source = fakeCanvas(690, 1215);
  const rig = createLive2DRig({ canvas: source });
  const before = rig.avatarMeta.rigManifest.landmarks.digest;
  rig.setAnchors({ leftEye: { x: 0.3, y: 0.2 }, rightEye: { x: 0.7, y: 0.2 }, mouth: { x: 0.5, y: 0.42 } });
  assert.notEqual(rig.avatarMeta.rigManifest.landmarks.digest, before);
  assert.deepEqual(rig.anchors().mouth, { x: 0.5, y: 0.42 });
  assert.equal(validateRigManifest(rig.avatarMeta.rigManifest).ok, true);
});

test("rig reports draw errors through handler and cleans up on dispose", () => {
  const source = fakeCanvas(690, 1215);
  const rig = createLive2DRig({ canvas: source });
  const seen = [];
  rig.setErrorHandler((error) => seen.push(error.message));
  const broken = fakeCanvas(300, 400, { throwOnDraw: true });
  assert.throws(() => rig.draw(broken.getContext("2d"), { motionLevel: "full", now: 1 }, 0), /draw failed/);
  assert.equal(rig.getRenderError()?.message, "draw failed");
  assert.deepEqual(seen, ["draw failed"]);
  const late = [];
  rig.setErrorHandler((error) => late.push(error.message));
  assert.deepEqual(late, ["draw failed"], "setErrorHandler replays an existing error");
  rig.dispose();
  const target = fakeCanvas(300, 400);
  rig.draw(target.getContext("2d"), { motionLevel: "full", now: 1 }, 0);
  assert.equal(target.calls.length, 0, "disposed rig does not paint");
  rig.dispose();
  assert.equal(rig.isDisposed(), true);
});

test("Live2D upload validation bounds file type and size", () => {
  assert.equal(validateLive2DFile(null).code, "missing_file");
  assert.equal(validateLive2DFile({ type: "image/gif", size: 10 }).code, "unsupported_type");
  assert.equal(validateLive2DFile({ type: "image/png", size: 0 }).code, "empty_file");
  assert.equal(validateLive2DFile({ type: "image/png", size: LIVE2D_MAX_BYTES + 1 }).code, "size_over_limit");
  for (const type of ["image/png", "image/jpeg", "image/webp"]) {
    assert.equal(validateLive2DFile({ type, size: 1024 }).ok, true, type);
  }
});

test("live2d is a saved look and photo look remains non-persistent", () => {
  assert.equal(savedPreset("live2d"), "live2d");
  assert.equal(savedPreset("photo"), "psyche");
  assert.equal(savedPreset("custom"), "custom");
});

test("Live2D upload source stays local and wires the custom dialog trigger", async () => {
  const { readFileSync } = await import("node:fs");
  const upload = readFileSync(new URL("../../web/avatar-preview/v4/live2d-upload.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(upload, /fetch\([^)]*\/api\/|\/api\/avatars|FormData/);
  assert.match(upload, /selfie_segmenter\.tflite/);
  assert.match(upload, /data-lw-consent/);
  assert.match(upload, /请先勾选授权确认/);
  const html = readFileSync(new URL("../../web/avatar-preview/v4/index.html", import.meta.url), "utf8");
  assert.match(html, /id="choose-live2d"/);
  assert.match(html, /id="remove-live2d"/);
  const avatar = readFileSync(new URL("../../web/avatar-preview/v4/avatar.mjs", import.meta.url), "utf8");
  assert.match(avatar, /bindLive2DUpload\(/);
  assert.match(avatar, /restoreLive2DRecord\(/);
  const portraits = readFileSync(new URL("../../web/avatar-preview/portraits.mjs", import.meta.url), "utf8");
  assert.match(portraits, /selected !== "live2d"/, "live2d draw bypasses static pose dedupe");
  const renderer = readFileSync(new URL("../../web/avatar-preview/v4/live2d.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(renderer, /\.ellipse\(/, "renderer must not paint replacement eye/mouth ellipses");
  assert.match(upload, /locateIllustrationFace\(/);
  assert.match(upload, /upperBodyBounds\(/);
  assert.match(upload, /calibrationError\(/);
  assert.match(renderer, /preparePatch\(/);
  assert.match(renderer, /articulate\(/);
});
