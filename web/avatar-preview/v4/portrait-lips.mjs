import { expressionCue } from './face-performance.mjs';
import { articulate, createLipTransition } from './articulation.mjs';

// A local, continuous inverse map around the existing lip contour. One cached
// source per portrait. The lips meet at their original seam when playback stops.
const patches = new WeakMap();
const ease = x => { x=Math.max(0,Math.min(1,x)); return x*x*(3-2*x); };

// The original viseme is much wider open than a conversational vowel.
// Use only its inner surfaces: the incisal plane stays attached to the skull,
// while the tongue follows the changing lip aperture. Never transfer the
// texture to a user photo, or require an image load to begin speaking.
let atlas, requested = false;
function requestInterior() {
  if (requested || typeof Image === 'undefined') return;
  requested = true;
  const image = new Image();
  image.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 96;
      canvas.height = 60;
      const c = canvas.getContext('2d');
      c.drawImage(image,500,500,96,60,0,0,96,60);
      const pixels = c.getImageData(0,0,96,60).data;
      if (pixels[(22*96+48)*4+3] > 240) atlas = pixels;
    } catch { /* Keep the procedural interior if canvas readback is blocked. */ }
  };
  image.src = '/assets/avatar/psyche-v1/mouths/wide.png';
}

function interiorAt(x,y,k) {
  const j=x|0, i=y|0, p=(i*96+j)*4+k;
  const s=x-j, t=y-i;
  return (atlas[p]*(1-s)+atlas[p+4]*s)*(1-t)+
    (atlas[p+384]*(1-s)+atlas[p+388]*s)*t;
}

function samplePatch(image, f) {
  const rx=Math.ceil(f.radius*1.64), ry=Math.ceil(f.radius*1.1);
  const below=Math.ceil(f.radius*1.85);
  const left=f.x-rx, top=f.mouth-ry, w=2*rx+1, h=ry+below+1;
  const canvas=document.createElement('canvas');
  canvas.width=w; canvas.height=h;
  const c=canvas.getContext('2d',{willReadFrequently:true});
  c.drawImage(image,-left,-top);
  const src=c.getImageData(0,0,w,h).data;
  const frame=c.createImageData(w,h);
  // Refine the coarse arc against the dark lip seam and smooth the samples.
  const line=Array.from({length:w},(_,x)=>{
    const guess=ry-f.arc*((x-rx)/f.radius)**2;
    let best=Infinity, selected=guess;
    for(let y=Math.round(guess)-4;y<=Math.round(guess)+4;y++) {
      const i=4*(y*w+x);
      const score=src[i]*.36 + src[i+1]*.64 + Math.abs(y-guess)*4;
      if (score<best) {best=score; selected=y;}
    }
    return selected;
  });
  const seam=line.map((_,i)=>i<2 || i>=w-2 ? line[i] :
    (line[i-2]+2*line[i-1]+3*line[i]+2*line[i+1]+line[i+2])/9);
  const labial=src[4*((Math.round(seam[rx])+6)*w+rx)];
  const warmth=.92+.16*ease((labial-119)/95);
  return {canvas,c,src,frame,left,top,w,h,rx,ry,seam,warmth,transition:createLipTransition()};
}

