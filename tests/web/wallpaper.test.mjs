import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const root = new URL('../../web/avatar-preview/v4/', import.meta.url);
const source = readFileSync(new URL('wallpaper.js', root), 'utf8');
function setup(saveData = false) {
  const window = {}, ticks = new Map();
  vm.runInNewContext(source, {
    window, navigator: { connection: { saveData } },
    setTimeout(fn) { ticks.set(fn, fn); return fn; }, clearTimeout(fn) { ticks.delete(fn); },
  });
  const tick = () => { const f = ticks.keys().next().value; ticks.delete(f); return f?.(); };
  return { ...window.PsycheWallpaper, ticks, tick };
}
const base = { naturalWidth: 2560, naturalHeight: 1707 };

test('cover pixels include the pan margin and obey source and GPU limits', () => {
  const { raster } = setup();
  const display = { width: 3840, height: 2160 };
  const lake = { naturalWidth: 4096, naturalHeight: 2731 };
  assert.equal(raster(display, 1, lake, 256) * 16, 4032);
  assert.equal(raster({ width: 1920, height: 1080 }, 2, lake, 256) * 16, 4032);
  assert.equal(raster(display, 1, base, 256) * 16, 2560);
  assert.equal(raster(display, 1, lake, 128) * 16, 2048);
});

test('all published detail plates use local paths and matching content hashes', () => {
  for (const item of Object.values(setup().plates)) {
    assert.match(item.url, /^(assets\/uhd\/\w+\.[a-f0-9]{8}|\.\.\/photos\/dian)\.jpg$/);
    const bytes = readFileSync(new URL(item.url, root));
    assert.equal(bytes.readUInt16BE(), 0xffd8);
    if (item.url.startsWith('assets/'))
      assert.equal(createHash('sha256').update(bytes).digest('hex').slice(0, 8), item.url.split('.')[1]);
  }
});

test('save-data, narrow first paint and stale decode never replace the current scene', async () => {
  const lite = setup(true);
  lite.refiner({ dataset: {} }).select('lake', base, 3840);
  assert.equal(lite.ticks.size, 0);
  const { refiner, tick, ticks } = setup();
  const stage = { dataset: {} }, shown = [];
  let resolve;
  const job = refiner(stage, img => shown.push(img.src), () => ({
    naturalWidth: 4096, naturalHeight: 2731,
    decode: () => new Promise(done => { resolve = done; }),
  }));
  job.select('lake', base, 1152);
  assert.equal(ticks.size, 0);
  job.refine(1920);
  job.refine(2560);
  assert.equal(ticks.size, 1);
  const pending = tick();
  job.select('snow', base, 1920);
  resolve(); await pending;
  assert.equal(stage.dataset.plate, 'base');
  assert.deepEqual(shown, []);
  job.select('lake', base, 1920);
  const latest = tick(); resolve(); await latest;
  assert.equal(shown.length, 1);
  assert.equal(stage.dataset.imageWidth, '4096');
});

test('a missing or malformed optional plate leaves the working base image visible', async () => {
  const { refiner, tick } = setup();
  for (const fail of [false, true]) {
    const stage = { dataset: {} };
    let calls = 0;
    const job = refiner(stage, () => calls++, () => ({
      naturalWidth: 1, naturalHeight: 1, async decode() { if (fail) throw new Error('unavailable'); },
    }));
    job.select('lake', base, 1920); await tick();
    assert.equal(stage.dataset.plate, 'fallback');
    assert.equal(stage.dataset.imageWidth, '2560');
    assert.equal(calls, 0);
  }
});
