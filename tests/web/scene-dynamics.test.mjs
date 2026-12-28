import assert from 'node:assert/strict';
import test from 'node:test';
import '../../web/avatar-preview/v4/scene-dynamics.js';

const weather = () => globalThis.PsycheDynamics.create(1600, 900);
const noop = () => {};
function drawing() {
  const lines = [], gradients = [], scales = [];
  return {
    lines, gradients, scales, save: noop, restore: noop, translate: noop, rotate: noop,
    beginPath: noop, fillRect: noop, arc: noop, stroke: noop, fill: noop, ellipse: noop,
    quadraticCurveTo: noop, drawImage: noop, createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: (...p) => { gradients.push(p); return { addColorStop: noop }; },
    moveTo: (...p) => lines.push(p), lineTo: (...p) => lines.push(p), scale: (...p) => scales.push(p),
  };
}
const bank = scale => ({ x: 20, y: 200, sc: scale, ph: .24, a: .4, v: 54 });
const sp = { width: 760, height: 240 };

test('clouds have depth, a bounded gust and consistent motion across refresh rates', () => {
  function run(fps, scale, gust) {
    const flow = weather(), c = bank(scale), ctx = drawing();
    if (gust) flow.stir();
    for (let i = 0; i < fps * 4; i++) {
      flow.step(1 / fps, false);
      if (gust === 'repeat' && i < fps * 3) flow.stir();
      flow.cloud(ctx, c, sp, 1, 1);
    }
    return c.x;
  }
  const x = run(60, 1.2);
  assert.ok(Math.abs(x - run(144, 1.2)) < .4);
  assert.ok(run(60, 1.4) > x);
  assert.ok(run(60, 1.2, true) > x);
  assert.equal(run(60, 1.2, true), run(60, 1.2, 'repeat'));
});

test('negative mist at x=0 traverses the visible edge continuously and wraps past its entire radius', () => {
  const flow = weather(), ctx = drawing();
  const b = { x: 0, y: .4, r: 460, v: -.005, a: .09 };
  let last = 0, wraps = 0;
  for (let i = 0; i < 1800; i++) {
    flow.step(.05, false);
    flow.mist(ctx, [b], '231,242,244');
    const [x] = ctx.gradients.at(-1);
    if (Math.abs(x - last) > 1) {
      assert.ok(last < -459 && x > 2059);
      wraps++;
    }
    last = x;
  }
  assert.equal(wraps, 1);
});

test('the projected rain trail is parallel to the actual motion of the droplet', () => {
  const flow = weather(), ctx = drawing();
  const d = { x: 600, y: 240, speed: 680, len: 30, drift: -70, a: .12 };
  flow.step(.016, false);
  flow.rain(ctx, [d], false);
  const [[x, y], [hx, hy]] = ctx.lines;
  assert.ok(hx < x && hy > y);
  assert.ok(Math.abs((hx - x) * (hy - 240) - (hy - y) * (hx - 600)) < 1e-8);
});

test('near snow settles faster at equal drift; forest leaves visibly roll about their stems', () => {
  const flow = weather(), ctx = drawing();
  const snow = [1, 2.8].map(r => ({ x: 500, y: 300, speed: 34, r, drift: 0, ph: 0 }));
  const leaf = { x: 200, y: 10, vx: 1, vy: 22, ph: 1, r: 4, rot: 0, vr: 1, col: '190,182,90' };
  for (let i = 0; i < 120; i++) {
    flow.step(1 / 60, false);
    flow.snow(ctx, snow);
    flow.leaves(ctx, [leaf]);
  }
  assert.ok(snow[1].y > snow[0].y);
  assert.ok(leaf.y > 30 && leaf.y < 54);
  const rolls = ctx.scales.map(([x,y]) => y/x);
  assert.ok(Math.min(...rolls) < .2 && Math.max(...rolls) > .8);
});

test('reduced motion pauses the weather only and discards the background time gap', () => {
  const flow = weather(), ctx = drawing();
  const c = bank(1.32), d = { x: 50, y: 300, a: .14, drift: -32, speed: 900, len: 15 };
  const expected = [c.x, d.x, d.y];
  for (let i = 0; i < 20; i++) {
    flow.step(.05, true);
    flow.cloud(ctx, c, sp, 1, 1);
    flow.rain(ctx, [d], true);
  }
  assert.deepEqual([c.x, d.x, d.y], expected);
  assert.deepEqual(flow.step(600, false), { t: .05, dt: .05 });
});
