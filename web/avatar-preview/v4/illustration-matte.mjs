// Conservative local matte for illustrated portraits. Preserve author-provided alpha.
// Estimate the plate on an inset perimeter so narrow scan borders do not bias it.
// Only remove disconnected regions if they resemble a gap between outlined strands.
export function illustrationMatte(imageData) {
  const { data, width: w, height: h } = imageData || {};
  const n = w * h;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 ||
      n > 4096 ** 2 || data?.length !== n * 4) return null;
  let transparent = 0, visible = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 250) transparent++;
    if (data[i] > 16) visible++;
  }
  if (!visible) return null;
  if (transparent) return { method: 'alpha', data: new Uint8ClampedArray(data) };
  if (Math.min(w, h) < 16) return null;

  const inset = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  const samples = [];
  for (let x = inset; x < w - inset; x++) samples.push(inset * w + x, (h - inset - 1) * w + x);
  for (let y = inset; y < h - inset; y++) samples.push(y * w + inset, y * w + w - inset - 1);
  const bg = [0, 1, 2].map(c => {
    const values = samples.map(p => data[4 * p + c]).sort((a, b) => a - b);
    return values[values.length >> 1];
  });
  const distance = p => Math.max(Math.abs(data[p*4] - bg[0]),
    Math.abs(data[p*4+1] - bg[1]), Math.abs(data[p*4+2] - bg[2]));
  if (samples.filter(p => distance(p) <= 7).length < samples.length * 0.75) return null;

  // Ignore a thin, uniform frame, including its antialiased inner stroke.
  function trim(origin, step, stride, length) {
    for (let k = 0; k < inset; k++) {
      const start = origin + step * k;
      const ref = distance(start + (length >> 1) * stride);
      if (ref <= 14) return k;
      let same = 0;
      for (let j = inset; j < length - inset; j++) {
        if (Math.abs(distance(start + j * stride) - ref) <= 8) same++;
      }
      if (same < (length - inset * 2) * 0.98) return k;
    }
    return inset;
  }
  const left = trim(0, 1, w, h), right = w - 1 - trim(w - 1, -1, w, h);
  const top = trim(0, w, 1, w), bottom = h - 1 - trim((h - 1) * w, -w, 1, w);
  const diff = new Uint8Array(n), state = new Uint8Array(n);
  const queue = new Uint32Array(n);
  const directions = [-1, 1, -w, w];
  for (let p = 0; p < n; p++) diff[p] = distance(p);
  // 0 unknown, 1 visited, 2 plate. Flood all boundary seeds first.
  let tail = 0;
  function enqueue(p) {
    if (!state[p] && diff[p] <= 14) {
      state[p] = 1;
      queue[tail++] = p;
    }
  }
  for (let p = 0; p < n; p++) {
    const x = p % w, y = (p / w) | 0;
    if (x < left || x > right || y < top || y > bottom) state[p] = 2;
    else if (x === left || x === right || y === top || y === bottom) enqueue(p);
  }
  function visit(p) {
    if (p % w) enqueue(p - 1);
    if (p % w < w - 1) enqueue(p + 1);
    if (p >= w) enqueue(p - w);
    if (p < n - w) enqueue(p + w);
  }
  for (let head = 0; head < tail; head++) {
    state[queue[head]] = 2;
    visit(queue[head]);
  }
  if (tail < n * 0.08 || tail > n * 0.985) return null;
  // Require a region of plate colour with a dark contour close to the outside.
  // Do not let a newly removed opening seed any further internal holes.
  const reach = Math.max(3, Math.round(Math.min(w, h) * 0.045));
  for (let seed = 0; seed < n; seed++) {
    if (state[seed] || diff[seed] > 14) continue;
    tail = 0;
    enqueue(seed);
    let flat = 0, edges = 0, contrast = 0, near = false;
    for (let head = 0; head < tail; head++) {
      const p = queue[head];
      visit(p);
      if (diff[p] <= 3) flat++;
      for (const step of directions) {
        if (diff[p + step] <= 14) continue;
        edges++;
        if (diff[p + step] > 42) contrast++;
        if (near) continue;
        for (let j = 2; j <= reach; j++) {
          if ((step === -1 && p % w < j) || (step === 1 && p % w + j >= w)) break;
          if (state[p + step*j] === 2) { near = true; break; }
        }
      }
    }
    if (near && tail >= Math.max(16, n * 0.00006) && flat > tail * 0.52 && contrast > edges * 0.25) {
      for (let j = 0; j < tail; j++) state[queue[j]] = 3;
    }
  }
  const out = new Uint8ClampedArray(data);
  let kept = 0;
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (state[p] >= 2) { out[i + 3] = 0; continue; }
    kept++;
    if (diff[p] > 176 || p < w || p >= n - w || ! (p % w) || p % w === w-1) continue;
    let border = false, full = 0;
    for (const step of directions) {
      if (state[p + step] >= 2) border = true;
      else full = Math.max(full, diff[p + step]);
    }
    if (!border || full <= diff[p] + 12) continue;
    // Undo the original plate colour on the one-pixel coverage ramp.
    const a = Math.max(0.14, diff[p] / full);
    for (let c = 0; c < 3; c++) out[i+c] = bg[c] + (data[i+c] - bg[c]) / a;
    out[i+3] = Math.round(255 * a);
  }
  return kept >= n * 0.015 ? { method: 'solid', data: out } : null;
}
