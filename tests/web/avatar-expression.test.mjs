import {test} from 'node:test';
import assert from 'node:assert/strict';
import {closure} from '../../web/avatar-preview/natural-lids.mjs';
import {expressionTargets, mouthTargets} from '../../web/avatar-preview/portrait-rig.mjs';
import {points} from '../../web/avatar-preview/preset-points.mjs';
test('continuous, faster fall than rise',()=>{
 for(const d of [204,235,259]){
  const f=t=>closure(t*d,d);
  assert.equal(f(-1),0);assert.equal(f(0),0);assert.equal(f(.37),1);assert.equal(f(1),0);
  assert.ok(f(.16)>f(.84));
  for(let i=1;i<d;i++)assert.ok(Math.abs(closure(i,d)-closure(i-1,d))<.025);
 }
});
test('distinct expressions, interrupts silence stale audio',()=>{
 const states=['ready','listening','preparing','speaking','interrupted'];
 const targets=states.map(state=>expressionTargets({state,blinkAmount:.33}));
 assert.equal(new Set(targets.map(t=>t.smile)).size,states.length);
 assert.ok(targets.every(t=>t.blink===.33));
 for(const state of ['interrupted','interrupting','cancelling','closing']){
   assert.equal(mouthTargets({state},.9).gap,0);
 }
 const neutral=expressionTargets({expression:'clarify',eyeExpression:'neutral'});
 assert.equal(neutral.lift+neutral.knit+neutral.asymmetric,0);
});
test('468 finite landmarks on each face',()=>{
 for(const id of ['lin','tang','psyche']){
  assert.equal(points[id].length,468);
  assert.ok(points[id].every(p=>p.length===3&&p.every(Number.isFinite)));
 }
});
