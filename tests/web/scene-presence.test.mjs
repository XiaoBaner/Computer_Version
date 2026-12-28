import assert from 'node:assert/strict';
import test from 'node:test';
import '../../web/avatar-preview/v4/scene-presence.js';

const light = () => globalThis.PsychePresence.create();
const defaults = {
  t: 1, dt: 1/60, lit: false, reduced: false, low: false,
  nx: 0, ny: 0, drive: 0, dew: 0, breath: 0
};

// Record world-space commands where the lamps are painted. No DOM and no
// shader emulation. Actual page hit testing and compositing run in Chrome.
function paint(effect, kind, options = {}) {
  const stack = [], log = [];
  const c = {
    globalAlpha: 1, globalCompositeOperation: 'source-over',
    save() { stack.push([this.globalAlpha, this.globalCompositeOperation]); },
    restore() {
      assert.ok(stack.length, 'unbalanced restore');
      [this.globalAlpha, this.globalCompositeOperation] = stack.pop();
    },
  };
  const methods = ['translate','rotate','scale','beginPath','closePath','moveTo','lineTo',
    'quadraticCurveTo','bezierCurveTo','fillRect','ellipse','roundRect','fill','clip','stroke'];
  for (const name of methods) {
    c[name] = (...args) => {
      assert.ok(args.flat().every(Number.isFinite), name);
      log.push([name, ...args]);
    };
  }
  for (const name of ['createRadialGradient','createLinearGradient']) {
    c[name] = (...args) => {
      assert.ok(args.every(Number.isFinite));
      log.push([name,...args]);
      return { addColorStop: (offset, color) => {
        assert.ok(offset >= 0 && offset <= 1);
        assert.doesNotMatch(color, /NaN|Infinity/);
      }};
    };
  }
  const level = effect.paint(c,kind,{...defaults,...options});
  assert.ok(level >= 0 && level <= 1);
  assert.equal(stack.length,0,'scene must restore the caller canvas');
  assert.equal(c.globalAlpha,1);
  assert.equal(c.globalCompositeOperation,'source-over');
  return { level, calls: name => log.filter(([method]) => method === name).map(([, ...args]) => args) };
}

test('the room lamp illuminates its clipped shade before casting light onto the base', () => {
  const lamp = light();
  const lit = paint(lamp,'room',{lit:true, reduced:true});
  assert.equal(lit.calls('clip').length,1);
  const [[left,top]] = lit.calls('moveTo');
  assert.ok(left >= 435 && left <= 446 && top >= 315 && top <= 326);
  const [fabric] = lit.calls('fillRect').filter(([, ,w,h]) => w > 90 && h > 35);
  assert.ok(fabric[0] < 489 && fabric[0]+fabric[2] > 489);
  assert.ok(fabric[1] < 345 && fabric[1]+fabric[3] > 345);
  assert.ok(lit.calls('translate').some(([x,y]) => x > 455 && x < 515 && y > 380 && y < 435));
  const dark = paint(lamp,'room',{reduced:true});
  assert.equal(dark.calls('fillRect').length,0);
  assert.equal(dark.calls('createRadialGradient').length,0);
});

for (const [scene, expected, xMin, xMax, yMin, yMax] of [
  ['lake',3,1320,1367,667,687],
  ['dian',8,1460,1565,512,554],
]) {
  test(scene + ' lights stay on measured window panes and vanish fully when switched off', () => {
    const model = light();
    const on = paint(model,scene,{lit:true, reduced:true, nx:.5, ny:-.6});
    assert.equal(on.level,1);
    const [[x,y]] = on.calls('translate');
    assert.ok(Math.abs(x + 4.2) < .001 && Math.abs(y - 3.15) < .001);
    const panes = on.calls('roundRect');
    assert.equal(panes.length,expected);
    for (const [l,t,w,h] of panes) {
      assert.ok(l >= xMin && l+w <= xMax && t >= yMin && t+h <= yMax);
    }
    const off = paint(model,scene,{reduced:true});
    assert.equal(off.level,0);
    assert.equal(off.calls('roundRect').length,0);
    assert.equal(off.calls('createRadialGradient').length,0);
  });
}