export function paintPortraitLips(ctx,image,f,pose,amount) {
  if (f.lid) requestInterior();
  const textured = f.lid && atlas;
  const raw=articulate(pose,amount);
  const {smile,accent,asym=0}=pose.affect || expressionCue(pose.expression);
  const liftCorners = smile*.105 + accent*.024;
  let patch=patches.get(image);
  if (!raw.gap && !liftCorners && raw.shape!=='pressed') {
    patch?.transition(raw,pose.now);
    return;
  }
  if (!patch) { patch=samplePatch(image,f); patches.set(image,patch); }
  const {shape,gap,width,jaw,round}=patch.transition(raw,pose.now);
  const {canvas,c,src,frame,left,top,w,h,rx,ry,seam}=patch;
  const dst=frame.data;
  const radius=f.radius;
  const press=shape==='pressed';
  const rounding=round*ease(gap*3);
  // The playback meter already smooths its spectral estimate. A bright,
  // noisy onset can expose the upper teeth without opening the jaw as
  // far as a vowel. Explicit round and closed shapes always take priority.
  const spread=gap && shape!=='round' ? ease(((pose.mouthTone??.45)-.53)/.35) : 0;
  const widthScale=1+(width-1)*(press ? .275 : ease(gap*3)*.83)+.027*smile+.044*spread*ease(gap*4);
  const height=radius*(.344*gap+.093*jaw)*(1+.115*rounding-.16*spread);
  const drop=radius*.091*jaw;
  const angle=asym*.022+accent*.009;
  const shine=ease((gap-.16+.062*spread)/.45)*(1-round*.94);
  const relax=ease(gap*2.8);
  const archLift = textured ? .045*spread+.058*Math.max(0,smile)+.035*gap : 0;
  dst.set(src);
  for (let x=1;x<w-1;x++) {
    const dx=(x-rx)/radius;
    const u=dx/widthScale;
    // The aperture contracts faster than the outer contour when the lips
    // purse. The corners remain in contact while the centre protrudes.
    const inner=u/(1-(textured ? .43 : .26)*rounding);
    const envelope=Math.max(0,1-inner*inner);
    const arch=envelope ** (.86+(textured ? -.11 : -.18)*rounding);
    const opening=height*arch;
    const lift=opening*(.23+.13*rounding+.035*spread+archLift-.046*ease(1-Math.abs(inner)*4));
    const edge=ease((1.55-Math.abs(dx))/.56);
    const corner=(liftCorners*(1-.67*rounding)+angle*u)*radius*ease(Math.abs(u))*edge;
    const relaxed=seam[rx]-f.arc*dx*dx;
    const base=seam[x]+(relaxed-seam[x])*.79*relax*arch-corner;
    const upper=base-lift;
    const lower=upper+opening;
    // The incisal edge belongs to the skull. It must not follow every
    // irregularity of the lip seam or slide down with the lower jaw.
    const tooth=Math.abs(dx+.012);
    const central=ease((.49-tooth)/.34);
    const groove=Math.max(ease(1-tooth/.026),ease(1-Math.abs(tooth-.239)/.032));
    const incisor=seam[rx]+radius*(.017*central-.077*tooth*tooth-.009*groove);
    const enamel=shine*ease((.824-tooth)/.53)*(1-.099*groove)*(.84+.16*central);
    const tongueX=48+36*inner;
    // Continue the paired incisors along a receding arch. The side teeth
    // occupy progressively less space and their highlights fall into shade.
    const side=tooth<.24 ? 0 : tooth<.426 ? 1 : 2;
    const along=side===0 ? tooth/.24 : side===1 ? (tooth-.24)/.186 : (tooth-.426)/.147;
    const toothX=47.7+Math.sign(dx+.012)*(15.8*Math.min(along,1)+.62);
    const toothY=seam[rx]+radius*(.013-.103*tooth*tooth-.013*side);
    const toothLight=shine*ease((.68-tooth)/.445)*ease(opening/6)*.89;
    const textureMix=textured ? ease(opening/4) : 0;
    const xWeight=ease((1.59-Math.abs(dx))/.7);
    const jawShift=drop*ease((1.48-Math.abs(dx))/.91);
    for(let y=1;y<h-1;y++) {
      const idx=(y*w+x)*4;
      const distance=y-ry;
      const weight=xWeight*ease(1-Math.abs(distance)/ry*1.43+.43);
      if (!weight && !(jawShift && distance>0)) continue;
      const sx= Math.max(0,Math.min(w-1.001,x+(u-dx)*radius*weight));
      const ix=sx|0, tx=sx-ix;
      const remap=seam[ix]*(1-tx)+seam[ix+1]*tx;
      const lipFlex=ease(1-Math.max(0,upper-y,y-lower)/(y<base ? upper : ry));
      const chin=ease((h-1-y)/(.85*radius));
      const shift=press ? (y-base)*.275*lipFlex*xWeight
        : y<base ? lift*lipFlex : -(opening-lift)*lipFlex-jawShift*(1-lipFlex)*chin;
      // The crease belongs to the resting lips. Move its dark pixels inside
      // the opening instead of duplicating the black line along both rims.
      const rim=textureMix*(y<base ? -1.1 : 1.45)*lipFlex*lipFlex;
      const sy=Math.max(0,Math.min(h-1.001,y+(remap-base)*weight+shift+rim));
      const iy=sy|0, ty=sy-iy;
      const i=(iy*w+ix)*4;
      const cavity = opening>.01 ? ease(y-upper+.5)*ease(lower-y+.5) : 0;
      let tongue=0, teeth=0, tongueY=0, crownY=0, crown=0, exposure=0;
      if (cavity) {
        const t=(y-upper)/Math.max(1,opening);
        tongue=ease((t-.50-inner*inner*.12)/.38)*ease(opening/8)*(.67+.33*ease((lower-y)/3));
        teeth=enamel*ease((incisor-y+1.05)/1.85)*(.51+.49*ease((y-upper)/3.6));
        if(textureMix) {
          const curve=inner*inner;
          tongueY=16+9*curve+(31-14*curve-5*rounding)*ease((t-.16+.08*spread)*1.06);
          crownY=12.2+(y-toothY)*54/radius;
          crown=toothLight*ease((14-crownY)/2)*ease((y-upper+.4)/3);
          exposure=(.64+.36*arch)*(.72+.28*ease((lower-y)/2.7))*(1-.24*rounding);
        }
      }
      for(let k=0;k<3;k++) {
        const topPixel=src[i+k]*(1-tx)+src[i+4+k]*tx;
        const bottomPixel=src[i+4*w+k]*(1-tx)+src[i+4*w+4+k]*tx;
        const lip=topPixel+(bottomPixel-topPixel)*ty;
        if (!cavity) {dst[idx+k]=lip; continue;}
        let inside=([49,19,23][k]+[78,39,40][k]*tongue + [151,159,141][k]*teeth)*(.61+.39*arch);
        if (textureMix) {
          let tissue=interiorAt(tongueX,tongueY,k)*patch.warmth;
          if(crown) {
            const toothPixel=interiorAt(toothX,Math.max(6,crownY),k);
            tissue+=crown*(toothPixel-tissue);
          }
          inside+=(tissue*exposure-inside)*textureMix;
        }
        dst[idx+k]=lip+(inside-lip)*cavity;
      }
    }
  }
  c.putImageData(frame,0,0);
  ctx.drawImage(canvas,left,top);
}
