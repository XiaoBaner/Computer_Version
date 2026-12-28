import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPerformance } from '../../web/avatar-preview/v4/face-performance.mjs';
import { articulate } from '../../web/avatar-preview/v4/articulation.mjs';

const quiet = {state:'ready', connected:true, mouth:'closed', mouthLevel:0, expression:'neutral'};

test('listening acknowledges once and keeps the lips closed', () => {
  const frame=createPerformance(), idle=createPerformance();
  const attentive={...quiet,state:'listening',transcriptDraft:true};
  let peak=0, settled=0;
  for(let t=0;t<=2600;t+=20) {
    const a=frame(attentive,t), b=idle(quiet,t);
    assert.equal(articulate(a).gap,0);
    peak=Math.max(peak,a.posture.pitch-b.posture.pitch);
    if (t>=1200) settled=Math.max(settled,a.posture.pitch-b.posture.pitch);
    if (t===600) {
      assert.ok(a.affect.brow>.22);
      assert.ok(a.posture.roll-b.posture.roll>.009);
    }
  }
  assert.ok(peak>.012 && settled<.003);
});

test('the attention shift is one short event across preparing, streaming and TTS wait', () => {
  for (const fps of [24,60,144]) {
    const frame=createPerformance();
    frame(quiet,0);
    let excursion=0, late=0;
    for (let i=1;i<=fps*2;i++) {
      const t=1000*i/fps;
      const state=t<180?'preparing':t<670?'streaming':'tts_preparing';
      const pose=frame({...quiet,state,turn:'A'},t);
      if (t<=600) excursion=Math.max(excursion,Math.abs(pose.gazeX));
      if (t>=900) late=Math.max(late,Math.abs(pose.gazeX));
      assert.equal(articulate(pose).gap,0);
    }
    assert.ok(excursion>.20 && late<.12);
  }
});

test('playback reacquires the viewer ahead of the neck, then a question settles', () => {
  const frame=createPerformance();
  for (let i=0;i<=400;i+=16) frame({...quiet,state:'preparing',turn:'A'},i);
  const speech={...quiet,state:'speaking',turn:'A',mouth:'wide',mouthLevel:.72,
    replyProgress:{current:1,caption:'你说的是这次吗？',status:'started'}};
  let raised, settled;
  for(let i=416;i<=2224;i+=16) {
    const p=frame(speech,i);
    if(i===528) assert.ok(Math.abs(p.gazeX)<.05 && Math.abs(p.posture.yaw)>.003);
    if(i===992) raised=p;
    settled=p;
  }
  assert.ok(raised.affect.asym>.25 && raised.affect.brow>.16);
  assert.ok(settled.affect.asym<.05 && settled.affect.brow<.05);
  const stale=frame({...speech,replyProgress:{...speech.replyProgress,interrupted:true}},2240);
  assert.equal(articulate(stale).gap,0);
  assert.equal(stale.affect.accent,0);
});

test('reduced motion disables extra attention movement without changing real lip timing', () => {
  for (const motionLevel of ['off','reduce']) {
    const frame=createPerformance();
    for (let i=0;i<1120;i+=16) {
      const state=i<450?'preparing':'speaking';
      const input={...quiet,state,turn:1,motionLevel,
        mouth:i<450?'closed':'round',mouthLevel:i<450?0:.61,
        replyProgress:i<450?null:{current:1,caption:'好吗？',status:'started'}};
      const pose=frame(input,i);
      assert.deepEqual(pose.posture,{yaw:0,pitch:0,roll:0,breath:0});
      assert.equal(pose.gazeX,0);
      assert.deepEqual(articulate(pose),articulate(input));
    }
  }
});
