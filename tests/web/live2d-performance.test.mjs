import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePatch } from '../../web/avatar-preview/v4/illustration-features.mjs';

const w = 105, h = 95, span = 110;
function fixture(kind, colour) {
  const src = new Uint8ClampedArray(w*h*4);
  for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
    const pigment = colour(x-52,y-47) || [249,223,202];
    src.set([...pigment,255],4*(y*w+x));
  }
  return { src, patch:preparePatch(src,w,h,{span,cos:1,sin:0},kind) };
}
const at = (x,y) => 4*((y+47)*w+x+52);

test('off-centre tall eyes close without leaving iris pigment or hiding the brow', () => {
  const {src,patch} = fixture('leftEye',(x,y)=>{
    if (Math.abs(x)<20 && y===-42) return [65,38,55];
    const r=(x/25)**2+((y+9)/24)**2;
    if (r<=1 && r>.78 && y<-8) return [46,26,49];
    return r<1 ? [36,94,170] : null;
  });
  const blues = open => {
    const data=patch.render({open});
    let count=0;
    for (let i=0; i<data.length; i+=4) if (data[i+2]-data[i]>32) count++;
    return count;
  };
  assert.ok(blues(1)>blues(.5) && blues(.5)>blues(.18));
  assert.equal(blues(0),0);
  const blink=patch.render({open:0});
  assert.equal(blink[at(0,-42)],src[at(0,-42)]);
  assert.equal(patch.footprint[at(0,-26)/4],255);
  assert.ok(blink[at(0,5)]<100);
});

test('a line drawing retains its own lip seam at rest and separates cavity from tongue on vowels', () => {
  const {src,patch} = fixture('mouth',(x,y)=>Math.abs(x)<22 && Math.abs(y)<2 ? [78,39,52] : null);
  assert.deepEqual(patch.render({open:0}),src);
  const wide=patch.render({open:.95,wide:1,round:0}).slice();
  const round=patch.render({open:.95,wide:1,round:1}).slice();
  assert.ok(wide[at(0,11)]>wide[at(0,-2)]+60);
  assert.notDeepEqual(round,wide);
  assert.ok(wide[at(-18,-5)]>210, 'no duplicated lip above the corner');
  assert.deepEqual(patch.render({open:0}),src);
  assert.equal(patch.footprint.some(Boolean),false);
});
