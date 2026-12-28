import assert from 'node:assert/strict';
import test from 'node:test';
import { locateIllustrationFace } from '../../web/avatar-preview/v4/illustration-landmarks.mjs';
function portrait(width, height, faces, transparent = false) {
  const data = new Uint8ClampedArray(4 * width * height);
  if (!transparent) data.fill(255);
  for (const [cx, cy, span, tilt, missing] of faces) {
    const cos = Math.cos(tilt), sin = Math.sin(tilt);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const u = ((x - cx)*cos + (y - cy)*sin) / span;
      const v = ((y - cy)*cos - (x - cx)*sin) / span;
      if (u*u + (v-.06)**2 > 1) continue;
      let rgb = [245,217,201];
      if (missing !== 'mouth' && (u/.17)**2 + ((v-.61)/.095)**2 < 1) rgb = [190,87,101];
      if (!(u < 0 && missing === 'eye') && ((Math.abs(u)-.5)/.16)**2 + (v/.16)**2 < 1)
        rgb = [45,52,90];
      data.set([...rgb,255], (y*width+x)*4);
    }
  }
  return {width,height,data};
}

test('landmarks track face displacement, tilt and scale in source coordinates', () => {
  for (const [width,height,cx,cy,span,tilt,transparent] of [
    [360,600,147,110,49,0,false],
    [550,400,287,174,121,.29,true],
    [400,300,111,189,56,-.43,true],
    [400,300,251,133,46,.09,false],
  ]) {
    const image = portrait(width,height,[[cx,cy,span,tilt]],transparent);
    const before = image.data.slice();
    const found = locateIllustrationFace(image);
    assert.ok(found?.confidence >= .65 && found.confidence <= 1);
    for (const [name,u,v] of [['leftEye',-.5,0], ['rightEye',.5,0], ['mouth',0,.61]]) {
      const x = cx + span * (u*Math.cos(tilt) - v*Math.sin(tilt));
      const y = cy + span * (u*Math.sin(tilt) + v*Math.cos(tilt));
      const p = found.anchors[name];
      assert.ok(Math.hypot(p.x*width-x,p.y*height-y) < .1*span, name);
    }
    assert.deepEqual(image.data,before);
  }
});

test('missing features, ambiguous faces and invalid images require manual calibration', () => {
  for (const input of [
    undefined, {width:128,height:128,data:new Uint8ClampedArray(16)},
    portrait(420,700,[]),
    portrait(420,700,[],true),
    portrait(320,320,[[144,142,62,.03,'mouth']]),
    portrait(320,320,[[144,142,62,0,'eye']]),
    portrait(440,200,[[125,115,41,.1],[332,105,45,-.06]]),
  ]) assert.equal(locateIllustrationFace(input),null);
});

import { modelCamera } from '../../web/avatar-preview/v4/cubism-portrait.mjs';

test("offscreen model camera uses the measured face, not a fixed center and zoom", () => {
  const camera=modelCamera(portrait(500,980,[[211,233,62,.11]],true));
  assert.ok(Math.abs(camera.centerX-211/500)<.02);
  assert.ok(camera.top>0 && camera.top<.12);
  assert.ok(camera.visibleHeight>.45 && camera.visibleHeight<.61);
  assert.equal(modelCamera(portrait(500,980,[],true)),null);
});
