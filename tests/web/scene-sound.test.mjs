import assert from 'node:assert/strict';
import { test } from 'node:test';
import { joinLoop, createSceneSound, SPACE } from '../../web/avatar-preview/v4/scene-sound.mjs';

function context() {
  const sourceCount = [], controls = [];
  const makeParam = value => {
    const events = [];
    const result = {
      value, events,
      setTargetAtTime(target, at, tau) { events.push({ target, at, tau }); },
      cancelScheduledValues(at) { while(events.length && events.at(-1).at>=at) events.pop(); },
    };
    controls.push(result);
    return result;
  };
  const node = fields => ({ connect(dest) {return dest;}, ...fields });
  return {
    sourceCount, controls, currentTime:0,
    createGain:() => node({gain:makeParam(1)}),
    createBufferSource:() => node({start() {sourceCount.push(this);}}),
    createBiquadFilter:() => node({frequency:makeParam(1000),Q:makeParam(1)}),
    createStereoPanner:() => node({pan:makeParam(0)}),
    createBuffer(numberOfChannels,length,sampleRate) {
      const arrays=Array.from({length:numberOfChannels},()=>new Float32Array(length));
      return {numberOfChannels,length,sampleRate,duration:length/sampleRate,getChannelData:i=>arrays[i]};
    },
  };
}

test('seam overlap preserves input and joins to the next adjacent sample',()=>{
  const ctx=context(), original=ctx.createBuffer(1,1000,1000);
  const src=original.getChannelData(0);
  src.forEach((_,i)=>{src[i]=i/1000;});
  const result=joinLoop(ctx,original).getChannelData(0);
  assert.equal(result.length,780);
  assert.equal(result.at(-1),src[219]);
  assert.equal(result[0],src[220]);
  assert.equal(src[999],Math.fround(.999));
});

const hills={scene:'hills',ambience:'default',ambienceGain:.204,windGain:.192};
test('14 scenes reuse their loops, conversation ducking does not recreate or double-attenuate them',()=>{
  const ctx=context();
  const buffers=Object.fromEntries(['quiet','rain','lake','default'].map(k=>[k,ctx.createBuffer(1,4000,1000)]));
  const mixer=createSceneSound(ctx,buffers,{});
  assert.equal(Object.keys(SPACE).length,14);
  assert.equal(ctx.sourceCount.length,5);
  for(const scene of Object.keys(SPACE)) mixer.update({...hills,scene});
  mixer.update(hills);
  assert.equal(ctx.sourceCount.length,5);
  for(const p of ctx.controls) assert.ok(p.events.length<=1);
  const near=ctx.controls.find(p=>p.events.at(-1)?.target===.204);
  ctx.currentTime=1;
  mixer.update({...hills,ducking:true,ambienceGain:.0714,windGain:.0672});
  assert.deepEqual(near.events.at(-1),{target:.0714,at:1,tau:.032});
  ctx.currentTime=2;
  mixer.update(hills);
  assert.deepEqual(near.events.at(-1),{target:.204,at:2,tau:.27});
});

test('a breeze is bounded, scene changes cancel scheduled gusts, missing recordings degrade gracefully',()=>{
  const ctx=context();
  assert.throws(()=>createSceneSound(ctx,{},{}));
  const mixer=createSceneSound(ctx,{quiet:ctx.createBuffer(1,8000,1000),default:null},{});
  mixer.update(hills);
  ctx.currentTime=1;
  mixer.stir();
  mixer.stir();
  const gusts=ctx.controls.flatMap(p=>p.events.filter(e=>e.target===1.75));
  assert.equal(gusts.length,1);
  ctx.currentTime=1.01;
  mixer.update({...hills,scene:'dian'});
  assert.ok(ctx.controls.every(p=>p.events.every(e=>e.at<=1.01)));
});
