import assert from "node:assert/strict";
import { test } from "node:test";
import { articulate, previewSpeech } from "../../web/avatar-preview/v4/articulation.mjs";
import { createPerformance, expressionCue, previewExpression } from "../../web/avatar-preview/v4/face-performance.mjs";
import { preparePatch } from "../../web/avatar-preview/v4/illustration-features.mjs";
import { portraitJoints } from "../../web/avatar-preview/portraits.mjs";
import { faces } from "../../web/avatar-preview/sculpt.mjs";

const idle = Object.freeze({
  state: "ready", mouth: "closed", mouthLevel: 0, eyelid: "open", expression: "neutral", eyeExpression: "neutral",
});
const talking = Object.freeze({
  ...idle, state: "speaking", expression: "relief", mouth: "wide", mouthLevel: .9, jawLevel: .8,
});

test("distinct expression cues keep concern, curiosity, relief and attentive listening separable", () => {
  assert.deepEqual(expressionCue("unrecognised"), expressionCue("neutral"));
  assert.ok(expressionCue("attentive").brow > 0);
  assert.ok(expressionCue("thoughtful").brow < 0);
  assert.ok(expressionCue("clarify").asym > expressionCue("thoughtful").asym);
  assert.ok(expressionCue("concern").smile < 0 && expressionCue("concern").knit > .5);
  assert.ok(expressionCue("relief").smile > expressionCue("attentive").smile);
  const listener = createPerformance();
  const speaker = createPerformance();
  speaker(talking, 0);
  assert.deepEqual(listener(idle, 0).affect, expressionCue("neutral"), "different characters cannot share facial state");
});

test("return from a cursor glance leads the neck without a one-frame eye snap", () => {
  const frame=createPerformance();
  for (let t=0;t<=480;t+=16) frame({...idle,gazeX:.38},t);
  const first=frame(talking,496);
  assert.ok(first.gazeX>.2 && first.gazeX<.38);
  const next=frame(talking,608);
  assert.ok(Math.abs(next.gazeX)<.05 && next.posture.yaw>.006);
  const listener=createPerformance();
  const samples=Array.from({length:135},(_,i)=>listener(idle,i*16).gazeX);
  assert.ok(new Set(samples.slice(0,50)).size===1 && new Set(samples).size>2);
});

test("one event gives a single nod, not a bob on every frame or vowel", () => {
  for (const fps of [24,60,144]) {
    const frame=createPerformance(), angles=[];
    for (let i=0;i<fps*2;i++) angles.push(frame({...idle,nod:true},1000*i/fps).posture.pitch);
    const peak=Math.max(...angles);
    assert.ok(peak>.05 && peak<=.056);
    assert.ok(angles.slice(Math.ceil(.51*fps)).every(v=>v<=0));
    const speak=createPerformance();
    const voice=Array.from({length:fps*2},(_,i)=>speak(talking,1000*i/fps).posture.pitch);
    assert.ok(Math.max(...voice)>.016 && voice.slice(fps).every(v=>v<=0));
  }
});

test("shirt and face anchors stay joined across all three measured portraits", () => {
  const frame=createPerformance();
  const project=([a,b,c,d,x,y],X,Y)=>[a*X+c*Y+x,b*X+d*Y+y];
  for(let i=0;i<=180;i++) {
    const pose=frame({...talking,nod:i===40,expression:"clarify"},i*16);
    for(const f of Object.values(faces)) {
      const [head,neck,shirt]=portraitJoints(f,1448,pose.posture);
      assert.equal(head.to,neck.from);
      assert.equal(neck.to,shirt.from);
      const join=f.chin+f.span*.22;
      for(const [upper,lower,y] of [[head,neck,join],[neck,shirt,join+f.span*1.18]]) {
        for(const x of [f.x-f.span,f.x,f.x+f.span]) {
          const top=project(upper.matrix,x,y);
          const bottom=project(lower.matrix,x,y);
          assert.ok(Math.hypot(top[0]-bottom[0],top[1]-bottom[1])<1e-6);
        }
      }
      const [x,y]=project(head.matrix,f.x,f.mouth);
      assert.ok(Math.hypot(x-f.x,y-f.mouth)<.09*f.span);
      const [bx,by]=project(shirt.matrix,f.x,1448);
      assert.ok(Math.hypot(bx-f.x,by-1448)<1e-6);
    }
  }
});

