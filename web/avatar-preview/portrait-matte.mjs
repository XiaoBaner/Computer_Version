// Local portrait matting. The segmentation model locates the person;
// nearby source colours place the final boundary within its transition band.
const clamp=x=>Math.max(0,Math.min(1,x));
const smooth=x=>{const t=clamp(x);return t*t*(3-2*t);};
const mix=(a,b,t)=>a+(b-a)*t;

function confidence(mask,w,h) {
  const src=mask.getAsFloat32Array(),mw=mask.width,mh=mask.height;
  if(mw===w && mh===h) return src;
  const a=new Float32Array(w*h);
  for(let y=0;y<h;y++) {
    const v=Math.max(0,(y+.5)*mh/h-.5), row=Math.floor(v), next=Math.min(mh-1,row+1);
    for(let x=0;x<w;x++) {
      const u=Math.max(0,(x+.5)*mw/w-.5), i=Math.floor(u), j=Math.min(mw-1,i+1);
      a[y*w+x]=mix(mix(src[row*mw+i],src[row*mw+j],u-i),
        mix(src[next*mw+i],src[next*mw+j],u-i),v-row);
    }
  }
  return a;
}

// Chamfer distance and index of nearest seed. Linear time, no per-pixel searches.
function nearest(seeds,w,h,limit) {
  const d=new Float32Array(w*h),at=new Int32Array(w*h);
  for(let i=0;i<d.length;i++){d[i]=seeds(i)?0:limit;at[i]=i;}
  const best=(i,j,c)=>{
    const t=d[j]+c;
    if(t<d[i]){d[i]=t;at[i]=at[j];}
  };
  for(let i=0;i<d.length;i++){
    const x=i%w;
    if(x)best(i,i-1,1);
    if(i>=w){
      best(i,i-w,1);
      if(x)best(i,i-w-1,1.414);
      if(x<w-1)best(i,i-w+1,1.414);
    }
  }
  for(let i=d.length-1;i>=0;i--){
    const x=i%w;
    if(x<w-1)best(i,i+1,1);
    if(i<d.length-w){
      best(i,i+w,1);
      if(x)best(i,i+w-1,1.414);
      if(x<w-1)best(i,i+w+1,1.414);
    }
  }
  return {d,at};
}

function average(data,w,h,i,r){
  const x=i%w,y=(i/w)|0;
  let red=0,green=0,blue=0,n=0;
  for(let j=Math.max(0,y-r);j<=Math.min(h-1,y+r);j++)
    for(let k=Math.max(0,x-r);k<=Math.min(w-1,x+r);k++){
      const o=4*(j*w+k);
      if(data[o+3]<128)continue;
      red+=data[o];green+=data[o+1];blue+=data[o+2];n++;
    }
  return n?[red/n,green/n,blue/n]:null;
}

export function refineMatte(data,w,h,mask,scale) {
  const a=confidence(mask,w,h),src=data.slice();
  const band=Math.max(6,Math.min(46,scale*.085)),limit=band*2+3;
  const outside=nearest(i=>a[i]<.075||src[4*i+3]<8,w,h,limit);
  const inside=nearest(i=>a[i]>.94&&src[4*i+3]>240,w,h,limit);
  const radius=Math.max(1,Math.min(3,Math.round(scale/130)));
  let visible=0;
  for(let i=0;i<a.length;i++){
    const o=i*4,original=src[o+3];
    if(!original)continue;
    let alpha=smooth((a[i]-.19)/.62);
    if(outside.d[i]<band && inside.d[i]<band){
      const bg=average(src,w,h,outside.at[i],radius);
      const fg=average(src,w,h,inside.at[i],radius);
      if(bg&&fg){
        const r=fg[0]-bg[0],g=fg[1]-bg[1],b=fg[2]-bg[2];
        const contrast=r*r+g*g+b*b;
        const x=src[o]-bg[0],y=src[o+1]-bg[1],z=src[o+2]-bg[2];
        const t=clamp((x*r+y*g+z*b)/(contrast+1));
        const residual=Math.hypot(x-t*r,y-t*g,z-t*b);
        const certainty=smooth((Math.sqrt(contrast)-15)/57)*(1-smooth((residual-13)/60));
        const reach=1-smooth((Math.max(outside.d[i],inside.d[i])/band-.6)/.4);
        const k=certainty*reach;
        // A naturally dark strand or a bright collar should stay opaque when
        // it matches foreground, even if the low-res mask is uncertain.
        const coverage=smooth((t-.055)/.89);
        alpha=mix(alpha,coverage,k);
        if(alpha>.015 && alpha<.998){
          const unmix=k*Math.min(1.8,(1-t)/Math.max(t,.1));
          for(let c=0;c<3;c++)data[o+c]+=unmix*(src[o+c]-bg[c]);
        }
      }
    }
    data[o+3]=Math.round(original*alpha);
    if(data[o+3]>128)visible++;
  }
  if(visible<w*h*.025)throw Error("没有分离出人物，请选用背景简单的半身照。");
}

