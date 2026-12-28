import { expressionCue } from './face-performance.mjs';

// The authored lid layer contains actual lid folds, lash roots, lash tips and
// their soft shadow. Project only the eyelid surface; never stretch the iris.
let lids, loading;
export function installPortraitLids(image) {
  const canvas=document.createElement('canvas');
  canvas.width=290; canvas.height=76;
  const c=canvas.getContext('2d',{willReadFrequently:true});
  c.drawImage(image,-400,-330);
  lids=c.getImageData(0,0,290,76).data;
}
export function loadPortraitLids() {
  if (loading || lids || typeof Image==='undefined') return;
  loading=new Image();
  loading.onload=()=>{ installPortraitLids(loading); loading=null; };
  loading.onerror=()=>{ loading=null; };
  loading.src='/assets/avatar/psyche-v1/eyelids/closed.png';
}

const clamp=(x,hi=1)=>Math.min(hi,Math.max(0,x));
const ease=x=>{ x=clamp(x); return x*x*(3-2*x); };
const cache=new WeakMap();
// [nasal width, temporal width, inner y, outer y, upper dome, closed arc, tone]
// Coordinates are relative to each pupil. Distinct corners prevent mirror seams.
const contours = {
  515:[[32,33,10,.4,17,6.5,1],[29,34,9,0,17,6.4,1]],
  387:[[27,28,8,5,14,3.1,.79],[25,30,7,3,14,3.7,.79]],
  466:[[29,34,9,2,17,5.6,.89],[29,34,9,1,18,5.5,.89]],
};
const reference=[
  [10,10,11,12,13,14,15,15,15,15,14,13,11,9,7,4],
  [10,10,11,12,13,13,14,14,13,13,11,10,8,5,4],
];
function sample(data,stride,x,y,k) {
  const j=x|0, i=y|0, p=4*(i*stride+j)+k, b=p+4*stride;
  const tx=x-j, ty=y-i;
  return (data[p]*(1-tx)+data[p+4]*tx)*(1-ty)+(data[b]*(1-tx)+data[b+4]*tx)*ty;
}

function prepare(image,f) {
  const d=f.span, top=Math.floor(f.y-.58*d), left=Math.floor(f.x-1.03*d);
  const w=Math.ceil(2.06*d), h=Math.ceil(.90*d);
  const canvas=document.createElement('canvas');
  canvas.width=w; canvas.height=h;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  ctx.drawImage(image,-left,-top);
  const src=ctx.getImageData(0,0,w,h).data;
  const frame=ctx.createImageData(w,h);
  const baseY=f.y-top;
  const columns=Array.from({length:w},(_,x)=>{
    const side=x+left>f.x ? 1 : -1, index=side===1 ? 1 : 0;
    const dx=side*(x+left-f.x)-d/2;
    const custom=[.22*d,.245*d,.064*d,.012*d,.125*d,.04*d,.9];
    const [inner,outer,start,end,dome,arc,weight]=
      (f.span===136 || f.span===114 || f.span===135) && contours[f.mouth]?.[index] || custom;
    const r=(dx+inner)/(inner+outer), t=clamp(r);
    const arch=4*t*(1-t);
    const edge=ease((r+.115)/.16)*ease((1.19-r)/.24);
    const line=start+(end-start)*t;
    const high=line-dome*arch;
    const shut=line+arc*arch;
    const refX=(index===0 ? -34 : -31) + (index===0 ? 70 : 66)*r;
    const arr=reference[index], j=clamp((refX+(index===0?35:30))/5,arr.length-1.001);
    const lash=arr[j|0]*(1-j%1)+arr[(j|0)+1]*(j%1);
    const atlasX=(index===0 ? 77 : 213)+side*refX;
    return {side,u:dx/d,edge,high,shut,weight,arch,atlasX,lash};
  });
  // Match local skin exposure at the medial/outer canthus of each eye. Sample
  // outside the eye opening to avoid turning dark irises into lid shadows.
  const tint=[-1,1].map((side,index)=>{
    const diff=[0,0,0];
    for(let j=-3;j<=3;j++) {
      const x=f.x-left+side*d*(.5+.038*j);
      for(let k=0;k<3;k++) diff[k]+=sample(src,w,x,baseY-d*.164,k)-
        sample(lids,290,(index===0?77:213)+side*j*5,15,k);
    }
    return diff.map(v=>Math.max(-46,Math.min(38,v/7)));
  });
  return {left,top,w,h,src,frame,ctx,canvas,columns,baseY,tint};
}