test("stopping on a closed lid returns to an open resting face and releases the body", () => {
  for (const state of ["closed","closing","ended"]) {
    const frame=createPerformance();
    frame({...talking,nod:true},0);
    assert.equal(frame({...talking,blinkAge:95},100).eyeOpen,0);
    const stop=frame({...talking,state,blinkAge:95},116);
    assert.equal(stop.eyeOpen,1);
    assert.deepEqual(stop.posture,{yaw:0,pitch:0,roll:0,breath:0});
    assert.equal(articulate(stop).gap,0);
  }
  for (const motionLevel of ["off","reduce"]) {
    const frame=createPerformance();
    frame({...talking,motionLevel,nod:true},0);
    const p=frame({...talking,motionLevel,nod:true},180);
    assert.deepEqual(p.posture,{yaw:0,pitch:0,roll:0,breath:0});
    assert.ok(articulate(p).gap>0);
  }
});

test("onset and release follow elapsed milliseconds across 24–144 Hz refresh rates", () => {
  function sample(fps) {
    const frame = createPerformance();
    frame(idle, 0);
    const points = [];
    for (let i = 1; i <= 2 * fps; i++) {
      const value = frame(i <= fps ? talking : idle, i * 1000 / fps);
      if ((i * 4) % fps === 0) points.push(value.affect);
    }
    return points;
  }
  const reference = sample(60);
  assert.ok(reference[0].smile > 0 && reference[0].smile < reference[3].smile);
  assert.ok(reference[4].smile > 0 && reference[4].smile < reference[3].smile);
  assert.ok(reference[0].accent > .1 && reference[3].accent < .05, "a sustained vowel cannot keep raising eyebrows");
  assert.deepEqual(reference.at(-1), expressionCue("neutral"));
  for (const fps of [24, 48, 120, 144]) {
    sample(fps).forEach((point, i) => {
      for (const key of Object.keys(point))
        assert.ok(Math.abs(point[key] - reference[i][key]) <= .065, `${key} at ${fps} Hz after ${(i + 1) * 250} ms`);
    });
  }
});

test("interruption immediately silences a stale speech frame while its facial expression settles gently", () => {
  for (const state of ["interrupted", "closing", "ended", "closed"]) {
    const frame = createPerformance();
    const onset = frame(talking, 0);
    assert.ok(onset.affect.accent > 0 && articulate(onset).gap > 0);
    const stopped = { ...talking, state };
    const next = frame(stopped, 16);
    assert.equal(next.affect.accent, 0, state);
    assert.equal(articulate(next).gap, 0, state);
    assert.equal(articulate(next).jaw, 0, state);
    assert.ok(next.affect.smile > 0 && next.affect.smile < onset.affect.smile, state);
    let end;
    for (let ms = 32; ms <= 1200; ms += 16) end = frame(stopped, ms);
    assert.deepEqual(end.affect, expressionCue("neutral"));
    assert.ok(articulate(frame(talking, 1216)).gap > 0, "next turn must resume lip movement");
  }
});

test("during speech the gaze faces the listener and reduced motion preserves lip sync", () => {
  const input = { ...talking, expression: "clarify", gazeX: -1, gazeY: 1 };
  const sample = motionLevel => createPerformance()({ ...input, motionLevel }, 650);
  const full = sample("full"), reduce = sample("reduce"), off = sample("off");
  assert.ok(Math.abs(full.gazeX) < .15 && Math.abs(full.gazeY) < .15);
  assert.equal(full.eyeExpression, input.expression);
  assert.ok(full.affect.accent > reduce.affect.accent && reduce.affect.accent > 0);
  assert.equal(off.affect.accent, 0);
  assert.ok(off.gazeX === 0 && off.gazeY === 0);
  assert.deepEqual(articulate(off), articulate(full));
  const resting = createPerformance()({ ...idle, gazeX: -3, gazeY: 2 }, 0);
  assert.equal(resting.gazeX, -1);
  assert.equal(resting.gazeY, 1);
});

test("blink closes on cue and reopens in stages without muting the current syllable", () => {
  const frame = createPerformance();
  const base = frame(talking, 0);
  const closed = frame({ ...talking, eyelid: "closed" }, 16);
  const reopening = frame(talking, 32);
  assert.equal(closed.eyeOpen, 0);
  assert.ok(reopening.eyeOpen > 0 && reopening.eyeOpen < 1);
  assert.equal(frame(talking, 152).eyeOpen, 1);
  assert.deepEqual(articulate(base), articulate(closed));
  assert.deepEqual(articulate(base), articulate(reopening));
});