// Works on saved transparent portraits too: estimate a chroma fringe only
// where it touches the silhouette and differs from the next opaque pixels.
// The face interior, navy fabric and naturally blue clothing are not keyed.
export function finishEdges(data,w,h,scale,chinY) {
  const radius=Math.max(4,Math.min(42,scale*.065));
  const src=data.slice();
  const edge=nearest(i=>src[i*4+3]<48,w,h,radius+2);
  const core=nearest(i=>edge.d[i]>=radius && src[4*i+3]>225,w,h,radius*2);
  const blue=(r,g,b)=>Math.min(b-r,(b-g)*2.7,(g-r)*2.8);
  for(let i=0;i<w*h;i++){
    const o=i*4,alpha=src[o+3]/255;
    if(!alpha || edge.d[i]>radius) continue;
    if(core.d[i]>=radius*2){
      if(i/w<chinY && blue(src[o],src[o+1],src[o+2])>32)data[o+3]=0;
      continue;
    }
    const k=4*core.at[i],y=(i/w)|0;
    const inside=blue(src[k],src[k+1],src[k+2]);
    const chroma=blue(src[o],src[o+1],src[o+2]);
    const strength=smooth((chroma-Math.max(inside,0)-6)/46)*smooth((src[o+2]-60)/83);
    const hair=1-smooth((y-chinY)/(.16*scale));
    const reach=1-smooth((edge.d[i]/radius-.54)/.46);
    const spill=strength*reach*mix(.22,1,hair);
    const remove=smooth((chroma-20)/60)*spill;
    data[o+3]=Math.round(alpha*255*(1-remove));
    // Replace the hue of translucent boundary pixels with nearby material.
    // Avoid black fringes from the original background in premultiplied blends.
    const neutralize=hair*smooth((chroma-3)/23)*reach;
    const tint=clamp(neutralize+spill*1.8+(1-alpha)*.58*(1-smooth(edge.d[i]/radius)));
    for(let c=0;c<3;c++)data[o+c]=mix(src[o+c],src[k+c],tint);
    if(y<chinY-scale*.67 && data[o+2]>data[o]+8 && data[o+1]>data[o]){
      const gray=.26*data[o]+.56*data[o+1]+.18*data[o+2];
      const desat=smooth((data[o+2]-data[o]-6)/18);
      for(let c=0;c<3;c++)data[o+c]=mix(data[o+c],gray,desat);
    }
  }
  // A narrow antialiasing pass, scaled in face units rather than image size.
  const sigma=Math.max(.58,Math.min(1.9,scale*.0032));
  const r=Math.ceil(sigma*2),kernel=Array.from({length:2*r+1},(_,j)=>Math.exp(-.5*((j-r)/sigma)**2));
  const tmp=new Uint8ClampedArray(w*h);
  for(const step of [1,w])for(let i=0;i<w*h;i++){
    if(edge.d[i]>r+1 || (!src[i*4+3] && core.d[i]>=radius*2)) {
      if(step===1)tmp[i]=data[4*i+3];
      continue;
    }
    let total=0,sum=0;
    const x=step===1?i%w:(i/w)|0, size=step===1?w:h;
    for(let j=Math.max(-r,-x);j<=Math.min(r,size-x-1);j++){
      const v=i+j*step;
      sum+=kernel[j+r]*(step===1?data[4*v+3]:tmp[v]);
      total+=kernel[j+r];
    }
    if(step===1)tmp[i]=sum/total;
    else {
      // Never re-introduce background pixels beyond the cutout.
      data[i*4+3]=Math.min(data[i*4+3]*1.14,sum/total);
    }
  }
}

