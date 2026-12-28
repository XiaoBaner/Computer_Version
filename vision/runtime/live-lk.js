// MediaPipe only seeds the previous frame. All displacements are measured from pixels.
// Keep the working set local to the vision worker; never retain the source image.
export function createLiveLK() {
  // Same anchors and four bilateral groups as vision/tools/lk_extract.py.
  const ids = [10,151,9,8,168,6,197,195,5,4,33,263,127,356,234,454,
    61,146,185,78,291,375,409,308,50,101,205,187,280,330,425,411];
  const radius = 4, count = (radius * 2 + 1) ** 2;
  const template = new Float32Array(count), gx = new Float32Array(count), gy = new Float32Array(count);
  let previous = null, spare = null, context = null;
  function reset() {
    previous = spare = context = null;
    template.fill(0); gx.fill(0); gy.fill(0);
  }

  function capture(image, w, h) {
    // Small single-channel input also supports deterministic offline replay.
    const gray = image.data?.length === w * h && image.width === w && image.height === h;
    const pyr = spare?.[0].w === w && spare[0].h === h ? spare : [0,1,2].map(level => {
      const width = w >> level, height = h >> level;
      return { w: width, h: height, pixels: new Uint8Array(width * height) };
    });
    const pixels = pyr[0].pixels;
    if (gray) {
      pixels.set(image.data);
    } else {
      if (context?.canvas.width !== w || context.canvas.height !== h) {
        const canvas = typeof OffscreenCanvas === "function"
          ? new OffscreenCanvas(w, h) : document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        context = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
      }
      context.drawImage(image, 0, 0, w, h);
      const rgba = context.getImageData(0, 0, w, h).data;
      for (let i = 0, j = 0; i < pixels.length; i++, j += 4) {
        pixels[i] = (77 * rgba[j] + 150 * rgba[j+1] + 29 * rgba[j+2]) >> 8;
      }
    }
    for (let level = 1; level < pyr.length; level++) {
      const { pixels: src, w: stride } = pyr[level-1];
      const { pixels: dst, w: width, h: height } = pyr[level];
      for (let y = 0; y < height; y++) {
        let k = y * stride * 2;
        for (let x = 0; x < width; x++, k += 2) {
          dst[y * width+x] = (src[k] + src[k+1] + src[k+stride] + src[k+stride+1] + 2) >> 2;
        }
      }
    }
    return pyr;
  }

  function sample(im, x, y) {
    const i = x | 0, j = y | 0, a = x - i, b = y - j;
    const k = i + j * im.w, p = im.pixels, m = k + im.w;
    return (1-b) * (p[k]*(1-a) + p[k+1]*a) + b * (p[m]*(1-a) + p[m+1]*a);
  }
  function inside(im, x, y) {
    return x >= radius+1 && y >= radius+1 && x < im.w-radius-2 && y < im.h-radius-2;
  }

  // Inverse compositional LK, translation per patch. Centering removes a uniform
  // brightness offset. Reject aperture ambiguity and photometric mismatches.
  function track(src, dst, x, y) {
    let dx = 0, dy = 0;
    for (let l = 2; l >= 0; l--) {
      const p = src[l], q = dst[l];
      const u = (x + 0.5) / (1 << l) - 0.5, v = (y + 0.5) / (1 << l) - 0.5;
      dx *= 2; dy *= 2;
      if (!inside(p, u, v)) {
        if (!l) return null;
        continue;
      }
      let xx = 0, xy = 0, yy = 0, sx = 0, sy = 0, k = 0;
      for (let j = -radius; j <= radius; j++) {
        for (let i = -radius; i <= radius; i++, k++) {
          const a = u+i, b = v+j;
          template[k] = sample(p,a,b);
          const g = gx[k] = (sample(p,a+1,b) - sample(p,a-1,b)) * 0.5;
          const h = gy[k] = (sample(p,a,b+1) - sample(p,a,b-1)) * 0.5;
          sx += g; sy += h;
          xx += g*g; xy += g*h; yy += h*h;
        }
      }
      xx -= sx*sx/count; xy -= sx*sy/count; yy -= sy*sy/count;
      const det = xx*yy - xy*xy;
      if (det <= count * (l ? 0.5 : 1.5) * (xx + yy)) {
        if (!l) return null;
        continue;
      }
      for (let it = 0; it < 8; it++) {
        const a = u+dx, b = v+dy;
        if (!inside(q,a,b)) return null;
        let ex = 0, ey = 0, total = 0, error = 0;
        k = 0;
        for (let j = -radius; j <= radius; j++) {
          for (let i = -radius; i <= radius; i++, k++) {
            const d = template[k] - sample(q,a+i,b+j);
            total += d; ex += gx[k]*d; ey += gy[k]*d; error += d*d;
          }
        }
        ex -= total*sx/count; ey -= total*sy/count;
        const mx = (yy*ex - xy*ey)/det, my = (xx*ey - xy*ex)/det;
        dx += mx; dy += my;
        if (mx*mx + my*my < 0.001 || it === 7) {
          if (!l && (error - total*total/count > count*225 || mx*mx + my*my > 0.64)) return null;
          break;
        }
      }
    }
    return { x: x+dx, y: y+dy };
  }

  // Bounded, deterministic two-point consensus, then least squares on inliers.
  // x' = a*x - b*y + tx, y' = b*x + a*y + ty.
  function headMotion(anchors, scale) {
    let best = [], bestError = Infinity;
    for (let i = 0; i < anchors.length; i++) {
      const p = anchors[i];
      for (let j = 0; j < i; j++) {
        const q = anchors[j], x = q.x-p.x, y = q.y-p.y;
        const dx = q.dx-p.dx, dy = q.dy-p.dy, den = x*x + y*y;
        if (den < (scale*0.3)**2) continue;
        const a = (dx*x + dy*y)/den, b = (dy*x - dx*y)/den;
        if (Math.abs(a) > 0.2 || Math.abs(b) > 0.25) continue;
        let error = 0;
        const good = [];
        for (const r of anchors) {
          const u = r.x-p.x, v = r.y-p.y;
          const e = (r.dx-p.dx-a*u+b*v)**2 + (r.dy-p.dy-b*u-a*v)**2;
          if (e <= 1.5**2) { good.push(r); error += e; }
        }
        if (good.length > best.length || (good.length === best.length && error < bestError)) {
          best = good; bestError = error;
        }
      }
    }
    if (best.length < 6 || best.length < 0.7 * anchors.length) return null;
    const mean = key => best.reduce((s, p) => s+p[key], 0) / best.length;
    const cx = mean("x"), cy = mean("y"), tx = mean("dx"), ty = mean("dy");
    let den = 0, dot = 0, cross = 0;
    for (const p of best) {
      const x = p.x-cx, y = p.y-cy;
      den += x*x + y*y;
      dot += x*p.dx + y*p.dy; cross += x*p.dy - y*p.dx;
    }
    if (den < best.length * (0.15*scale)**2) return null;
    return { cx, cy, tx, ty, a: dot/den, b: cross/den };
  }

  function update(image, faceLandmarks, t_ms, quality, speaking) {
    const start = performance.now();
    const diag = { t_ms, status: "", tracked: 0, total: ids.length, raw: null, residual: null,
      mouth: null, cheek: null, cost_ms: 0, vectors: [] };
    function finish(status, clear = false) {
      if (clear) reset();
      diag.status = status;
      diag.cost_ms = performance.now() - start;
      const lk = status === "tracking" ? { t_ms, mouth: diag.mouth, cheek: diag.cheek, mode: "fusion" } : null;
      return { lk, diag };
    }
    if (speaking) return finish("speaking", true);
    if (quality !== "good") return finish("quality", true);
    if (!faceLandmarks?.length) return finish("no_face", true);
    if (!Number.isFinite(t_ms)) return finish("gap", true);
    const iw = image?.videoWidth || image?.displayWidth || image?.width;
    const ih = image?.videoHeight || image?.displayHeight || image?.height;
    if (!(iw > 0 && ih > 0)) return finish("unavailable", true);
    const ratio = Math.min(1, 320 / Math.max(iw,ih));
    const w = Math.round(iw*ratio), h = Math.round(ih*ratio);
    const points = ids.map(id => {
      const p = faceLandmarks[id];
      return p?.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1
        ? { x: p.x*w, y: p.y*h } : null;
    });
    if (!points[10] || !points[11] || points.slice(0,16).filter(Boolean).length < 6) return finish("anchors", true);
    const distance = Math.hypot(points[10].x - points[11].x, points[10].y - points[11].y);
    if (distance < 20 || h < 32 || w < 32) return finish("too_small", true);
    let pyr;
    try {
      pyr = capture(image,w,h);
    } catch {
      return finish("unavailable", true);
    }
    const prev = previous;
    previous = { pyr, points, distance, t_ms, iw, ih };
    spare = prev?.pyr;
    if (!prev) return finish("warmup");
    if (prev.iw !== iw || prev.ih !== ih || prev.t_ms >= t_ms || t_ms-prev.t_ms > 450) return finish("gap");
    const anchors = [], local = [], scale = prev.distance;
    for (let i = 0; i < ids.length; i++) {
      const p = prev.points[i];
      if (!p || !points[i]) continue;
      const q = track(prev.pyr, pyr, p.x, p.y);
      if (!q) continue;
      const back = track(pyr, prev.pyr, q.x, q.y);
      if (!back || Math.hypot(back.x-p.x, back.y-p.y) >= 1) continue;
      diag.tracked++;
      (i < 16 ? anchors : local).push({ ...p, i, dx: q.x-p.x, dy: q.y-p.y });
    }
    if (!diag.tracked) return finish("texture");
    const head = headMotion(anchors,scale);
    if (!head) return finish("anchors");
    const groups = [[],[],[],[]], vectors = [];
    let raw = 0, residual = 0;
    for (const p of local) {
      const x = p.x-head.cx, y = p.y-head.cy;
      const rx = p.dx-head.tx-head.a*x+head.b*y;
      const ry = p.dy-head.ty-head.b*x-head.a*y;
      groups[(p.i-16)>>2].push(-ry/scale); // temporal.js uses positive upward.
      raw += Math.hypot(p.dx,p.dy); residual += Math.hypot(rx,ry);
      vectors.push({ x: p.x/w, y: p.y/h, dx: p.dx/w, dy: p.dy/h, rx: rx/w, ry: ry/h });
    }
    if (groups.some(g => g.length < 2)) return finish("coverage");
    const med = groups.map(g => {
      g.sort((a,b) => a-b);
      return (g[(g.length-1)>>1] + g[g.length>>1])/2;
    });
    diag.mouth = (med[0]+med[1])/2;
    diag.cheek = (med[2]+med[3])/2;
    diag.raw = raw / (local.length*scale);
    diag.residual = residual / (local.length*scale);
    diag.vectors = vectors;
    return finish("tracking");
  }

  return { update, reset };
}
