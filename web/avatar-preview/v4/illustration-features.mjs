// Inverse map a feature in eye-line coordinates. Source colours, including
// the seam at full closure, are taken from the artwork itself.
const sat = t => Math.max(0,Math.min(1,t));
const smooth = t => { t = sat(t); return t*t*(3-2*t); };

export function preparePatch(src, w, h, axes, kind) {
  const d = axes.span, c = axes.cos, s = axes.sin;
  const eye = kind !== 'mouth';
  const cx = (w-1)/2, cy = (h-1)/2;
  const idx = (u,v) => 4*(Math.round(Math.min(h-1, Math.max(0,cy+d*(u*s+v*c))))*w+
    Math.round(Math.min(w-1,Math.max(0,cx+d*(u*c-v*s)))));
  // Learn the local skin colour on both sides of the lip, or just below
  // the lashes. Median per channel avoids sampling a single strand of hair.
  const samples = [];
  for (let i=-8;i<=8;i++) for (const v of (eye ? [.217,.24] : [-.195,.192])) {
    const p = idx(i*.018,v);
    if (src[p+3] > 180) samples.push(p);
  }
  const skin = [0,1,2].map(k=>samples.map(p=>src[p+k]).sort((a,b)=>a-b)[samples.length>>1] ?? 0);
  const grey = p => (src[p]+2*src[p+1]+src[p+2])*.25;
  const base = (skin[0]+skin[1]*2+skin[2])*.25;
  const ink = [], bangs = [], outline = [];
  const lidCoordinate = u => ((kind === 'leftEye' ? -u : u)-.039)/.275;
  const topLash = t => .024 + .027*t - .149*Math.max(0,1-t*t);
  // Locate the strongest original contour for every column. An open
  // laughing mouth and a one-line mouth need different rest deformations.
  let solid = 0, dark = 0, cols = 0, extent = .10;
  let pinkRun = 0, longestPink = 0, previousPink = 0;
  const steps = Math.max(20,Math.min(128,Math.round(d*.6)));
  const bound = eye ? .31 : .275;
  for (let i=0;i<=steps;i++) {
    const u = (i/steps*2-1)*bound;
    let best = Infinity, mix = 0, p0 = 0, top = 1, bottom = -1, pinkY = null;
    for(let j=-16;j<=15;j++) {
      const v = j * (eye ? .015 : .012);
      const p = idx(u,v);
      const value = grey(p);
      if (src[p+3]<140) continue;
      // Watercolour lip lines can be redder than skin without being much
      // darker. Require local contrast in both channels, near the anchor.
      const red = src[p]-src[p+1] - (skin[0]-skin[1]);
      const pink = !eye && Math.abs(v)<.12 && red>=10 && base-value>4;
      const score = value + Math.abs(v+(eye ? .11 : .04))*105 - (pink ? Math.min(red*.5,12) : 0);
      if (score < best) { best = score; p0 = p; }
      if (pink && (pinkY===null || Math.abs(v)<Math.abs(pinkY))) pinkY=v;
      if (base-value > 23 || red>29 || pink) {
        mix++; top=Math.min(top,v); bottom=Math.max(bottom,v);
      }
    }
    ink.push(p0);
    if (eye) {
      // Only let an overhanging lock mask the lids when the column
      // continues into a darker region above the eye.
      const limit = topLash(lidCoordinate(u)) + .089;
      // An off-centre anchor can put the upper lash at -.3. Treat
      // only a continuous strand entering from above the eyes as hair.
      let v = -.391;
      for (; v<limit; v+=.012) {
        const p = idx(u,v);
        if (src[p+3]<150 || grey(p)>base-32) break;
      }
      bangs.push(v);
      // Find the eye slit itself, not a brow above it. White paper in the
      // sclera can be brighter than the skin even in a softly painted iris.
      let hi = 1, lo = -1, lashInk = p0, strength = 0;
      for (let j=-35; j<=27; j++) {
        const y=j*.01;
        const p=idx(u,y), contrast=base-grey(p);
        if (src[p+3]<160 || (contrast<22 && contrast>-12)) continue;
        if (y<-.13 && hi===1) {
          // A strip of skin separating an eyebrow from the iris.
          let gap=0;
          for (let z=j+1; z<=-6; z++) {
            const delta=base-grey(idx(u,z*.01));
            gap=delta<22 && delta>-12 ? gap+1 : 0;
            if (gap>=4) break;
          }
          if (gap>=4) continue;
        }
        hi=Math.min(hi,y); lo=y;
        if (y<.07 && contrast>strength) { strength=contrast; lashInk=p; }
      }
      outline.push({u,hi,lo,lashInk,strength});
    }
    if (mix >= 2) extent = Math.max(extent,Math.abs(u));
    if (Math.abs(u)<.105) {
      cols++; solid+=Math.max(0,bottom-top);
      if (best<Infinity && grey(p0)<base-18) dark++;
      // Isolated freckles, gradient noise and cheek colour do not form a
      // contiguous narrow feature across the center of the lips.
      if (pinkY!==null && bottom-top<.11) {
        pinkRun=Math.abs(pinkY-previousPink)<.037 ? pinkRun+1 : 1;
        previousPink=pinkY;
        longestPink=Math.max(longestPink,pinkRun);
      } else pinkRun=0;
    }
  }
  const aperture = solid/Math.max(1,cols);
  const hasInk = dark >= cols*.4 || (!eye && longestPink>=Math.max(5,cols*.60));
  const radius = eye ? .298 : Math.max(.155,Math.min(.264,extent+.014));
  // Measure each side independently so a tall eye and a foreshortened one
  // retain their original proportions. Reject detached marks and fringe.
  const slit = outline.filter(p=>p.hi<.09 && p.lo>-.09 && p.lo-p.hi>.025);
  function quantile(a,f,otherwise) {
    if (!a.length) return otherwise;
    a.sort((x,y)=>x-y);
    return a[Math.floor((a.length-1)*f)];
  }
  const reliable = slit.length>=steps*.34;
  const inner = slit.filter(p=>Math.abs(p.u)<.10);
  const lidLeft = reliable ? Math.max(-.32,slit[0].u-.015) : -.275;
  const lidRight = reliable ? Math.min(.32,slit.at(-1).u+.015) : .275;
  const lidTop = quantile(inner.map(p=>p.hi),.18,-.125);
  const lidBase = quantile(inner.map(p=>p.lo),.82,.195);
  const corner = (lidLeft+lidRight)/2;
  const inkSample = slit.filter(p=>p.strength>25).sort((a,b)=>b.strength-a.strength);
  const lashColour = inkSample[Math.floor(inkSample.length*.18)]?.lashInk;
  const thin = !eye && hasInk && aperture<.066;
  const lipSample = ink.filter(p=>grey(p)<base-6 || src[p]-src[p+1]>skin[0]-skin[1]+8);
  const lipInk = lipSample[Math.floor(lipSample.length/2)];
  // The untouched area stays transparent in the compositing pass. Keep
  // the entire footprint opaque inside each feature even when the new
  // pixel happens to equal the old one: filtering across isolated holes
  // would let the old iris or mouth leak through at fractional scales.
  const footprint = new Uint8Array(w*h);
  const dst = new Uint8ClampedArray(src.length);
  function render({open=1,wide=1,smile=0,round=0,gx=0,gy=0,brow=0,knit=0}) {
    dst.set(src);
    footprint.fill(0);
    const opening = sat(open);
    if (thin && !opening && !smile && wide===1) return dst;
    const shut = eye ? 1-opening : 1-smooth(opening/.62);
    for (let y=1;y<h-1;y++) for(let x=1;x<w-1;x++) {
      const q = (y*w+x)*4;
      const u = ((x-cx)*c+(y-cy)*s)/d, v = ((y-cy)*c-(x-cx)*s)/d;
      const a = Math.abs(u);
      if (a>.37 || v<-.409 || v>.30 || src[q+3]<100) continue;
      let browWeight = eye && (brow || knit) ? smooth((.36-a)/.15)
        * smooth((.148-Math.abs(v+.257))/.10) : 0;
      // The temporal corner sits slightly further from the iris than the nasal corner.
      const t = !eye ? 0 : !reliable ? lidCoordinate(u) :
        (kind==='leftEye'?-1:1)*(u-corner)*2/(lidRight-lidLeft);
      const arc = Math.max(0,1-t*t);
      const edgeY = .014+.013*t;
      const upperLash = edgeY+(lidTop-edgeY)*arc;
      const lowerY = edgeY+(lidBase-edgeY)*Math.sqrt(arc);
      const closedLash = edgeY+(lidTop*.22+lidBase*.78-edgeY)*arc - .015*smooth((t-.73)/.28);
      const lash = upperLash+(closedLash-upperLash)*shut;
      const lowerLid = lowerY+(closedLash-lowerY)*shut*shut;
      // Keep eyebrow motion independent of the upper lashes under a blink.
      if (browWeight) browWeight *= smooth((upperLash-.074-v)/.048);
      const profile = eye && outline[Math.round(sat((u/bound+1)*.5)*steps)];
      const edge = eye ? smooth((1.155-Math.abs(t))/.115)
        * smooth((v-Math.min(upperLash,profile.hi)+.053)/.037)
        * smooth((Math.max(lowerY,profile.lo)+.051-v)/.035)
        : smooth((radius+.084-a)/.073)*smooth((.23-Math.abs(v))/.055);
      if (edge < .001 && !browWeight) continue;
      const k = u / (radius * wide);
      const arch = Math.max(0,1-k*k);
      const seam = .025*arch - .017 - smile*(.85-arch);
      let su = u/wide, sv, cover;
      if (eye) {
        const weight = smooth((.205-a)/.10)*smooth((.145-Math.abs(v))/.08);
        su -= gx*.068*weight;
        sv = v - gy*.043*weight;
        // Eyelids occlude a stationary iris. A blink must not squash it.
        const iris = smooth((v-lash+.008)/.019) * smooth((lowerLid+.013-v)/.027) * smooth(opening/.09);
        cover = 1-(1-iris)*smooth(shut/.30);
      } else if (thin) {
        // A stroke is the outline, not an image of the interior. Enlarging
        // it vertically would duplicate its corners above the upper lip.
        sv=v;
        cover=0;
      } else {
        const stretch = opening*.245/Math.max(.038,aperture);
        sv = (v-seam-.032*opening)/Math.max(.045,stretch);
        cover = smooth((Math.min(.188,aperture*.76+.022)-Math.abs(sv))/.027)
          * smooth(opening/.16) * smooth((1.07-Math.abs(k))/.11);
      }
      if (browWeight) {
        const inner=kind==='leftEye' ? u : -u;
        const lift=.081*brow + .074*knit*(smooth((inner+.17)/.36)-.36);
        sv += (Math.min(upperLash-.085, v + lift) - sv)*browWeight;
        cover += (1-cover)*browWeight;
      }
      const sx = Math.max(0,Math.min(w-1.001,cx+d*(su*c-sv*s)));
      const sy = Math.max(0,Math.min(h-1.001,cy+d*(su*s+sv*c)));
      const ix = Math.floor(sx), iy = Math.floor(sy);
      const i0 = (iy*w+ix)*4, i1=i0+4*w;
      const tx=sx-ix, ty=sy-iy;
      const column = Math.round(sat((su/bound+1)*.5)*steps);
      const col = eye ? (lashColour ?? ink[column]) :
        thin && grey(ink[column])>base-6 ? (lipInk ?? ink[column]) : ink[column];
      const pen = eye ? .010+.012*arc+.009*t : .010*(.45+.55*arch);
      // Let the jaw descend further than the upper lip rises. Rounded
      // vowels open in an oval, while wide vowels stretch the corners.
      const expansion = thin ? .106*opening*(arch+round*(Math.sqrt(arch)-arch)) : 0;
      const lipY = v-seam-.032*opening;
      const core = thin ? smooth(.5+(expansion-pen*.6-Math.abs(lipY))*d) * smooth(opening/.26) : 0;
      const tongue = core ? smooth((lipY/Math.max(.001,expansion)-.20+.33*arch-.31*round)*3.3) : 0;
      const contour = eye ? Number(hasInk) * smooth(.5+(pen-Math.abs(v-lash))*d*.72)
        *smooth((1.035-Math.abs(t))/.20) * smooth(shut/.23) : thin ? smooth(.5+(pen+expansion-Math.abs(v-seam-.032*opening))*d)
        * smooth((1-Math.abs(k))/.15) : hasInk ? smooth(.5+(pen-Math.abs(v-seam))*d)
        * smooth((1-Math.abs(k))/.14) * shut : 0;
      // Keep overhanging hair stationary even when the gaze moves.
      const hairLine = eye ? bangs[Math.round(sat((u/bound+1)*.5)*steps)] : 0;
      const fringe = eye && hairLine>-.241 ? smooth((hairLine+.015-v)/.049) : 0;
      const alpha = eye ? Math.max(browWeight,edge)*(1-fringe) : edge;
      footprint[q>>>2]=Math.min(255,Math.ceil(alpha*765));
      for (let ch=0;ch<3;ch++) {
        const upper = src[i0+ch]*(1-tx)+src[i0+4+ch]*tx;
        const lower = src[i1+ch]*(1-tx)+src[i1+4+ch]*tx;
        const pigment = upper*(1-ty)+lower*ty;
        const shade = eye ? 1-(ch===0 ? .019 : .047)*smooth((lash-v)/.23) : 1;
        // The pale iris and sclera can match skin luminance. Preserve only
        // small per-channel variations in the exposed lid texture.
        const delta = eye ? Math.abs(src[q+ch]-skin[ch])/11 : Math.abs(grey(q)-base)/19;
        const neutral = skin[ch]*shade + (src[q+ch]-skin[ch])*smooth(1-delta);
        let value = neutral + cover*(pigment-neutral);
        // Keep the artist's outline. Shade the new cavity and a curved
        // tongue from the sampled lip and skin palette, never flat black.
        let paint=src[col+ch];
        if (core) {
          const cavity=paint*.30+skin[ch]*(ch===0 ? .18 : ch===1 ? .055 : .092);
          const reflected=skin[ch]*(ch===0 ? .77 : ch===1 ? .34 : .42);
          paint+=core*(cavity+(reflected-cavity)*tongue-paint);
        }
        value+=contour*(paint-value);
        dst[q+ch] += (value-src[q+ch])*alpha;

      }
    }
    return dst;
  }
  return { render, aperture, hasInk, footprint };
}
