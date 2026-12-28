import assert from 'node:assert/strict';
import test from 'node:test';
import '../../web/avatar-preview/v4/street-motion.js';

const image={ width:576, height:456 };
const create=() => globalThis.PsycheStreet.create();

// Track the caller's existing cover transform as well as the local image
// reflection. The visible wheel centre is at (288,438) in the WebP.
function paint(street, scene, options={}, scale=1) {
  const stack=[], pools=[], clips=[], labels=[], strokes=[], waves=[];
  let a=scale,b=scale,x=0,y=0,car,panes=0,polygon=[];
  const point=(u,v)=>[x+a*u,y+b*v];
  const gradient={ addColorStop() {} };
  const c={
    save(){ stack.push([a,b,x,y]); },
    restore(){ [a,b,x,y]=stack.pop(); },
    translate(u,v){ [x,y]=point(u,v); },
    scale(u,v){ a*=u; b*=v; },
    beginPath(){ polygon=[]; },
    moveTo(u,v){ polygon.push(point(u,v)); },
    lineTo(u,v){ polygon.push(point(u,v)); },
    closePath(){},
    fill(){ panes++; },
    ellipse(...args){ waves.push(args); },
    stroke(){ strokes.push(polygon); },
    clip(){ clips.push(polygon); },
    fillRect(){},
    createLinearGradient(){ return gradient; },
    createRadialGradient(){ pools.push([x,y,Math.abs(a),Math.abs(b)]); return gradient; },
    drawImage(source,...args){
      assert.equal(source,image);
      if (args.length===4) car={ centre:point(288,438), w:Math.abs(a)*576, h:b*456, clipCount:clips.length };
      else labels.push(a);
    },
  };
  street.draw(c,scene,{ image,dt:0,...options });
  assert.deepEqual([stack.length,a,b,x,y],[0,scale,scale,0,0]);
  assert.ok(pools.flat().every(Number.isFinite));
  return {car,labels,pools,clips,panes,strokes,waves};
}

function advance(street, seconds, fps=30, options={}) {
  let frame;
  for (let i=0; i<Math.round(seconds*fps); i++) {
    frame=paint(street,'urban',{...options,dt:1/fps});
  }
  return frame;
}
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-6, a+' differs from '+b);

test('taxi stays on a single projected lane, stops at the crossing and leaves the right edge',()=>{
  const street=create();
  const samples=[paint(street,'urban'),advance(street,1),advance(street,1),advance(street,3),advance(street,2)];
  for (const {car,labels,pools} of samples) {
    const {centre:[x,y],w,h,clipCount}=car;
    close((x-824)/510,w/235);
    close((y-582)/181,w/235);
    close(w/h,image.width/image.height);
    assert.equal(clipCount,2,'lane occlusion and body outline');
    assert.equal(labels.length,3);
    assert.ok(labels.every(n=>n>0),'lettering stays readable');
    assert.ok(pools.some(([px,py])=>Math.abs(px-x)<.01 && Math.abs(py-y)<2),'contact shadow');
    assert.ok(pools.some(([,py])=>py>y),'wet pavement reflection');
  }
  const [start,approach,stop,held,leave]=samples.map(v=>v.car.centre[0]);
  assert.ok(start<approach && approach<stop && stop<leave);
  close(stop,1334); close(stop,held);
  assert.equal(advance(street,2.2).car,undefined);
  assert.equal(paint(create(),'urban',{image:null}).car,undefined);
});

test('summoning repeatedly never resets a visible cab and only shortens the empty interval',()=>{
  const request=create(), reference=create();
  request.summon();
  for (let i=0; i<170; i++) {
    if (i%3===0) request.summon();
    const before=paint(reference,'urban',{dt:.05});
    const after=paint(request,'urban',{dt:.05});
    assert.deepEqual(after.car,before.car);
  }
  assert.ok(advance(request,1).car);
  assert.equal(advance(reference,1).car,undefined);
  request.reset();
  assert.deepEqual(paint(request,'urban').car,paint(create(),'urban').car);
});

test('taxi clock is independent of refresh rate and respects reduced motion',()=>{
  const sample=fps=>advance(create(),1,fps).car.centre[0];
  close(sample(24),sample(144));
  const still=create();
  const base=paint(still,'urban',{reduced:true});
  still.summon();
  const first=advance(still,.5,30,{reduced:true});
  assert.deepEqual(first.car,base.car);
  assert.ok(first.pools.length>base.pools.length,'stationary signal acknowledges the request');
  assert.deepEqual(advance(still,.5,30,{reduced:true}),first);
});

test('tail lamps and taxi track desktop parallax and the mobile cover without overscan',()=>{
  for (const s of [.5,1,1.2,2.56]) {
    const {car}=paint(create(),'urban',{reduced:true,nx:1,ny:-1},s);
    close(car.centre[0],(1334-8.4)*s);
    close(car.centre[1],(763+5.25)*s);
    const mobile=paint(create(),'urban',{mobile:true,reduced:true,nx:1},s).car;
    close(mobile.centre[0],(800+534/1.05)*s);
    close(mobile.centre[1],(450+313/1.05)*s);
    const rain=paint(create(),'rain',{nx:-1,ny:1},s);
    assert.equal(rain.clips.length,2,'umbrella and parked car');
    close(rain.pools[0][0],(1174+8.4)*s);
    close(rain.pools[0][1],(486-5.25)*s);
  }
});

test('office and tower controls survive reduced motion; low power skips fine reflections',()=>{
  const still={reduced:true};
  const off=paint(create(),'city',still);
  const on=paint(create(),'city',{...still,windows:true,lit:true});
  assert.ok(on.panes>off.panes);
  assert.ok(on.pools.some(([x,y])=>x===1492 && y===168));
  for (const scene of ['urban','rain']) {
    const full=paint(create(),scene,{...still,lit:true});
    const low=paint(create(),scene,{...still,lit:true,lowPower:true});
    assert.ok(low.pools.length<full.pools.length);
    assert.deepEqual(full.car,low.car);
  }
});

test('down-right rainfall falls on the street, canopy runoff and puddle waves stay bounded',()=>{
  const street=create();
  const drops=paint(street,'rain',{dt:.016}).strokes;
  assert.equal(drops.length,3);
  for (const [[x0,y0],[x1,y1]] of drops) assert.ok(x1>x0 && y1>y0);
  street.splash(.06,.36);
  const shake=paint(street,'rain',{dt:.05});
  assert.ok(shake.strokes.length>3);
  assert.equal(shake.waves.length,0);
  street.splash(.44,.85);
  assert.equal(paint(street,'rain',{dt:.05}).waves.length,0,'avoid the pedestrian');
  for (let i=0;i<50;i++) street.splash(.18,.78);
  const splash=paint(street,'rain',{dt:.05});
  assert.equal(splash.waves.length,4*6,'six highlights on each of the four active waves');
  for (const [x,y,w,h] of splash.waves) {
    close(x,288); close(y,702);
    assert.ok(w>h);
  }
  for (let i=0;i<28;i++) paint(street,'rain',{dt:.05});
  assert.equal(paint(street,'rain').strokes.length,3);
  street.splash(.87,.8);
  assert.equal(paint(street,'rain',{reduced:true}).strokes.length,0);
  assert.equal(paint(street,'rain',{dt:.05}).waves.length,0);
});
