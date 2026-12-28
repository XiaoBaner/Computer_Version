import test from 'node:test';
import assert from 'node:assert/strict';
import { illustrationMatte } from '../../web/avatar-preview/v4/illustration-matte.mjs';

function plate(color, w = 100, h = 140) {
  const data = new Uint8ClampedArray(w * h * 4);
  function fill(x, y, width, height, rgba) {
    for (let j = y; j < y+height; j++) {
      for (let i = x; i < x+width; i++) data.set(rgba, (j*w+i)*4);
    }
  }
  fill(0, 0, w, h, color);
  return { width: w, height: h, data, fill };
}
const white = [255, 255, 255, 255];
const ink = [25, 25, 25, 255];
const alpha = (result, x, y) => result.data[(y * 100 + x) * 4 + 3];

test('preserves authored transparency byte for byte, without sharing a mutable buffer', () => {
  const image = plate([0, 0, 0, 0]);
  image.fill(30, 20, 40, 90, white);
  image.fill(29, 20, 1, 90, [240, 236, 212, 108]);
  const result = illustrationMatte(image);
  assert.equal(result.method, 'alpha');
  assert.deepEqual(result.data, image.data);
  assert.notEqual(result.data, image.data);
});

test('separates a scan border, a hair gap and the interior white costume from a white plate', () => {
  const image = plate(white);
  image.fill(0, 0, 1, 140, ink);
  image.fill(99, 0, 1, 140, ink);
  image.fill(0, 139, 100, 1, ink);
  image.fill(15, 20, 70, 90, ink);
  image.fill(17, 32, 7, 22, white);
  image.fill(34, 53, 30, 52, white);
  image.fill(14, 30, 1, 40, [140, 140, 140, 255]);
  const copy = image.data.slice();
  const result = illustrationMatte(image);
  assert.equal(result.method, 'solid');
  assert.deepEqual(image.data, copy);
  for (const [x, y] of [[0, 0], [99, 50], [37, 139], [20, 47], [90, 110]]) {
    assert.equal(alpha(result, x, y), 0);
  }
  assert.equal(alpha(result, 43, 65), 255);
  assert.equal(alpha(result, 15, 50), 255);
  assert.ok(Math.abs(alpha(result, 14, 50) - 128) <= 1);
  assert.ok(Math.abs(result.data[(50*100+14)*4] - 25) <= 1);
});

test('removes a non-white background even when the subject touches the lower edge', () => {
  const image = plate([217, 240, 177, 255]);
  image.fill(34, 45, 32, 95, ink);
  const result = illustrationMatte(image);
  assert.equal(result.method, 'solid');
  assert.equal(alpha(result, 70, 70), 0);
  assert.equal(alpha(result, 50, 139), 255);
});

test('declines mixed backgrounds, empty images and invalid buffers', () => {
  const stripes = plate(white);
  for (let i = 0; i < 140; i+=2) stripes.fill(0, i, 100, 1, ink);
  for (const image of [stripes, plate(white), plate([0, 0, 0, 0]), null, { width: 570, height: 332, data: [] }]) {
    assert.equal(illustrationMatte(image), null);
  }
});
