import assert from "node:assert/strict";
import { test } from "node:test";
import { createPortrait } from "../../web/avatar-preview/portrait-rig.mjs";
import { stageFraming } from "../../web/avatar-preview/portraits.mjs";

// Capture actual vertex streams sent to WebGL, including the moving UVs.
// Deliberately use tilted eyes with different x and z on the upper/lower rims.
function photoFixture(t, { crown = 0, eyeY = 41, lipY = 69 } = {}) {
  const points = Array.from({ length: 468 }, () => [50, 50, 0]);
  for (const [id, x, y, z = 0] of [
    [234, 10, 45], [454, 90, 45], [61, 34, 69], [291, 66, 69],
    [33, 17, eyeY - 2], [133, 41, eyeY], [362, 59, eyeY], [263, 83, eyeY + 2],
    [13, 50, lipY - 1], [14, 50, lipY + 1],
    [159, 29, 36, 2], [145, 29.4, 44, -1],
    [386, 71, 38, 3], [374, 70.6, 46, 1],
  ]) points[id] = [x, y, z];
  let vertices, pending, blink, camera;
  const gl = new Proxy({
    isContextLost: () => false, getProgramParameter: () => true, getShaderParameter: () => true,
    getUniformLocation: (_, name) => name,
    uniform1f(name, value) { if (name === "blink") blink = value; },
    uniform3f(name, size, y) { if (name === "frame") camera = { size, y }; },
    bufferData(_, data) { if (data instanceof Float32Array) vertices = data.slice(); },
  }, { get: (context, key) => context[key] ?? (() => {}) });
  const old = new Map();
  for (const [name, value] of Object.entries({
    document: { createElement: () => ({ getContext: () => gl, addEventListener() {} }) },
    requestAnimationFrame: fn => { pending = fn; return 1; }, cancelAnimationFrame: () => { pending = null; },
  })) {
    old.set(name, globalThis[name]);
    globalThis[name] = value;
  }
  t.after(() => {
    for (const [name, value] of old) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  const source = { width: 100, height: 100, getContext: () => ({
    getImageData: () => ({ data: new Uint8ClampedArray(40000).fill(255, crown * 400) }),
  }) };
  const rig = createPortrait(source, points, { FACE_LANDMARKS_TESSELATION: [], FACE_LANDMARKS_FACE_OVAL: [] });
  const context = { canvas: { width: 1086, height: 1448 }, clearRect() {}, drawImage() {} };
  const pose = { state: "speaking", affect: { smile: 0 }, eyelid: "open", gazeX: 0, gazeY: 0 };
  return {
    rig, camera: () => camera,
    preview(eyeOpen) {
      rig.renderPreview(context, { ...pose, eyeOpen });
      const data = vertices;
      return id => Array.from(data.slice(id * 7, id * 7 + 7));
    },
    live(eyeOpen, time) {
      rig.draw(context, { ...pose, eyeOpen }, 0);
      if (time != null) pending(time);
      return blink;
    },
  };
}

for (const crop of [
  { crown: 0, eyeY: 48, lipY: 76 },
  { crown: 8, eyeY: 64, lipY: 92 },
  { crown: 3, eyeY: 40, lipY: 71 },
]) test("V4 projects measured photo crown and actual lip vertices for crop " + JSON.stringify(crop), t => {
  const { rig, preview, camera } = photoFixture(t, crop);
  const vertex = preview(1);
  const { size, y } = camera();
  const crown = (y + size * (crop.crown - crop.eyeY) / 80) / 1448;
  const lip = (y + size * vertex(13)[1]) / 1448;
  assert.ok(Object.isFrozen(rig.projection));
  assert.ok(Math.abs(rig.projection.crown - crown) < 1e-6);
  assert.ok(Math.abs(rig.projection.lip - lip) < 1e-6);
  for (const [zoom, desired] of [[0, 35.6], [72, 41], [100, 47]]) {
    const frame = stageFraming("photo", zoom, rig);
    assert.ok(Math.abs(frame.top + frame.height * crown - 10) < 1e-4);
    assert.ok(Math.abs(frame.top + frame.height * lip - desired) < 1e-4);
    assert.ok(frame.fadeStart > lip * 100 && frame.fadeStart < frame.fadeEnd);
    assert.ok(frame.top + frame.height * frame.fadeEnd / 100 < 100);
  }
});

test("the V4 camera preserves crown and lip alignment across the three real portraits", () => {
  for (const [base, crown, lip] of [["psyche",75,515], ["lin",10,387], ["tang",17,466]]) {
    const mid = stageFraming(base, 72);
    assert.ok(stageFraming(base, 0).height < mid.height && mid.height < stageFraming(base, 100).height);
    assert.ok(Math.abs(mid.top + mid.height * crown / 1448 - 10) < 1e-4);
    assert.ok(Math.abs(mid.top + mid.height * lip / 1448 - 41) < 1e-4);
    assert.equal(mid.fadeStart, undefined);
  }
});

test("photo eyelids occlude the iris, keep corners fixed and close in all three axes", t => {
  const { preview } = photoFixture(t);
  const open = preview(1), half = preview(.5), closed = preview(0);
  for (const id of [33, 133, 362, 263]) assert.deepEqual(open(id), closed(id));
  for (const [upper, lower, nasal] of [[159, 145, 1], [386, 374, -1]]) {
    assert.deepEqual(closed(upper).slice(0, 3), closed(lower).slice(0, 3));
    assert.ok(closed(upper)[1] - open(upper)[1] > open(lower)[1] - closed(lower)[1]);
    assert.ok((closed(lower)[0] - open(lower)[0]) * nasal > 0);
    assert.ok(half(upper)[1] < half(lower)[1]);
  }
  // The center column of each independent three-row aperture. A partial blink
  // must expose a smaller area of texture, with no vertical squeeze.
  for (const top of [468 + 4 * 3, 468 + 9 * 3 + 4 * 3]) {
    const gap = (frame, field) => frame(top + 2)[field] - frame(top)[field];
    const aperture = gap(half, 1) / gap(open, 1);
    const sampled = gap(half, 4) / gap(open, 4);
    assert.ok(Math.abs(aperture - .5) < 1e-5);
    assert.ok(Math.abs(sampled - aperture) < 1e-5);
    assert.equal(gap(closed, 1), 0);
    assert.ok(Math.abs(gap(closed, 4)) < 1e-6);
    assert.deepEqual(preview(1)(top), open(top), "reopening must not accumulate UV shifts");
  }
});

test("continuous photo blink progress bypasses secondary smoothing and the startup blink", t => {
  const { live } = photoFixture(t);
  const now = performance.now();
  assert.equal(live(1), 0);
  assert.equal(live(.6, now + 16), .4);
  assert.equal(live(0, now + 32), 1);
  assert.equal(live(1, now + 48), 0);
  assert.equal(live(1, now + 610), 0);
});
