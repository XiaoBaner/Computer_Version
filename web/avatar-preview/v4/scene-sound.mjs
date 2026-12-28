// Local recordings only. Every row describes a near surface, a reflection
// from another direction, and a moving band of air. The bed and wind levels
// come from the existing scene-life mix, already scaled for conversation.
//                       near LPF  distant track   band Hz   level   pan   air Hz
export const SPACE = Object.freeze({
  lake:   [5100, 'default', 1380, .17, -.46, 330],
  dian:   [6500, 'default',  745, .28,  .59, 250],
  room:   [3200, 'default',  440, .11,  .38, 180],
  forest: [5400, 'rain',    3850, .14, -.55, 700],
  hills:  [4350, 'quiet',    510, .33,  .60, 365],
  fog:    [1400, 'lake',     680, .25, -.36, 195],
  dawn:   [6100, 'lake',    2150, .34,  .48, 590],
  sunset: [3420, 'quiet',    680, .27, -.52, 280],
  night:  [1940, 'default', 1450, .13,  .50, 260],
  city:   [2490, 'quiet',    240, .36, -.62, 205],
  urban:  [3300, 'rain',     740, .17,  .52, 300],
  rain:   [7200, 'default', 1620, .26, -.57, 460],
  rainy:  [3850, 'quiet',    340, .34,  .61, 280],
  snow:   [1160, 'default',  410, .20, -.44, 185],
});

function retarget(param, target, at, tau) {
  // Multiple DOM changes can share one Web Audio render quantum. Only the
  // final destination at that instant should survive in the automation list.
  param.cancelScheduledValues?.(at);
  param.setTargetAtTime(target, at, tau);
}

export function glide(param, target, at, tau) {
  if (target === 0 && param.cancelAndHoldAtTime && param.linearRampToValueAtTime) {
    param.cancelAndHoldAtTime(at);
    param.linearRampToValueAtTime(0, at + Math.min(.9, tau * 3));
  } else {
    if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(at);
    retarget(param, target, at, tau);
  }
}

// Match the final sample to the start of the next cycle. The four mono files
// are 11.3–24 seconds long and three have non-zero samples at their edges.
export function joinLoop(ctx, buffer) {
  const n = buffer.length, hz = buffer.sampleRate;
  if (!(n > 0 && hz > 0 && buffer.numberOfChannels > 0)) return buffer;
  const overlap = Math.min(Math.round(.22 * hz), Math.floor(n / 4));
  if (overlap < 2) return buffer;
  const loop = ctx.createBuffer(buffer.numberOfChannels, n - overlap, hz);
  for (let ch = 0; ch < buffer.numberOfChannels; ++ch) {
    const src = buffer.getChannelData(ch), out = loop.getChannelData(ch);
    out.set(src.subarray(overlap));
    const offset = out.length - overlap;
    for (let i = 0; i < overlap; ++i) {
      const phase = i * Math.PI / (2 * (overlap - 1));
      out[offset + i] = src[n - overlap + i] * Math.cos(phase) + src[i] * Math.sin(phase);
    }
  }
  return loop;
}

// Oscillators modulate parameters below 0.2 Hz, never an audible output.
function drift(ctx, param, hz, amount) {
  if (!ctx.createOscillator) return;
  const osc = ctx.createOscillator(), depth = ctx.createGain();
  osc.frequency.value = hz;
  depth.gain.value = amount;
  osc.connect(depth).connect(param);
  osc.start();
}

function layer(ctx, output, filterType, panHz, width) {
  const filter = ctx.createBiquadFilter(), level = ctx.createGain();
  filter.type = filterType;
  filter.Q.value = filterType === 'lowpass' ? -3 : .67;
  level.gain.value = 0;
  filter.connect(level);
  const pan = ctx.createStereoPanner?.();
  if (pan) {
    level.connect(pan).connect(output);
    drift(ctx, pan.pan, panHz, width);
  } else level.connect(output);
  return { filter, level, pan };
}

