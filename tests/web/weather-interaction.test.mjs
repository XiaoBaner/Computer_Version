import test from 'node:test';
import assert from 'node:assert/strict';
import '../../web/avatar-preview/v4/scene-dynamics.js';
import '../../web/avatar-preview/v4/scene-presence.js';
import '../../web/avatar-preview/v4/lake-optics.js';
import '../../web/avatar-preview/v4/street-motion.js';

const plate = { complete:true, naturalWidth:3200, naturalHeight:4800 };
const gradient = {addColorStop(){}};
function canvas(images=[]) {
  return new Proxy({
    globalAlpha:1, createLinearGradient:()=>gradient, createRadialGradient:()=>gradient,
    drawImage:(src,...rect)=>{if(src===plate)images.push(rect);},
  },{get:(obj,k)=>obj[k]??(()=>{})});
}

test('pointer strokes reserve a full-strength wave for taps and stop on exit or reduced motion',()=>{
  const lake=globalThis.PsycheLake.create(), sent={};
  const gl={getUniformLocation:(_,k)=>k,uniform4f:(k,...v)=>sent[k]=v,
            uniform4fv:(k,v)=>sent[k]=Array.from(v)};
  function frame(ms,x,inside=true,still=false,low=false) {
    lake.frame('lake',ms/1000,ms,still,low,false,{x,y:751,nx:0,ny:0,inside},false);
    lake.bind(gl,gl);
    return sent.uWater[1];
  }
  assert.equal(frame(0,320),0);
  assert.equal(frame(200,365),1);
  assert.ok(sent['uWake[0]'][3]>0 && sent['uWake[0]'][3]<.41);
  assert.equal(frame(600,428),2);
  assert.equal(frame(810,471),2);
  assert.ok(lake.tap(375,749,820));
  assert.equal(frame(900,471),3);
  assert.equal(sent['uWake[0]'][11],1);
  assert.equal(frame(1000,471,true,true),0);
  assert.equal(frame(1270,360,false),0);
  assert.equal(frame(1630,440),0);
  assert.equal(frame(1940,390,true,false,true),0);
});

test('pointer velocity bends nearby leaf trajectories only',()=>{
  function travel(y,move) {
    const wind=globalThis.PsycheDynamics.create(1600,900), ctx=canvas();
    const p={x:400,y:260,vx:3,vy:25,r:4,rot:0,ph:1,vr:1,col:'183,185,124'};
    for(let i=0;i<30;i++) {
      wind.step(1/60,false); wind.hover(350+(move?i*5:0),y,true,false);
      wind.leaves(ctx,[p]);
    }
    return p.x;
  }
  assert.ok(travel(260,true)>travel(260,false)+5);
  assert.equal(travel(675,true),travel(260,false));
});

test('raindrop samples a bounded patch of the actual plate, economises in low power',()=>{
  const presence=globalThis.PsychePresence.create();
  const rects=[],ctx=canvas(rects);
  presence.drop(310,200,1);
  for(const low of [false,true]) {
    presence.paint(ctx,'rainy',{dt:.016,t:1.5,nx:0,ny:0,plate,low});
  }
  assert.equal(rects.length,1);
  const [x,y,w,h]=rects[0];
  assert.ok(x>=0 && y>=0 && x+w<=plate.naturalWidth && y+h<=plate.naturalHeight);
});

test('windscreen samples shift along the street and are skipped in low power',()=>{
  const street=globalThis.PsycheStreet.create(), rects=[],ctx=canvas(rects);
  for(const lowPower of [false,false,true]) street.draw(ctx,'urban',{dt:.03,plate,image:{},lowPower});
  assert.equal(rects.length,2);
  assert.notEqual(rects[0][0],rects[1][0]);
  for(const [x,y,w,h] of rects) assert.ok(x>=0 && y>=0 && x+w<=plate.naturalWidth && y+h<=plate.naturalHeight);
});
