import test from "node:test";
import assert from "node:assert/strict";
import { createLiveLK } from "../runtime/live-lk.js";

const w = 256, h = 192;
const ids = [10,151,9,8,168,6,197,195,5,4,33,263,127,356,234,454,
  61,146,185,78,291,375,409,308,50,101,205,187,280,330,425,411];
const landmarks = [];
const xy = [[128,32],[128,44],[124,53],[130,60],[127,68],[130,77],[125,83],[127,88],
  [129,93],[127,98],[88,68],[168,68],[59,72],[197,72],[61,104],[195,104],
  [107,140],[111,144],[111,135],[114,140],[149,140],[145,144],[145,135],[142,140],
  [91,109],[90,116],[95,114],[98,109],[165,109],[166,116],[161,114],[158,109]];
ids.forEach((id,i) => { landmarks[id] = { x: xy[i][0]/w, y: xy[i][1]/h }; });

// Analytic texture evaluated at inverse coordinates. Landmarks deliberately
// remain stationary so using landmark differences could not pass these tests.
function frame({ dx=0, dy=0, turn=0, zoom=1, lift=0, outliers=false } = {}) {
  const data = new Uint8Array(w*h);
  const c = Math.cos(turn)/zoom, s = Math.sin(turn)/zoom;
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    const a = x-dx-128, b = y-dy-96;
    const u = c*a+s*b+128;
    let v = c*b-s*a+96;
    if (u>76 && u<180 && v>99 && Math.abs(u-128)>4) v += v>125 ? lift : lift*0.65;
    if (outliers && u>110 && u<150 && v<48) v += 4;
    data[y*w+x] = Math.round(125 + 33*Math.cos(u*0.35+v*0.12) +
      28*Math.sin(v*0.39-u*0.22) + 25*Math.sin(u*0.017*v) +
      22*Math.cos(v*0.06+u*0.18));
  }
  return { width:w, height:h, data };
}


function pair(options) {
  const flow = createLiveLK();
  assert.equal(flow.update(frame(), landmarks, 10, "good", false).diag.status, "warmup");
  const result = flow.update(frame(options), landmarks, 90, "good", false);
  assert.equal(result.diag.status, "tracking");
  assert.equal(result.lk.t_ms, 90);
  assert.equal(result.lk.mode, "fusion");
  return result;
}
const near = (a,b,tol) => assert.ok(Math.abs(a-b)<tol, `${a} vs ${b}`);

test("LK measures pixel motion independently of the landmark seed and compensates translation", () => {
  const { lk, diag } = pair({ dx:4, dy:3 });
  assert.equal(diag.total,32);
  assert.ok(diag.tracked >= 24 && diag.vectors.length >= 8);
  assert.ok(Number.isFinite(diag.cost_ms));
  near(diag.raw, 5/80, 0.002);
  assert.ok(diag.residual < 0.002);
  near(lk.mouth,0,0.002);
  near(lk.cheek,0,0.002);
  const p = diag.vectors[0];
  near(p.x,107/w,0.0001); near(p.y,140/h,0.0001);
  near(p.dx,4/w,0.001); near(p.dy,3/h,0.001);
  near(p.rx,0,0.001); near(p.ry,0,0.001);
});

test("pyramid tracks motion larger than patch radius, rejects bad matches", () => {
  const { diag } = pair({ dx:7, dy:-5 });
  near(diag.raw, Math.hypot(7,5)/80, 0.008);
  assert.ok(diag.residual < 0.009 && diag.tracked < diag.total);
});

test("robust similarity compensates rotation, zoom and minority anchor outliers", () => {
  for (const options of [{dx:2,dy:1,turn:0.025,zoom:1.02}, {dx:2,dy:3,outliers:true}]) {
    const { diag } = pair(options);
    assert.ok(diag.raw > 0.02);
    assert.ok(diag.residual < 0.004);
  }
});

test("bilateral mouth/cheek residuals are signed, upward positive, normalized by outer eye distance", () => {
  for (const lift of [3,-3]) {
    const { lk, diag } = pair({dx:1,dy:2,lift});
    near(lk.mouth, lift/80, 0.003);
    near(lk.cheek, lift*0.65/80, 0.003);
    assert.equal(diag.mouth,lk.mouth);
    assert.equal(diag.cheek,lk.cheek);
    assert.ok(diag.residual > 0.02);
  }
});

test("invalid captures, speech and poor quality break continuity and never emit flow", () => {
  const f = createLiveLK(), im = frame();
  const few = landmarks.slice();
  for (const id of ids.slice(0,10).concat(ids.slice(12,14))) few[id] = undefined;
  const small = landmarks.slice();
  small[263] = small[33];
  for (const [src, pts, quality, talk, status] of [
    [im,landmarks,"poor",false,"quality"], [im,landmarks,"good",true,"speaking"],
    [im,[],"good",false,"no_face"], [im,few,"good",false,"anchors"],
    [im,small,"good",false,"too_small"], [null,landmarks,"good",false,"unavailable"],
  ]) {
    const result = f.update(src,pts,40,quality,talk);
    assert.equal(result.lk,null);
    assert.equal(result.diag.status,status);
    assert.deepEqual(result.diag.vectors,[]);
    assert.equal(f.update(im,landmarks,60,"good",false).diag.status,"warmup");
  }
  for (const t of [1000,1000,900]) {
    const result = f.update(im,landmarks,t,"good",false);
    assert.equal(result.diag.status,"gap");
    assert.equal(result.lk,null);
  }
  f.reset();
  assert.equal(f.update(im,landmarks,1000,"good",false).diag.status,"warmup");
});

test("reject textureless patches and insufficient bilateral coverage", () => {
  for (const flat of [true,false]) {
    const f = createLiveLK(), im = frame();
    if (flat) im.data.fill(120);
    const points = landmarks.slice();
    if (!flat) for (const id of ids.slice(-4)) points[id] = undefined;
    f.update(im,points,0,"good",false);
    const { lk, diag } = f.update(im,points,40,"good",false);
    assert.equal(lk,null);
    assert.equal(diag.status,flat ? "texture" : "coverage");
    assert.equal(diag.mouth,null);
  }
});

test("canvas path scales to a bounded RGBA read, reuses the canvas, and never closes the input", () => {
  let draws = 0, creates = 0, t = 0;
  const source = { width:1280, height:720, close() { assert.fail("caller owns source"); } };
  const old = globalThis.OffscreenCanvas;
  try {
    globalThis.OffscreenCanvas = class {
      constructor() { creates++; }
      getContext() {
        return {
          canvas:this,
          drawImage(img,x,y,width,height) {
            assert.equal(img,source);
            assert.deepEqual([x,y,width,height],[0,0,320,180]);
            draws++;
          },
          getImageData() { return { data: new Uint8ClampedArray(320*180*4) }; }
        };
      }
    };
    const f = createLiveLK();
    for (const status of ["warmup","texture"]) {
      assert.equal(f.update(source,landmarks,t+=40,"good",false).diag.status,status);
    }
    assert.equal(draws,2); assert.equal(creates,1);
  } finally {
    if (old === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = old;
  }
});
