import assert from "node:assert/strict";
import { test } from "node:test";
import { createPortrait, expressionTargets, mouthTargets } from "../../web/avatar-preview/portrait-rig.mjs";
import { mouthGap } from "../../web/avatar-preview/portraits.mjs";
import { anchorsFromLandmarks, createCalibratedPortrait } from "../../web/avatar-preview/v4/photo-calibrate.mjs";
import { expressionCue } from "../../web/avatar-preview/v4/face-performance.mjs";

test("photo mesh preserves distinct strong vowels instead of flattening against the limit", () => {
  const poses=[.75,.78,.81,.84].map(level=>mouthTargets({mouth:"wide",mouthTone:.23,jawLevel:level},level));
  for(let i=1;i<poses.length;i++) {
    assert.ok(poses[i].gap>poses[i-1].gap && poses[i].gap<=1);
    assert.ok(poses[i].jaw>poses[i-1].jaw && poses[i].jaw<=1);
  }
});

test("zero-aperture M/B/P keeps its lip press through the real meter gate", () => {
  const pose = { state: "speaking", mouth: "pressed", mouthLevel: .12, jawLevel: .05 };
  const opening = mouthGap(pose);
  assert.equal(opening, 0);
  assert.deepEqual(mouthTargets(pose, opening), { gap: 0, width: .82, jaw: 0 });
  assert.deepEqual(mouthTargets({ ...pose, state: "interrupted" }, opening), { gap: 0, width: 1, jaw: 0 });
});

test("photo brows keep sentence affect and speech accent without unlocking pointer tracking", () => {
  const input = {
    state: "speaking", eyeExpression: "neutral", expression: "concern",
    affect: expressionCue("concern"), eyeOpen: .35, mouth: "wide",
  };
  const base = expressionTargets(input);
  assert.equal(base.knit, 1);
  assert.equal(base.blink, .65);
  assert.ok(base.smile < 0);
  assert.equal(base.gazeX, 0);
  const strong = { ...input, affect: { ...input.affect, accent: 1 } };
  assert.ok(expressionTargets(strong).lift > base.lift);
  assert.equal(expressionTargets({ ...strong, motionLevel: "off" }).lift, base.lift);
  for (const state of ["interrupted", "closing", "closed", "ended"]) {
    const stopped = { ...strong, state, mouth: "round", jawLevel: 1 };
    assert.deepEqual(mouthTargets(stopped, 1), { gap: 0, width: 1, jaw: 0 });
    const target = expressionTargets(stopped);
    assert.equal(target.round, 0);
    assert.equal(target.lift, 0);
    assert.equal(target.smile, 0);
  }
});

test("calibrated portrait uses pupil centers and levels tilted eyes before positioning off-center lips", () => {
  const points = Array.from({ length: 468 }, () => [0, 0, 0]);
  for (const [id, x, y] of [[159, 300, 330], [145, 300, 370], [386, 700, 430],
    [374, 700, 470], [13, 460, 650], [14, 460, 670], [152, 400, 830]]) {
    points[id] = [x, y, 0];
  }
  const anchors = anchorsFromLandmarks(points, 1000, 1000);
  assert.deepEqual(anchors.leftEye, { x: .3, y: .35 });
  assert.deepEqual(anchors.rightEye, { x: .7, y: .45 });
  const rig = createCalibratedPortrait({ width: 1000, height: 1000 }, anchors, { width: 1000, height: 1200 });
  const factor = 260 / (400 ** 2 + 100 ** 2);
  assert.ok(Math.abs(rig.mouthDst.x - (500 + (400 * -40 + 100 * 260) * factor)) < 1e-6);
  assert.ok(Math.abs(rig.mouthDst.y - (468 + (400 * 260 - 100 * -40) * factor)) < 1e-6);
  assert.ok(rig.chinDst.y > rig.mouthDst.y);
  rig.dispose();
  assert.equal(rig.renderPreview({}), false);
});

test("photo preview sends the same gap to the lip vertices and shader as the live viseme", t => {
  // Inspect geometry and the shader uniform before rasterization, without a GPU.
  let gap, vertices;
  const gl = new Proxy({
    getShaderParameter: () => true, getProgramParameter: () => true,
    isContextLost: () => false,
    uniform1f: (_, value) => { gap = value; },
    bufferData: (_, data) => { if (data instanceof Float32Array) vertices = data.slice(); },
  }, { get: (gl, name) => gl[name] ?? (() => {}) });
  const original = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => gl, addEventListener() {} }) };
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  const points = Array.from({ length: 468 }, () => [50, 50, 0]);
  for (const [id, x, y] of [[234, 10, 45], [454, 90, 45], [33, 28, 40], [263, 72, 40],
    [61, 34, 68], [291, 66, 68], [13, 50, 67], [14, 50, 69]]) {
    points[id] = [x, y, 0];
  }
  const source = { width: 100, height: 100, getContext: () => ({
    getImageData: () => ({ data: new Uint8ClampedArray(40000).fill(255) }),
  }) };
  const rig = createPortrait(source, points, { FACE_LANDMARKS_TESSELATION: [], FACE_LANDMARKS_FACE_OVAL: [] });
  const context = { canvas: { width: 1086, height: 1448 }, clearRect() {}, drawImage() {} };
  const measure = pose => {
    rig.renderPreview(context, pose, .85);
    assert.equal(gap, mouthTargets(pose, .85).gap);
    return vertices[14 * 7 + 1] - vertices[13 * 7 + 1];
  };
  const closed = measure({ mouth: "closed" });
  assert.equal(measure({ mouth: "pressed" }), closed);
  assert.equal(measure({ mouth: "wide", state: "interrupted" }), closed);
  assert.ok(measure({ mouth: "wide" }) > measure({ mouth: "slightly_open" }));
  assert.ok(measure({ mouth: "round" }) > closed);
});