function loopSource(ctx, buffer, rate, offset) {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = true;
  if (src.playbackRate) src.playbackRate.value = rate;
  src.start(0, buffer.duration * offset);
  return src;
}

export function createSceneSound(ctx, buffers, output) {
  const available = Object.keys(buffers).filter(k => buffers[k]);
  if (!available.length) throw new Error('本地环境声未能载入');
  const near = layer(ctx, output, 'lowpass', .031, .045);
  const far = layer(ctx, output, 'bandpass', .051, .14);
  const air = layer(ctx, output, 'bandpass', .075, .24);
  const gust = ctx.createGain(), curtain = ctx.createGain();
  curtain.connect(far.filter);
  const routes = [];
  let windBuffer;
  // Four one-time loop sources feed two independent sends. A fifth source
  // has a different start, time scale and spectrum for passing gusts.
  for (const [i, key] of available.entries()) {
    const loop = joinLoop(ctx, buffers[key]);
    if (!windBuffer || key === 'default') windBuffer = loop;
    const src = loopSource(ctx, loop, [.962, .987, 1.013, 1][i] || 1, .07 + .14 * i);
    const front = ctx.createGain(), back = ctx.createGain();
    front.gain.value = back.gain.value = 0;
    src.connect(front).connect(near.filter);
    src.connect(back).connect(curtain);
    routes.push({ key, front, back });
  }
  loopSource(ctx, windBuffer, .79, .81).connect(gust).connect(air.filter);
  drift(ctx, gust.gain, .067, .24);
  drift(ctx, gust.gain, .133, .13);
  let scene = '', lastGust = -Infinity, ducked = false;

  function update(mix, immediate = false) {
    const now = ctx.currentTime;
    const [cut, other, band, reflection, side, wind] = SPACE[mix.scene] || SPACE.lake;
    const swap = scene !== mix.scene;
    if (swap) {
      scene = mix.scene;
      const fade = immediate ? .012 : .26;
      const key = available.includes(mix.ambience) ? mix.ambience : available[0];
      const echo = available.includes(other) && key !== other ? other : available.find(x => x !== key);
      for (const route of routes) {
        // Same time constant for outgoing and incoming buses keeps the
        // sum bounded even if the user picks several scenes in one second.
        retarget(route.front.gain, route.key === key ? 1 : 0, now, fade);
        retarget(route.back.gain, route.key === echo ? 1 : 0, now, fade);
      }
      for (const [bus, hz, pan] of [[near, cut, -side * .24], [far, band, side], [air, wind, side * .47]]) {
        glide(bus.filter.frequency, hz, now, fade);
        if (bus.pan) glide(bus.pan.pan, pan, now, fade);
      }
      for (const bus of [gust, curtain]) {
        bus.gain.cancelScheduledValues?.(now);
        glide(bus.gain, 1, now, .17);
      }
      lastGust = -Infinity;
    }
    // One dialogue envelope sits downstream of the scene crossfade. Never
    // apply master gain here. Fast attenuation, more relaxed recovery.
    const tau = immediate || !mix.ambienceGain ? .012
      : mix.ducking ? .032 : ducked || swap ? .27 : .075;
    ducked = mix.ducking;
    glide(near.level.gain, mix.ambienceGain, now, tau);
    glide(far.level.gain, mix.ambienceGain * reflection, now, tau);
    glide(air.level.gain, mix.windGain * .55, now, tau);
  }

  function stir() {
    const now = ctx.currentTime;
    if (now - lastGust < 3.2) return;
    lastGust = now;
    // Match the visual breeze duration. An indoor curtain gets only the
    // distant reflection, as the room profile has no outdoor wind.
    const param = scene === 'room' ? curtain.gain : gust.gain;
    param.setTargetAtTime(1.75, now, .46);
    param.setTargetAtTime(1, now + 1.3, .43);
  }

  return { update, stir };
}
