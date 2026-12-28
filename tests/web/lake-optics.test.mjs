import assert from 'node:assert/strict';
import test from 'node:test';
import '../../web/avatar-preview/v4/lake-optics.js';

const optics = globalThis.PsycheLake;
const centre = { nx: 0, ny: 0 };
function tick(water, name, ms, options = {}) {
  const { still = false, low = false, lamp = false, mouse = centre, mobile = false, boat } = options;
  water.frame(name, ms / 1000, ms, still, low, lamp, mouse, mobile, boat);
}
function uniforms(water) {
  const state = {};
  const gl = {
    getUniformLocation: (_, key) => key,
    uniform4f: (key, ...values) => { state[key] = values; },
    uniform4fv: (key, array) => { state[key] = Array.from(array); },
  };
  water.bind(gl, {});
  return state;
}

test('shorelines exclude mountains, forest, dock, branches, moored ship and barrier', () => {
  const w = optics.create();
  tick(w, 'lake', 0);
  for (const [x, y] of [[270, 589], [318, 683], [1090, 775], [1302, 775], [87, 807], [204, 868]]) {
    assert.equal(w.tap(x, y, 0), false, [x, y].join(','));
  }
  assert.equal(w.tap(310, 752, 0), true);
  tick(w, 'dian', 100);
  assert.equal(w.tap(45, 585, 100), false);
  assert.equal(w.tap(1510, 549, 100), false);
  assert.equal(w.tap(190, 676, 100), true);
  assert.equal(w.tap(1141, 700, 100), true);
  tick(w, 'forest', 200);
  assert.equal(w.tap(315, 740, 200), false);
  assert.deepEqual(uniforms(w).uWater, [0, 0, 1, 0]);
});

test('the active wave remains on its original photo point under desktop parallax and mobile cover', () => {
  for (const mobile of [false, true]) {
    const w = optics.create(), mouse = { nx: -.55, ny: .71 };
    const x = 318, y = 757;
    tick(w, 'lake', 0, { mouse, mobile });
    assert.equal(w.tap(x, y, 0), true);
    tick(w, 'lake', 500, { mobile });
    const [px, py] = uniforms(w)['uWake[0]'];
    assert.ok(Math.abs((mobile ? px : (px-800-mouse.nx*8)*1.05+800)-x) < .001);
    assert.ok(Math.abs((mobile ? py : (py-450-mouse.ny*5)*1.05+450)-y) < .001);
  }
});

test('waves are bounded, time-based, expire and reset on scene changes', () => {
  const w = optics.create();
  tick(w, 'dian', 0);
  for (let i = 0; i < 500; i++) w.tap(315, 721, 0);
  tick(w, 'dian', 1125, { low: true, lamp: true });
  let state = uniforms(w);
  assert.deepEqual(state.uWater, [2, 3, 0, 1]);
  assert.equal(state['uWake[0]'].length, 12);
  assert.equal(state['uWake[0]'][2], .5);
  tick(w, 'dian', 2250);
  assert.deepEqual(uniforms(w).uWater, [2, 0, 1, 0]);
  w.tap(315, 721, 2255);
  tick(w, 'lake', 2260, { lamp: true });
  assert.deepEqual(uniforms(w).uWater, [1, 0, 1, 0]);
});

test('the boat and its reflection rock together with a finite wake, respecting reduced motion', () => {
  const w = optics.create(), art = { style: {} };
  const reflection = { setAttribute: (key, value) => { reflection[key] = value; } };
  const boat = { querySelector: selector => selector === '.obj-art' ? art : reflection };
  const svg = optics.boatArt();
  assert.equal((svg.match(/<use href="#dinghy-hull"/g) || []).length, 2);
  tick(w, 'lake', 100, { boat });
  const neutral = art.style.transform;
  w.nudge(100);
  w.nudge(110);
  tick(w, 'lake', 300, { boat });
  assert.notEqual(art.style.transform, neutral);
  const [a, b, c, d, x, y] = reflection.transform.slice(7,-1).split(' ').map(Number);
  assert.ok(Math.abs(70*a + 45*c + x - 70) < .01);
  assert.ok(Math.abs(70*b + 45*d + y - 45) < .01);
  const roll = Number(art.style.transform.match(/rotate\(([-.\d]+)deg/)[1]);
  assert.ok(b * roll < 0);
  const state = uniforms(w);
  assert.equal(state.uWater[1], 2);
  for (const index of [1,5]) {
    const y = (state['uWake[0]'][index]-450)*1.05+450;
    assert.ok(y >= 716 && y < 728);
  }
  tick(w, 'lake', 400, { boat, still: true });
  w.nudge(1200);
  assert.equal(w.tap(303, 735, 1200), true);
  assert.equal(art.style.transform, 'none');
  assert.equal(uniforms(w).uWater[1], 0);
});

test('Canvas fallback clips before drawing and yields to WebGL without duplicating highlights', () => {
  const calls = [];
  const ctx = new Proxy({}, { get: (_, method) => (...args) => calls.push([method, ...args]) });
  const w = optics.create();
  tick(w, 'dian', 0);
  w.tap(311, 689, 0);
  tick(w, 'dian', 300, { lamp: true });
  w.draw(ctx, true);
  assert.equal(calls.length, 0);
  w.draw(ctx, false);
  const methods = calls.map(c => c[0]);
  assert.ok(methods.indexOf('clip') > 0);
  assert.ok(methods.indexOf('clip') < methods.indexOf('stroke'));
  assert.equal(methods.at(-1), 'restore');
  assert.ok(methods.includes('fillRect'));
  for (const arc of calls.filter(c => c[0] === 'ellipse')) assert.ok(arc.at(-1)-arc.at(-2) < Math.PI);
});
