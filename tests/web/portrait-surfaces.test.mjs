import test from 'node:test';
import assert from 'node:assert/strict';
import { installPortraitLids, paintPortraitEyes } from '../../web/avatar-preview/v4/portrait-eyes.mjs';
import { paintPortraitLips } from '../../web/avatar-preview/v4/portrait-lips.mjs';

const f={x:545,y:364,span:136,mouth:515,radius:54,arc:4,lid:'#d9a588'};

// Small canvas double. Bright green identifies enamel and blue the tongue,
// leaving the original portrait distinguishable without shipping test photos.
function fixture(t) {
  const previous={document:globalThis.document,Image:globalThis.Image};
  t.after(()=>{for(const [key,value] of Object.entries(previous)) {
    if (value===undefined) delete globalThis[key]; else globalThis[key]=value;
  }});
  const requests=[];
  globalThis.Image=class {
    set src(url) {requests.push(url);this.onload();}
  };
  const blank=(w,h)=>({data:new Uint8ClampedArray(4*w*h)});
  globalThis.document={createElement:()=>({
    getContext(){return {
      createImageData:blank,drawImage(){},putImageData:frame=>{this.frame=frame;},
      getImageData(a,b,w,h) {
        const frame=blank(w,h);
        for(let i=0;i<w*h;i++){
          const row=Math.floor(i/w);
          const color=w===96 ? row<=12 ? [0,255,0] : [0,0,255]
            : w===290 && row>=48 && row<=55 ? [15,10,9] : [170,128,110];
          frame.data.set([...color,255],4*i);
        }
        return frame;
      }
    };}
  })};
  const capture=(paint,pose,face=f)=>{
    let pixel;
    const out={drawImage(surface,left,top){
      const {data}=surface.frame;
      pixel=(x,y)=>Array.from(data.slice(4*((y-top)*surface.width+x-left),4*((y-top)*surface.width+x-left)+3));
    }};
    paint(out,{},face,pose,pose.mouthLevel);
    return pixel;
  };
  return {requests,capture};
}

test('authored inner surfaces stay in the built-in mouth and disappear on interruption',t=>{
  const {requests,capture}=fixture(t);
  const wide={mouth:'wide',mouthLevel:.92};
  const manual={...f,lid:undefined};
  const before=capture(paintPortraitLips,wide,manual);
  assert.equal(requests.length,0);
  const spoke=capture(paintPortraitLips,wide);
  const round=capture(paintPortraitLips,{...wide,mouth:'round'});
  assert.ok(spoke(550,514)[1]>160);
  assert.ok(spoke(550,521)[2]>150);
  assert.ok(round(550,514)[1]<100);
  assert.equal(capture(paintPortraitLips,{...wide,state:'interrupted'}),undefined);
  const after=capture(paintPortraitLips,wide,manual);
  assert.deepEqual(before(550,521),after(550,521));
  assert.deepEqual(requests,['/assets/avatar/psyche-v1/mouths/wide.png']);
});

test('the advancing lash casts a localized shadow and leaves the cheek and open eye untouched',t=>{
  const {capture}=fixture(t);
  installPortraitLids({});
  assert.equal(capture(paintPortraitEyes,{eyeOpen:1}),undefined);
  const pose={eyeOpen:.35};
  const half=capture(paintPortraitEyes,pose);
  const plain=capture(paintPortraitEyes,pose,{...f,lid:undefined});
  assert.ok(half(477,372)[1]<plain(477,372)[1]);
  assert.deepEqual(half(477,396),[170,128,110]);
  const shut=capture(paintPortraitEyes,{eyeOpen:0});
  assert.ok(shut(477,376)[1]<40);
});