test("three-second preview cycles expressions alongside speech and rests before looping", () => {
  const frame = createPerformance();
  const seen = new Set();
  const active = new Set();
  for (let t = 0; t < 3000; t += 20) {
    const expression = previewExpression(t);
    assert.equal(previewExpression(t + 3000), expression);
    seen.add(expression);
    const pose = frame({ ...talking, expression, ...previewSpeech(t) }, t);
    const lips = articulate(pose);
    if (lips.gap > 0) active.add(expression);
    if (t >= 2850) {
      assert.equal(expression, "neutral");
      assert.equal(lips.gap, 0);
    }
  }
  assert.deepEqual(seen, new Set(["attentive", "clarify", "concern", "relief", "neutral"]));
  assert.ok(active.size >= 3, "expression changes must be visible during speech too");
});

test("single-line lips slightly below the anchor open visibly instead of sampling skin", () => {
  // Regression: a one-pixel line three pixels below the anchor vanished at full amplitude.
  const w = 75, h = 69;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < rgba.length; p += 4) rgba.set([238, 202, 182, 255], p);
  for (let x = 21; x <= 53; x++) rgba.set([201, 72, 95, 255], (37 * w + x) * 4);
  const patch = preparePatch(rgba, w, h, { span: 80, cos: 1, sin: 0 }, "mouth");
  assert.ok(patch.hasInk && patch.aperture < .06);
  function silhouette(mouth, mouthLevel, state = "speaking") {
    const frame = createPerformance()({ ...talking, mouth, mouthLevel, jawLevel: mouthLevel, state }, 0);
    const { gap, width } = articulate(frame);
    const pixels = patch.render({ open: gap, wide: width });
    const columns = new Set(), rows = new Set();
    for (let p = 0; p < w * h; p++) {
      if (pixels[p * 4 + 1] >= 130) continue;
      columns.add(p % w);
      rows.add(Math.floor(p / w));
    }
    return { w: columns.size, h: rows.size };
  }
  const rest = silhouette("closed", 0);
  const soft = silhouette("slightly_open", .32);
  const wide = silhouette("wide", .84);
  const round = silhouette("round", .84);
  assert.ok(rest.w > 10 && rest.h > 0);
  assert.ok(wide.h > soft.h && soft.h > rest.h);
  assert.ok(round.w > 0 && round.w < wide.w && round.h > soft.h);
  assert.deepEqual(silhouette("wide", .84, "interrupted"), rest);
});

import { figureExpression } from "../../web/avatar-preview/human.mjs";
test("3D face follows the lid, expression, press and round channels independently", () => {
  const round = figureExpression({mouth:"round",expression:"concern",eyeOpen:.3},.74);
  assert.ok(round.mouthPucker>0 && round.jawOpen>0 && round.browInnerUpLeft>0);
  assert.equal(round.eyeBlinkLeft,.7);
  assert.ok(figureExpression({mouth:"wide",expression:"relief"},.81).mouthSmile>0);
  const stop=figureExpression({mouth:"round",state:"interrupted"},.99);
  assert.equal(stop.mouthPucker,0);
  assert.equal(stop.jawOpen,0);
  assert.equal(figureExpression({mouth:"pressed"},.8).jawOpen,0);
  assert.ok(figureExpression({},.47).jawOpen>0);
});

import { blinkAperture } from "../../web/avatar-preview/v4/face-performance.mjs";
import { createReflex } from "../../web/avatar-preview/reflex.mjs";

test("contact holds and release takes longer than closure, independently of refresh rate", () => {
  assert.equal(blinkAperture(-1),1);
  assert.equal(blinkAperture(Infinity),1);
  assert.equal(blinkAperture(44),.5);
  for(let t=1;t<=88;t++) assert.ok(blinkAperture(t)<=blinkAperture(t-1));
  for(let t=88;t<=124;t++) assert.equal(blinkAperture(t),0);
  for(let t=125;t<=305;t++) assert.ok(blinkAperture(t)>=blinkAperture(t-1));
  assert.equal(blinkAperture(305),1);
  assert.ok(blinkAperture(168)<.5);
  for(const fps of [30,60,120]) {
    const reflex = createReflex();
    const frame=createPerformance();
    reflex.blink(1000);
    const values=[];
    for(let n=0;n<=fps*.4;n++) {
      const now=1000+1000*n/fps;
      const local=reflex.pose(now);
      const pose=frame({...local,state:"speaking",mouth:"wide",mouthLevel:.72},now);
      assert.equal(pose.mouthLevel,.72);
      values.push(pose.eyeOpen);
    }
    assert.equal(values[0],1);
    assert.equal(Math.min(...values),0);
    assert.equal(values.at(-1),1);
    assert.ok(new Set(values).size>=7);
  }
});
