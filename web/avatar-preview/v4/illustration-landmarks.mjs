// Conservative local detector for single, near-frontal illustrated faces.
// It looks for a lip mark inside a connected warm region and a *pair* of
// contrasting eyes with cheek/bridge support, in the rotated face frame.
// The score describes template fit, not a probability. Abstain on ties or
// unsupported palettes; never silently substitute a position from image size.
function regions(mask, width, minArea) {
  const queue = new Int32Array(mask.length);
  const out = [];
  for (let k = 0; k < mask.length; k++) {
    if (!mask[k]) continue;
    let x0 = width, x1 = 0, y0 = mask.length, y1 = 0, size = 1;
    queue[0] = k;
    mask[k] = 0;
    for (let j = 0; j < size; j++) {
      const i = queue[j], x = i % width, y = Math.floor(i / width);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      if (x && mask[i - 1]) { mask[i - 1] = 0; queue[size++] = i - 1; }
      if (x + 1 < width && mask[i + 1]) { mask[i + 1] = 0; queue[size++] = i + 1; }
      if (mask[i - width]) { mask[i - width] = 0; queue[size++] = i - width; }
      if (mask[i + width]) { mask[i + width] = 0; queue[size++] = i + width; }
    }
    if (size >= minArea) out.push({ x0, y0, w:x1 - x0 + 1, h:y1 - y0 + 1, size });
  }
  return out.sort((a,b) => b.size - a.size);
}

const unit = n => Math.max(0, Math.min(1, n));

