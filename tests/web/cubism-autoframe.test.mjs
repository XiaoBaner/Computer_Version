import test from 'node:test';
import assert from 'node:assert/strict';
import { rigCamera } from '../../web/avatar-preview/v4/cubism-portrait.mjs';

const groups = [{ Ids: ['Left', 'Right'] }, { Ids: ['Voice'] }];

// Off-centre model with independent eyes, a moving jaw, and a belt motif
// resembling a second face. As in Cubism, update mutates existing arrays.
function fixture({ mouthY = 224, jaw = true } = {}) {
  const parameters = {
    ids: ['Voice', 'Right', 'Tilt', 'Left'],
    values: Float32Array.of(-.25, .67, .12, .86),
    minimumValues: Float32Array.of(-1, 0, -30, 0),
    maximumValues: Float32Array.of(.5, 1, 30, 1),
  };
  const drawables = {
    vertexPositions: Array.from({ length: 7 }, () => new Float32Array(8)),
    opacities: Float32Array.of(1, 1, 1, 1, 0, 1, 1),
  };
  const raw = { parameters, drawables, canvasinfo: {
    CanvasWidth: 500, CanvasHeight: 1000, CanvasOriginX: 100, CanvasOriginY: 620, PixelsPerUnit: 128,
  } };
  const box = (index, x, y, w, h) => {
    const cx = (x-100)/128, cy = (620-y)/128, dx = w/256, dy = h/256;
    drawables.vertexPositions[index].set([cx-dx,cy-dy,cx+dx,cy-dy,cx+dx,cy+dy,cx-dx,cy+dy]);
  };
  const core = {
    getModel: () => raw,
    update() {
      const [voice,right,,left] = parameters.values;
      box(0, 176, 180, 28, 2+left*10);
      box(1, 240, 180, 28, 12);
      drawables.opacities[1] = right;
      box(2, 208, mouthY, 24, jaw ? 8+voice*6 : 8);
      box(3, 208, 200+30*voice, 215, 140); // broad head deformation
      box(4, 124, 640+40*left, 25, 10);    // invisible mesh
      box(5, 190, 640+.05*right, 26, 12);  // numerical noise
      box(6, 155, 666, 24, 14);
    },
  };
  core.update();
  const pixels = { width: 250, height: 500, data: new Uint8ClampedArray(250*500*4) };
  function stripe(y, x, n) {
    for (let i=0; i<n; i++) pixels.data[4*(y*250+x+i)+3]=255;
  }
  stripe(8, 100, 1); // single stray pixel above the hair
  stripe(26, 95, 18);
  stripe(320, 56, 12);
  stripe(320, 89, 12);
  stripe(333, 72, 12);
  return { core, raw, pixels };
}

test('off-centre framing follows deforming eyes and jaw, ignoring clothing and sparse pixels', () => {
  const { core, pixels } = fixture();
  const frame = rigCamera(core, groups, pixels);
  assert.ok(Math.abs(frame.centerX - 208/500) < .001);
  assert.ok(frame.top >= 0 && frame.top < 52/1000, 'include the hair with headroom');
  assert.ok(frame.visibleHeight > .40 && frame.top + frame.visibleHeight < .63,
    'show the upper body without the belt');
  const noBelt = structuredClone(pixels);
  noBelt.data.fill(0, 4*250*300);
  assert.deepEqual(rigCamera(core, groups, noBelt), frame);
});

test('each eye and lip parameter is isolated and the original pose and meshes are restored', () => {
  const { core, raw } = fixture();
  const before = structuredClone(raw);
  const samples = [];
  const refresh = core.update;
  core.update = () => { samples.push(raw.parameters.values.slice()); refresh(); };
  assert.ok(rigCamera(core, groups));
  assert.deepEqual(raw, before);
  for (const values of samples) {
    assert.ok(values.filter((v,i) => v !== before.parameters.values[i]).length <= 1);
    assert.equal(values[2], before.parameters.values[2]);
  }
  for (const i of [0, 1, 3]) {
    for (const end of ['minimumValues','maximumValues']) {
      assert.ok(samples.some(values => values[i] === raw.parameters[end][i]));
    }
  }
});

test('missing eye or lip channels return null for image-based fallback without mutating the model', () => {
  for (const absent of ['Left', 'Right', 'Voice']) {
    const { core, raw, pixels } = fixture();
    raw.parameters.ids[raw.parameters.ids.indexOf(absent)] = 'Unknown';
    core.update = () => assert.fail('cannot probe a missing channel');
    assert.equal(rigCamera(core, groups, pixels), null);
  }
});

test('stationary or anatomically inconsistent mouth falls back with the pose intact', () => {
  for (const config of [{jaw:false}, {mouthY:130}, {mouthY:666}]) {
    const { core, raw, pixels } = fixture(config);
    const before = structuredClone(raw);
    assert.equal(rigCamera(core, groups, pixels), null);
    assert.deepEqual(raw, before);
  }
});