// Two scales of luminance contrast; keep the matte, skin chroma and dark
// feature outlines intact. The gain rolls off before hard edges can ring.
export function enhanceFace(data,w,h,p,scale){
  const x0=(p[33][0]+p[263][0])/2, y0=(p[33][1]+p[263][1])/2;
  const small=Math.max(1,Math.round(scale/390)),large=Math.max(2,Math.round(scale/105));
  const luma=new Uint8Array(w*h);
  for(let i=0;i<luma.length;i++)luma[i]=(54*data[i*4]+183*data[i*4+1]+19*data[i*4+2])>>8;
  function high(i,r){
    const d=r*w;
    return luma[i]-(luma[i-r]+luma[i+r]+luma[i-d]+luma[i+d]+
      luma[i-d-r]+luma[i-d+r]+luma[i+d-r]+luma[i+d+r])*.125;
  }
  for(let y=Math.max(large,Math.floor(y0-scale));y<Math.min(h-large,y0+scale);y++){
    for(let x=Math.max(large,Math.floor(x0-.74*scale));x<Math.min(w-large,x0+.74*scale);x++){
      const i=y*w+x,k=i*4;
      if(data[k+3]<250||data[k+3-4*large]<250||data[k+3+4*large]<250||
        data[k+3-4*w*large]<250||data[k+3+4*w*large]<250)continue;
      const u=(x-x0)/scale,v=(y-y0)/scale;
      const area=1-smooth((u*u*2.3+(v-.04)**2-.29)/.53);
      const eyes=1-smooth((Math.abs(v)-.08)/.14);
      const fine=high(i,small),coarse=high(i,large);
      const diff=fine*(.54+.31*eyes)+coarse*.22;
      const change=area*smooth((Math.abs(diff)-.7)/2.4)*Math.max(-14,Math.min(14,diff))*
        (1-.7*smooth((Math.abs(fine)-25)/42));
      for(let j=0;j<3;j++)data[k+j]+=change;
    }
  }
}

// Round a cropped shoulder only when a long opaque run hits a side below
// the chin. Continue a narrow strip of that garment, not the face or hair.
export function extendShoulders(canvas,p,scale){
  const w=canvas.width,h=canvas.height,ctx=canvas.getContext("2d");
  const start=Math.max(0,Math.ceil(p[152][1]+scale*.03));
  if(h-start<scale*.07 || w<scale*1.22 || w>scale*3.65)return;
  const pad=Math.round(Math.min(.46*scale,w*.27,(h-start)*.69));
  const sides=[];
  for(const right of [false,true]){
    // Levelling a phone photo leaves a narrow triangular transparent border.
    // Look for the real cut line, not necessarily the last column.
    const scan=Math.ceil(w*.12);
    const strip=ctx.getImageData(right?w-scan:0,start,scan,h-start).data;
    let min=scan;
    const edges=[];
    for(let y=0;y<h-start;y++){
      let x=0;
      while(x<scan && strip[4*(y*scan+(right?scan-1-x:x))+3]<160)x++;
      if(x<scan){edges.push([x,y+start]);min=Math.min(min,x);}
    }
    const near=edges.filter(([x])=>x-min<Math.max(3,.02*scale));
    if(near.length<scale*.045 || min>w*.085)continue;
    const inset=Math.ceil(min+.025*scale);
    const top=edges.find(([x])=>x<=inset)[1];
    if(top-start<.045*scale || h-top<scale*.045)continue;
    sides.push({right,top,inset});
  }
  if(!sides.length)return;
  const tmp=document.createElement("canvas");
  tmp.width=w;tmp.height=h;tmp.getContext("2d").drawImage(canvas,0,0);
  canvas.width=w+2*pad;
  ctx.drawImage(tmp,pad,0);
  for(const {right,top,inset} of sides){
    const len=Math.min(pad*.94+inset,(h-top)*1.45);
    if(len<3)continue;
    // Use the local sleeve colour and follow a rounded shoulder silhouette.
    ctx.clearRect(right?pad+w-inset:pad,top-2,inset,h-top+2);
    for(let i=0;i<len;i++){
      const t=i/len,dy=len*(.32*t+.51*t*t+.38*(1-Math.sqrt(1-t*t)));
      const sx=inset+Math.round(i*.27);
      const dx=right?pad+w-inset+i:pad+inset-1-i;
      ctx.globalAlpha=1-smooth((t-.82)/.18);
      ctx.drawImage(tmp,right?w-1-sx:sx,top-2,1,h-top+2,dx,top-2+dy,1,h-top+2);
    }
    ctx.globalAlpha=1;
  }
  for(const point of p)point[0]+=pad;
}

export const MATTE_REVISION=2;
export function finishPortrait(canvas,p) {
  const {width:w,height:h}=canvas;
  const ctx=canvas.getContext("2d"),frame=ctx.getImageData(0,0,w,h);
  const scale=Math.hypot(p[454][0]-p[234][0],p[454][1]-p[234][1]);
  finishEdges(frame.data,w,h,scale,p[152][1]);
  enhanceFace(frame.data,w,h,p,scale);
  ctx.putImageData(frame,0,0);
  extendShoulders(canvas,p,scale);
}
