// One articulation contract across the photo, illustration and model paths.
// The playback clock (live-session) controls duration. Never create speech from
// a caption or from the mere fact that audio has been queued.
const unit = n => Math.max(0, Math.min(1, Number(n) || 0));
export const playbackStopped = pose => pose.connected === false || !!pose.replyProgress?.interrupted
  || ['interrupting','interrupted','cancelling','cancelled','closing','closed','ended','offline'].includes(pose.state);

export function articulate(pose = {}, amount) {
  const shape = pose.mouth || ((amount ?? pose.mouthLevel)>0 ? 'slightly_open' : 'closed');
  const level = unit(amount ?? pose.mouthLevel ?? ({wide:1, round:.72, slightly_open:.32}[shape]));
  const stopped = playbackStopped(pose);
  if (!stopped && shape === 'pressed') return {shape, gap:0, width:.84, jaw:0, round:0};
  if (stopped || level < .012 || shape === 'closed')
    return {shape:'closed', gap:0, width:1, jaw:0, round:0};
  const tone = unit(pose.mouthTone ?? .45);
  const jaw = unit(pose.jawLevel ?? level);
  // A spectral hint is not an alignment. Only use it as a small continuous
  // adjustment when exact phoneme timing isn't available.
  const round = shape === 'round' ? 1 : unit((.37-tone)*2.1) * .65;
  const narrow = shape === 'slightly_open';
  const width = 1 - round*.30 + (1-round)*(narrow ? .075 : .045)*level;
  const gap = unit((.82*level + .18*jaw) * (narrow ? .82 : 1.04));
  return {shape, gap, width, jaw, round};
}

// Coarticulation changes lip width and rounding independently of the audio
// envelope. Never delay aperture, consonant contact or silence. One per rig.
export function createLipTransition() {
  let previous, last;
  return (lips, now) => {
    const elapsed = now - last;
    last = now;
    if (!lips.gap) {
      previous = null;
      return lips;
    }
    if (previous && elapsed >= 0 && elapsed <= 160) {
      const blend = 1 - Math.exp(-elapsed / 42);
      lips = {...lips,
        width:previous.width + (lips.width-previous.width)*blend,
        round:previous.round + (lips.round-previous.round)*blend,
      };
    }
    previous = lips;
    return lips;
  };
}

// The same short sequence can be inspected in either preview. It is disabled
// on the main stage, whose only mouth source is real playback.
export function previewSpeech(ms) {
  const cues = [
    [0,'closed',0], [280,'pressed',0], [410,'wide',.88], [650,'slightly_open',.28],
    [790,'round',.66], [1060,'closed',0], [1410,'slightly_open',.45],
    [1580,'pressed',0], [1700,'wide',.72], [1890,'round',.51], [2120,'closed',0],
  ];
  const t = ms % 3000;
  const i = cues.findLastIndex(([start]) => start <= t);
  const [at,shape,target] = cues[i];
  const prior = cues[i-1]?.[2] || 0;
  const blend = Math.min(1, (t-at)/75);
  const mouthLevel = shape === 'pressed' || shape === 'closed' ? 0 : prior+(target-prior)*blend;
  return {mouth:shape, mouthLevel, mouthTone:shape==='round' ? .28 : .55, jawLevel:mouthLevel*.87};
}