test('lamp easing is independent of refresh rate, fades out and does not leak across resets', () => {
  function run(fps) {
    const model = light();
    let previous = 0;
    for (let i=0; i<fps/5; i++) {
      const { level } = paint(model,'lake',{lit:true,dt:1/fps});
      assert.ok(level > previous);
      previous = level;
    }
    const after = paint(model,'lake',{dt:1/fps}).level;
    assert.ok(after > 0 && after < previous);
    model.reset();
    assert.equal(paint(model,'dian').level,0);
    return previous;
  }
  assert.ok(Math.abs(run(30)-run(120)) < 1e-6);
  const model = light();
  assert.ok(paint(model,'room',{lit:true,dt:100}).level < .7);
  for (let i=0; i<40; i++) paint(model,'room',{dt:1/20});
  assert.equal(paint(model,'room').level,0);
});

test('city, street, rain and night keep their own lighting with no duplicate bloom', () => {
  for (const kind of ['city','urban','rain','night']) {
    const scene = paint(light(),kind,{lit:true, reduced:true});
    assert.equal(scene.calls('fillRect').length,0);
    assert.equal(scene.calls('roundRect').length,0);
    assert.equal(scene.calls('createRadialGradient').length,0);
  }
});

test('low power reduces shafts while preserving daylight across all five landscape plates', () => {
  for (const kind of ['forest','hills','dawn','sunset','fog']) {
    const normal = paint(light(),kind,{lit:true});
    const low = paint(light(),kind,{lit:true,low:true});
    assert.ok(low.calls('fill').length > 0);
    assert.ok(low.calls('fill').length < normal.calls('fill').length);
  }
});

test('the mountain vehicle stays on the road and disappears at either end or in reduced motion', () => {
  const model = light();
  for (const drive of [0,1,2]) {
    assert.equal(paint(model,'hills',{drive}).calls('roundRect').length,0);
  }
  assert.equal(paint(model,'hills',{drive:.5,reduced:true}).calls('roundRect').length,0);
  const points = [.2,.5,.8].map(drive =>
    paint(model,'hills',{drive}).calls('translate').find(([x,y]) => x>1140 && x<1600 && y>720 && y<781));
  assert.ok(points.every(Boolean));
  for (let i=1; i<points.length; i++) {
    assert.ok(points[i][0]<points[i-1][0] && points[i][1]>points[i-1][1]);
  }
});

test('a rain glass tap expires and repeated taps cannot create an unbounded particle queue', () => {
  const model = light();
  for (let i=0; i<100; i++) model.drop(210+i,273,1);
  const active = paint(model,'rainy',{t:1.45});
  assert.equal(active.calls('ellipse').length,6*7);
  assert.equal(paint(model,'rainy',{t:5}).calls('ellipse').length,0);
  model.drop(310,274,6);
  assert.equal(paint(model,'rainy',{t:6.2,reduced:true}).calls('ellipse').length,0);
  assert.equal(paint(model,'rainy',{t:6.3}).calls('ellipse').length,0);
  model.drop(310,274,7);
  model.reset();
  assert.equal(paint(model,'rainy',{t:7.1}).calls('ellipse').length,0);
});

test('dew falls from the leaf while frost clears only during an active breath', () => {
  const model = light();
  const dew = age => paint(model,'fog',{dew:age}).calls('translate').at(-1);
  const start = dew(.11), falling = dew(.35);
  assert.ok(Math.abs(start[0]-falling[0])<5 && falling[1]>start[1]+90);
  for (const breath of [0,1,2]) assert.equal(paint(model,'snow',{breath}).calls('fillRect').length,0);
  assert.ok(paint(model,'snow',{breath:.5}).calls('fillRect').length>0);
});