function findFeatures(face, image, skin, hits) {
  const { width, height, data } = image;
  const { x0, y0, w, h } = face;
  const lum = i => (data[i * 4] + 2 * data[i * 4 + 1] + data[i * 4 + 2]) / 4;
  const red = i => data[i * 4] - data[i * 4 + 1];
  const idx = (x,y) => (x0 + x) + (y0 + y) * width;
  let base = 0, tint = 0, n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = idx(x,y);
    if (skin[i]) { base += lum(i); tint += red(i); n++; }
  }
  if (!n) return;
  base /= n; tint /= n;
  const marks = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = idx(x,y);
    if (data[4*i+3] >= 160 && (red(i) > tint + 19 || lum(i) < base - 60)) marks[y*w+x] = 1;
  }
  for (const mark of regions(marks, w, 4).slice(0, 32)) {
    const { w:mw, h:mh } = mark;
    const mx = x0 + mark.x0 + mw/2, my = y0 + mark.y0 + mh/2;
    if (mw < w*.055 || mw > w*.4 || mh > mw*1.1 || mark.size < mw*mh*.23 ||
        mark.x0 < 1 || mark.x0 + mw >= w || my < y0 + .34*h || my > y0 + .92*h) continue;
    let ring = 0;
    for (let k = 0; k < 16; k++) {
      const a = k*Math.PI/8;
      ring += skin[Math.floor(mx+mw*.66*Math.cos(a)) + width*Math.floor(my+(.56*mh+.16*mw)*Math.sin(a))] || 0;
    }
    if (ring < 12) continue;
    let best = null;
    // The lip centre is the origin. Search rotation, span and mouth height
    // jointly so a tilted face does not get horizontal eye boxes.
    for (let d = Math.max(12, .36*w, mw*1.45); d <= Math.min(.78*w, mw*7); d *= 1.075) {
      for (let deg = -36; deg <= 36; deg += 4) {
        const u = d * Math.cos(deg*Math.PI/180), v = d * Math.sin(deg*Math.PI/180);
        for (let t = .39; t <= .99; t += .05) for (const s of [0,-.05,.05,-.1,.1]) {
          const cx = mx + v*t + u*s, cy = my - u*t + v*s;
          const pixel = (x,y) => Math.floor(cx + x*u - y*v) + width*Math.floor(cy + x*v + y*u);
          const extent = .62*u + .24*Math.abs(v);
          if (cx < extent || cx+extent >= width || cy-.62*Math.abs(v)-.12*u < 0 ||
              cy+.62*Math.abs(v)+.31*u >= height) continue;
          const bridge = skin[pixel(0,.18)] + skin[pixel(-.2,.22)] + skin[pixel(.2,.22)] + skin[pixel(0,.31)];
          if (bridge < 3) continue;
          function eye(x) {
            let dark = 0, cheek = 0, light = 0;
            for (const dx of [-.12,-.06,0,.06,.12]) {
              const a = pixel(x+dx,-.12), b = pixel(x+dx,-.04), c = pixel(x+dx,.04);
              if (data[4*b+3] < 155) return 0;
              dark += unit((base - lum(a))/115) + unit((base - lum(b))/105) + unit((base - lum(c))/105);
              cheek += skin[pixel(x+dx,.24)] || 0;
              light += unit((lum(pixel(x+dx,.12)) - base + 95)/85);
            }
            if (cheek < 2) return 0;
            return .65*dark/15 + .2*cheek/5 + .15*light/5;
          }
          const l = eye(-.5);
          if (l < .57) continue;
          const r = eye(.5);
          if (r < .57) continue;
          const score = (l+r)/2 - Math.abs(l-r)*.22 + (ring-16)*.01 + (bridge-4)*.02
            - Math.abs(t-.62)*.13 - Math.abs(s)*.24 - Math.abs(d/w-.54)*.12;
          if (!best || score > best.score) best = { score, cx, cy, u, v };
        }
      }
    }
    if (best) {
      const {score,cx,cy,u,v} = best;
      const point = (x,y) => ({x:x/width, y:y/height});
      // Lashes can bias the match above an iris. Refine within a small disc
      // using pigmented iris pixels, without assuming a particular eye colour.
      const iris = (x,y) => {
        const radius = .22 * Math.hypot(u,v);
        let dx = 0, dy = 0, sum = 0;
        for (let j = Math.max(0,Math.floor(y-radius)); j < Math.min(height,y+radius); j++) {
          for (let k = Math.max(0,Math.floor(x-radius)); k < Math.min(width,x+radius); k++) {
            const i = j*width + k, r = data[i*4], g = data[i*4+1], b = data[i*4+2];
            if (data[i*4+3] < 160 || skin[i]) continue;
            const colour = Math.max(r,g,b) - Math.min(r,g,b);
            const weight = unit((colour-15)/30) * unit((base-lum(i))/55) * unit((lum(i)-35)/60)
              * unit(1 - ((k-x)**2 + (j-y)**2) / (radius*radius));
            dx += weight * (k-x); dy += weight * (j-y); sum += weight;
          }
        }
        return sum < .12*radius*radius ? point(x,y) : point(x + dx/sum,y + dy/sum);
      };
      hits.push({ confidence:score, anchors:{ leftEye:iris(cx-u/2,cy-v/2),
        rightEye:iris(cx+u/2,cy+v/2), mouth:point(mx,my) } });
    }
  }
}

export function locateIllustrationFace(image) {
  const { width, height, data } = image || {};
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 24 || height < 24 ||
      width > 1600 || height > 1600 || data?.length !== 4*width*height) return null;
  const skin = new Uint8Array(width*height);
  for (let i = 0; i < skin.length; i++) {
    const r = data[4*i], g = data[4*i+1], b = data[4*i+2];
    skin[i] = data[4*i+3] > 160 && r > 115 && r-g > 5 && r-b > 7 && g-b < 50 && r-g < 82;
  }
  const hits = [];
  const candidates = regions(skin.slice(),width,200)
    .filter(f => f.w >= 22 && f.h >= 18 && f.h/f.w > .55 && f.h/f.w < 1.85 && f.size > f.w*f.h*.2);
  for (const f of candidates.slice(0,10)) findFeatures(f,image,skin,hits);
  hits.sort((a,b) => b.confidence - a.confidence);
  if (!hits.length || hits[0].confidence < .68 || hits[1]?.confidence > hits[0].confidence - .07) return null;
  return hits[0];
}