export function paintPortraitEyes(out,image,f,pose) {
  const {smile,brow,knit,asym,accent}=pose.affect || expressionCue(pose.expression);
  const gx=pose.gazeX || 0, gy=pose.gazeY || 0;
  const blink=1-(pose.eyeOpen ?? ({closed:0,half:.5}[pose.eyelid] ?? 1));
  if (!lids || !(blink||gx||gy||smile||brow||knit||asym||accent)) return;
  let info=cache.get(image);
  const key=[f.x,f.y,f.span,f.mouth].join('/');
  if(!info || info.key!==key) {
    info=prepare(image,f); info.key=key; cache.set(image,info);
  }
  const {left,top,w,h,src,frame,ctx,canvas,columns,baseY,tint}=info;
  const d=f.span, dst=frame.data;
  // The lower lid follows cheek tension. The iris moves within the
  // opening; neither the eye corners nor the lash edge travel with it.
  const cheek=Math.max(0,smile)*.025+.006*accent;
  const irisX=d*.078*gx*(1-blink), irisY=d*.043*gy*(1-blink);
  dst.set(src);
  for(let x=1;x<w-1;x++) {
    const {side,u,edge,high,shut,weight,arch,atlasX,lash}=columns[x];
    const a=Math.abs(u);
    if(a>.456) continue;
    const lift=.056*brow+.057*asym*(side>0 ? 1 : -.22)+.041*accent+.077*knit*(ease((.16-u)/.42)-.29);
    const browEdge=ease((.45-a)/.18);
    const pupil=ease((.204-a)/.102);
    const center=high+(shut-high)*blink*(.74+.26*blink);
    const atlasY=34+lash;
    const color=tint[side===1?1:0];
    // Tilt the lash fringe down as the lid rotates over the globe. Its
    // dark fibres can occlude the iris, the atlas skin between them cannot.
    const lashReach=f.lid ? ease((blink-.08)/.78)*arch : 0;
    const foldShade=.135*lashReach*(1-.78*ease((blink-.71)/.24));
    for(let y=1;y<h-1;y++) {
      const v=(y-baseY)/d, idx=(y*w+x)*4;
      const eyebrow=browEdge*ease((.222-Math.abs(v+.326))/.121);
      if(!edge && !eyebrow) continue;
      const iris=pupil*ease((.118-Math.abs(v))/.062);
      const lower=edge*ease((v-.025)/.062)*ease((.25-v)/.115);
      const sx=clamp(x+d*side*(.023*knit*eyebrow+.018*lower*blink)-irisX*iris,w-1.001);
      const sy=clamp(y+d*(eyebrow*lift+lower*((cheek+.007*Math.min(0,smile))*(1-blink)+.008*blink))-irisY*iris,h-1.001);
      const dy=y-baseY-center;
      const offset=dy/(d/136);
      const travel=atlasY+offset*(offset<0 ? 1.03+.33*(1-blink) : 1);
      let alpha=0;
      if(blink && edge && atlasX>0 && atlasX<288 && travel>1 && travel<74) {
        const skin=ease((y-baseY-high+16*d/136)/(12*d/136));
        // Keep the globe static below the advancing lid. Only the lash
        // fringe projects below its moving margin until lid contact.
        const fringe=ease((3.6+blink*2.6-offset)/3.6);
        const contact=ease((blink-.72)/.21)*ease((.213-v)/.082);
        let coverage=Math.max(fringe,contact);
        if (lashReach && offset>0 && offset<12 && coverage<1) {
          const dark=ease((161-sample(lids,290,atlasX,travel,1))/97);
          const strand=dark*ease((11.5-offset)/5)*(.34+.61*lashReach);
          coverage+=(1-coverage)*strand;
        }
        alpha=edge*skin*ease(blink/.28)*coverage
          *ease((74-travel)/8)*ease((travel-1)/8)*sample(lids,290,atlasX,travel,3)/255;
      }
      const light=offset>0 && offset<7 ? 1-foldShade*ease((7-offset)/6) : 1;
      for(let k=0;k<3;k++) {
        const value=sample(src,w,sx,sy,k)*light;
        if (!alpha) {dst[idx+k]=value; continue;}
        const tex=sample(lids,290,atlasX,travel,k);
        const detail=tex+color[k]*(.52+.48*ease(tex/170));
        const soft=weight+(1-weight)*ease((detail-42)/90);
        dst[idx+k]=value+(detail-value)*alpha*soft;
      }
    }
  }
  ctx.putImageData(frame,0,0);
  out.drawImage(canvas,left,top);
}
