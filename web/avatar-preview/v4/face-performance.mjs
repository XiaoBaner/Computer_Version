import { playbackStopped } from './articulation.mjs';

// Small, bounded actions in portrait coordinates. Each character owns a
// separate instance. Speech cues never manufacture a mouth opening.
export function expressionCue(expression) {
  const [smile,brow,knit,asym] = ({
    attentive:[.27,.52,0,0], relief:[1,.07,0,0], concern:[-.64,.21,1,0],
    thoughtful:[-.23,-.34,.45,.16], clarify:[.06,.37,0,1],
  })[expression] || [0,0,0,0];
  return {smile,brow,knit,asym,accent:0};
}

const clamp = (x,lo=0,hi=1) => Math.min(hi,Math.max(lo,x));
// Normalized lid separation. Timing is an artistic calibration informed by
// Trutoiu et al., Modeling and Animating Eye Blinks (Disney Research).
// Fast downstroke, actual contact, slower reopening with a gentle tail.
// The old reflex duration is an event window, not a rendered blink duration.
export function blinkAperture(age, windowMs = 145) {
  if (!Number.isFinite(age) || age <= 0) return 1;
  const rate = clamp((Number(windowMs)||145)/145,.86,1.18);
  const t = age/rate;
  if (t < 88) {
    const u=t/88;
    return 1-u*u*(3-2*u);
  }
  if (t < 124) return 0;
  if (t >= 305) return 1;
  const u=(t-124)/181;
  return 1-(1-u)**4*(1+4*u);
}

const smooth = value => {
  const t = clamp(value);
  return t*t*(3-2*t);
};
// Pauses between glances are deliberately longer than the transfer itself.
// Values are local rig controls, not an estimate of the viewer's eye position.
const fixations = [
  [0,0,0], [870,-.096,.022], [1460,-.014,0], [2880,.08,.055],
  [3260,.032,.014], [4130,0,0], [5470,-.046,-.042], [6250,.055,-.012],
  [6990,0,0], [8270,.109,.036], [8620,.034,.014], [9720,0,0],
];
function fixation(ms) {
  const t = ms % 10970;
  const i = fixations.findLastIndex(([start]) => t >= start);
  const [start,x,y] = fixations[i], [,px,py] = fixations[Math.max(0,i-1)];
  const mix = smooth((t-start)/48);
  return [px+(x-px)*mix,py+(y-py)*mix];
}
const still = Object.freeze({ yaw:0, pitch:0, roll:0, breath:0 });
const quantize = a => Math.round(a*4096)/4096;

