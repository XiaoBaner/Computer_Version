import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPerformance } from '../../web/avatar-preview/v4/face-performance.mjs';
import { articulate } from '../../web/avatar-preview/v4/articulation.mjs';
import { createPortrait, expressionTargets, mouthTargets } from '../../web/avatar-preview/portrait-rig.mjs';

const speech = {
  state:'speaking', turn:'turn-1', connected:true, playback:'["turn-1","s1"]',
  replyProgress:{current:1, status:'started', caption:'我们慢慢说。'},
  expression:'attentive', mouth:'wide', mouthLevel:.74, mouthTone:.45, jawLevel:.6,
};

test('speech intensity modulates the sentence expression without overriding its meaning', () => {
  for (const expression of ['attentive','concern','relief']) {
    const frame=createPerformance();
    const series=Array.from({length:300},(_,i)=>{
      const mouthLevel=i%6===0 ? .74 : .38;
      return frame({...speech,expression,mouthLevel},i*16).affect;
    }).slice(75);
    for (const key of ['smile','brow','asym']) {
      assert.ok(new Set(series.map(x=>x[key])).size>=3,expression+' '+key);
    }
    assert.ok(series.every(x=>expression==='concern' ? x.smile<0 && x.knit>.4 : x.smile>0));
  }
});

test('a cancelled line in history cannot freeze the next listening face or leak a stale vowel', () => {
  const frame=createPerformance();
  frame(speech,0);
  const cancelled={...speech,state:'interrupted',playback:null,replyProgress:{...speech.replyProgress,interrupted:true}};
  const stopped=frame(cancelled,16);
  assert.equal(stopped.mouthLevel,0);
  assert.equal(articulate(stopped).gap,0);
  let listener;
  for(let t=32;t<660;t+=16) listener=frame({...cancelled,state:'listening',transcriptDraft:true},t);
  assert.equal(listener.mouth,'closed');
  assert.equal(listener.affect.accent,0);
  assert.ok(listener.posture.roll>0);
  assert.ok(expressionTargets(listener).lift>.25);
  assert.equal(mouthTargets(listener,.95).gap,0);
  assert.equal(frame({...speech,turn:'turn-2'},675).mouthLevel,speech.mouthLevel);
});

test('photo fallback shapes follow the same bounded spectral hint as the native portrait', () => {
  const tones=[.12,.45,.78].map(mouthTone=>({...speech,mouth:'slightly_open',mouthTone,mouthLevel:.37}));
  const widths=tones.map(p=>mouthTargets(p,p.mouthLevel).width);
  assert.ok(widths[0]<widths[1] && widths[1]<widths[2]);
  assert.ok(expressionTargets(tones[0]).round>.2);
  for(const p of tones) assert.equal(expressionTargets(p).round,articulate(p).round);
  assert.deepEqual(mouthTargets({...tones[0],mouth:'pressed'},.37),{gap:0,width:.82,jaw:0});
});

test('the photo shader receives the current playback aperture on the very first frame', t => {
  let gap, rounded;
  const gl=new Proxy({
    getShaderParameter:()=>true, getProgramParameter:()=>true, isContextLost:()=>false,
    getUniformLocation:(_,name)=>name,
    uniform1f(name,value){if(name==='gap')gap=value; if(name==='rounded')rounded=value;},
  },{get:(obj,key)=>obj[key]??(()=>{})});
  const doc=globalThis.document, cancel=globalThis.cancelAnimationFrame;
  globalThis.document={hidden:false,createElement:()=>({getContext:()=>gl,addEventListener(){}})};
  globalThis.cancelAnimationFrame=()=>{};
  t.after(()=>{
    if(doc===undefined) delete globalThis.document; else globalThis.document=doc;
    if(cancel===undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame=cancel;
  });
  const points=Array.from({length:468},()=>[50,50,0]);
  for (const [i,x,y] of [[234,10,45],[454,90,45],[33,28,40],[263,72,40],[61,34,68],[291,66,68]]) points[i]=[x,y,0];
  const source={width:100,height:100,getContext:()=>({getImageData:()=>({data:new Uint8ClampedArray(40000).fill(255)})})};
  const rig=createPortrait(source,points,{FACE_LANDMARKS_TESSELATION:[],FACE_LANDMARKS_FACE_OVAL:[]});
  const context={canvas:{width:1086,height:1448},clearRect(){},drawImage(){}};
  const frame=createPerformance();
  const draw=(p,now)=>{
    const pose=frame({...p,now},now);
    rig.draw(context,pose,pose.mouthLevel);
    assert.equal(gap,mouthTargets(pose,pose.mouthLevel).gap);
  };
  draw({...speech,mouth:'round'},500);
  assert.equal(rounded,1);
  draw(speech,516);
  assert.ok(rounded>0 && rounded<1);
  draw({...speech,mouth:'pressed'},532);
  assert.equal(rounded,0);
  assert.equal(gap,0);
  draw({...speech,state:'interrupted'},548);
  assert.equal(gap,0);
  draw(speech,564);
  assert.ok(gap>.4);
  rig.dispose();
});