// Derive attention from the local turn clock. A model delta or an audio
// queue event is never evidence of an audible syllable. Repeated server
// updates for a sentence must not retrigger a gesture.
function createAttention() {
  let phase, start, turn, direction=1, sentence, question=false, sentenceAt;
  return (pose, now, active, reset) => {
    if (!active || reset) {
      phase=sentence=turn=undefined;
      question=false;
    }
    if (!active) return { glance:0, down:0, tilt:0, pitch:0, brow:0, ask:0 };
    const progress=pose.replyProgress;
    const talking=pose.state==='speaking';
    const pending=['preparing','streaming','tts_preparing'].includes(pose.state);
    const phaseNow=talking ? 'talk' : pending && !progress?.current ? 'think'
      : pose.transcriptDraft || pose.state==='listening' && !pose.voiceQueued ? 'listen' : 'rest';
    if (phaseNow!==phase || pose.turn!==turn) {
      if (phaseNow==='think') direction=-direction;
      if (pose.turn!==turn) {sentence=undefined; question=false;}
      phase=phaseNow; start=now; turn=pose.turn;
    }
    const ms=now-start;
    if (phase==='think') {
      // A glance low to one side, then eye contact even if synthesis stalls.
      const glance=smooth((ms-96)/108)-smooth((ms-586)/172);
      const settle=smooth(ms/286)-smooth((ms-640)/550);
      return {glance:direction*.264*glance, down:.135*glance,
        tilt:direction*.023*settle, pitch:.026*settle, brow:-.22*settle, ask:0};
    }
    if (phase==='listen') {
      const attend=smooth(ms/420);
      const acknowledge=smooth((ms-245)/225)-smooth((ms-470)/365);
      return {glance:0, down:0, tilt:direction*.024*attend*(.74+.26*Math.cos(ms*.0018)),
        pitch:.036*acknowledge-.009*attend, brow:.19*attend+.22*acknowledge, ask:0};
    }
    if (talking && progress?.status==='started' && progress.current!==sentence) {
      sentence=progress.current; sentenceAt=now;
      question=/[?？][”’」』"')）\s]*$/u.test(progress.caption || '');
    }
    const age=now-sentenceAt;
    const ask=talking && question ? smooth((age-80)/240)-smooth((age-900)/540) : 0;
    const phrase=talking && sentence ? smooth(age/158)-smooth((age-190)/415) : 0;
    return {glance:0, down:0, tilt:.024*ask-.012*direction*phrase,
      pitch:-.022*ask, brow:.24*ask+.14*phrase, ask};
  };
}

function createPosture() {
  let start, nodStart=-Infinity, nodHeld=false;
  let followX=0, followY=0, roll=0, lean=0;
  return (pose, now, dt, active, gazeX, gazeY, beat, affect, cue, reset) => {
    if (!active || reset) {
      // A long frame gap cancels stale gestures. The respiratory clock
      // continues through dropped frames, but resets on stop or rewind.
      if (!active || now<start) start=undefined;
      nodStart=-Infinity;
      followX=followY=roll=lean=0; nodHeld=false;
      if (!active) return still;
    }
    start ??= now;
    const t = (now-start)/1000;
    if (pose.nod && !nodHeld) nodStart=now;
    nodHeld=!!pose.nod;
    // A single downstroke and a gentler return. A held camera event must
    // never become repeated nodding, nor should every vowel bob the head.
    const nod = smooth((now-nodStart)/170)-smooth((now-nodStart-170)/310);
    const lag = 1-Math.exp(-dt/185);
    followX+=(gazeX-followX)*lag;
    followY+=(gazeY-followY)*lag;
    lean+=((pose.nod ? 0 : cue.pitch)-lean)*lag;
    roll+=(.018*affect.asym-.016*affect.knit+cue.tilt-roll)*lag;
    const phase = t*1.41+.17*Math.sin(.86*t);
    const breath = .5-.5*Math.cos(phase+.24*Math.sin(phase));
    return {
      yaw:quantize(clamp(.069*followX+.011*Math.sin(.93*t),-.063,.063)),
      pitch:quantize(clamp(.034*followY+.055*nod+.026*beat-.011*breath+lean,-.055,.066)),
      roll:quantize(clamp(roll+.008*Math.sin(.65*t),-.046,.046)),
      breath:Math.round(breath*128)/128,
    };
  };
}

// Phrase intensity only scales the expression already chosen for the
// sentence. Do not infer mood from volume or from the user's words.
function voiceExpression(target, energy, attack, expression, beat) {
  const voiced=smooth((energy-.045)/.61);
  const emphasis=smooth(attack/.48);
  const warmth=expression==='attentive' ? .17 : 0;
  target.smile=clamp(target.smile*(.50+.61*voiced+.14*beat)+warmth*(voiced+.58*beat),-1,1);
  target.brow*=.54+.46*voiced;
  target.brow+=.19*emphasis+.16*beat;
  target.knit*=clamp(.62+.38*voiced+.07*beat);
  target.asym=target.asym*(.61+.39*voiced)+.14*emphasis+.13*beat;
}

export function createPerformance() {
  let last, energy=0, accent=0, openness=1, emphStart=-Infinity;
  let gazeX, gazeY, first;
  const posture = createPosture();
  const attention = createAttention();
  const face = expressionCue('neutral');
  return function frame(pose, time) {
    const reset = last == null || time-last>600 || time<last;
    if (reset) {first=time; energy=accent=0; openness=1;}
    const dt = reset ? 140 : clamp(time-last,0,120);
    last = time;
    // A cancelled sentence can remain in the transcript while the next
    // speaker is already talking. Keep listening gestures independent of it.
    const listening = ['ready','listening','waiting'].includes(pose.state);
    const stopped = playbackStopped(pose) && !listening;
    const motion = pose.motionLevel === 'reduce' ? .33 : pose.motionLevel === 'off' ? 0 : 1;
    const speaking = !stopped && pose.state === 'speaking';
    const active = !stopped && motion===1 && pose.natural!==false;
    const cue = attention(pose,time,active,reset);
    const level = speaking && !['pressed','closed'].includes(pose.mouth) ? clamp(pose.mouthLevel || 0) : 0;
    const played = speaking && (pose.playback || pose.replyProgress?.status==='started');
    if (!speaking) energy=accent=0;
    // Separate the sharp onset of an accented syllable from sustained vowels.
    const attack = Math.max(0,level-energy-.095);
    // One emphasis clock for the brow, cheeks and nod. Short peaks within
    // one phrase are articulated by the mouth, not separate head gestures.
    if (reset || !active || !speaking) emphStart=-Infinity;
    if (active && attack>.20 && time-emphStart>850) emphStart=time;
    const beat=smooth((time-emphStart)/140)-smooth((time-emphStart-140)/280);
    energy += (level-energy)*(1-Math.exp(-dt/115));
    accent = speaking ? Math.max(attack,accent*Math.exp(-dt/168)) : 0;
    const target = expressionCue(stopped ? 'neutral' : pose.expression);
    if (active && played) voiceExpression(target,energy,accent,pose.expression,beat);
    target.brow = clamp(target.brow+cue.brow,-1,1);
    target.asym = clamp(target.asym+.36*cue.ask);
    target.accent = motion*accent;
    const affect = {};
    for (const key of Object.keys(face)) {
      const tau = key === 'accent' ? 63 : key === 'smile' ? 165 : 120;
      face[key] += (target[key]-face[key])*(1-Math.exp(-dt/tau));
      if (!speaking && key==='accent') face[key] = 0;
      affect[key] = Math.round(face[key]*32)/32;
    }
    const blink = pose.eyelid === 'closed' ? 0 : pose.eyelid === 'half' ? .5 : 1;
    if (typeof pose.blinkAge === 'number') openness=blinkAperture(pose.blinkAge,pose.blinkDuration);
    else openness = blink === 0 ? 0 : blink+(openness-blink)*Math.exp(-dt/31);
    const [fx,fy] = active ? fixation(time-first) : [0,0];
    const tracking = !speaking && !cue.glance && (pose.gazeX || pose.gazeY);
    // Release the cursor before the neck follows. Eye contact remains near
    // the listener throughout speech, including the transfer between turns.
    // A lifted eyebrow is not a gaze instruction. Keep eye contact
    // through accented syllables and leave room for a question glance.
    const targetX = tracking ? pose.gazeX||0 : fx+cue.glance+.026*cue.ask;
    const targetY = tracking ? pose.gazeY||0 : fy+cue.down-.042*cue.ask;
    if (reset || !active) {
      gazeX = gazeY = 0;
      if (active) {
        gazeX=clamp(targetX,-1,1); gazeY=clamp(targetY,-1,1);
      }
    } else {
      const speed=1-Math.exp(-dt/42);
      gazeX+=(clamp(targetX,-1,1)-gazeX)*speed;
      gazeY+=(clamp(targetY,-1,1)-gazeY)*speed;
    }
    if (['closed','closing','ended'].includes(pose.state)) openness=1;
    const body = posture(pose,time,dt,active,gazeX,gazeY,beat,affect,cue,reset);
    const steps = typeof pose.blinkAge === 'number' ? 100 : 32;
    // A meter event can be queued immediately before a hand-off. The
    // explicit live clock wins. Standalone silent previews have no clock.
    const silence = !speaking && ('playback' in pose || stopped);
    const mouth = silence ? {mouth:'closed',mouthLevel:0,jawLevel:0,mouthTone:.45} : null;
    return {...pose, ...mouth, affect, posture:body, eyeOpen:Math.round(openness*steps)/steps,
      eyeExpression:speaking ? pose.expression : pose.eyeExpression,
      gazeX:Math.round(clamp(gazeX,-1,1)*64)/64, gazeY:Math.round(clamp(gazeY,-1,1)*64)/64};
  };
}

export function previewExpression(ms) {
  const t = ms%3000;
  return t < 720 ? 'attentive' : t < 1380 ? 'clarify' : t < 2190 ? 'concern' : t < 2850 ? 'relief' : 'neutral';
}
