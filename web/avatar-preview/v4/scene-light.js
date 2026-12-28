// Infer a modest daylight fill and directional edge light from the background
// once at scene commit. No sampling of user faces or readback in the render loop.
(function () {
  'use strict';
  const clamp = (x,lo,hi) => Math.min(hi, Math.max(lo,x));
  function estimate(data,w,h) {
    let energy = 0, moment = 0, weight = 0, light = 0, warmth = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y*w+x)*4, u = (x+.5)*2/w-1;
      const luma = (.2126*data[i]+.7152*data[i+1]+.0722*data[i+2])/255;
      const sample = (1-.84*y/h) * (1-.4*Math.abs(u)) * data[i+3]/255;
      const e = sample*luma**3;
      energy += e;
      moment += u*e;
      light += sample*luma;
      weight += sample;
      warmth += (data[i]-data[i+2])*e;
    }
    const exposure = clamp(.84+.27*light/Math.max(.001,weight),.86,1.025);
    const direction = clamp(moment / Math.max(.001,energy)*2.8,-1,1);
    const heat = clamp(warmth / Math.max(.001,energy)/86,-1,1);
    return { exposure, direction, heat };
  }
  // Three-zone light wrap. Sample only the local scenery, never a user's photo.
  // Apply once to each newly drawn frame, preserving its original silhouette.
  const lighting = new WeakMap();
  function sideColor(data,w,h,side) {
    let weight=0;
    const sum=[0,0,0];
    for (let y=0;y<h*.72;y++) for (let x=0;x<w;x++) {
      const u=(x+.5)/w, dx=(u-(side ? .78 : .22))/.34;
      const j=(y*w+x)*4;
      const gain=Math.max(0,1-dx*dx)*(.12+(data[j]+data[j+1]+data[j+2])/765);
      for (let k=0;k<3;k++) sum[k]+=gain*data[j+k];
      weight+=gain;
    }
    return sum.map(c=>clamp(Math.round(1.35*c/Math.max(.001,weight)),0,255));
  }
  function wrap(ctx,stage,lit) {
    const env=lighting.get(stage);
    if (!env || !ctx?.createLinearGradient) return;
    const { width:w, height:h } = ctx.canvas;
    if (env.w!==w || env.h!==h || env.lit!==lit || env.ctx!==ctx) {
      const g=ctx.createLinearGradient(0,0,w,h*.045);
      const city=['urban','city','rainy','night','rain'].includes(env.scene);
      const gold=['dawn','sunset','room','hills'].includes(env.scene);
      const lampLeft=env.scene==='room';
      const tone=(color,alpha)=>'rgba('+color.join(',')+','+alpha+')';
      const fill=city?[26,44,91]:gold?[113,58,30]:[36,62,72];
      for (const side of [0,1]) {
        const near=lit && (lampLeft ? side===0 : side===1);
        const target=near?[255,181,94]:city?(side?[246,147,122]:[103,174,255]):gold?[255,178,87]:[193,237,251];
        const tint=env.sides[side].map((v,k)=>Math.round(v*.38+target[k]*.62));
        const key=near?1:clamp(.5+(side?1:-1)*env.direction,.2,.92);
        const power=(city ? .28:gold ? .22:.12)*(.56+.7*key)+(near ? .13:0);
        const at=(u,rgb,a)=>g.addColorStop(side ? 1-u : u,tone(rgb,a));
        at(0,tint,power);
        at(.21,tint,power*.79);
        at(.32,tint,power*.39);
        at(.41,near?tint:fill,near ? .12:(city ? .13:.055)*(1.32-key));
      }
      g.addColorStop(.5,tone(fill,city ? .046:.009));
      Object.assign(env,{ w,h,ctx,lit,gradient:g });
    }
    ctx.save();
    ctx.globalCompositeOperation='source-atop';
    ctx.fillStyle=env.gradient;
    ctx.fillRect(0,0,w,h);
    ctx.restore();
  }
  function apply(stage,img) {
    lighting.delete(stage);
    const c=document.createElement('canvas');
    c.width=48; c.height=27;
    try {
      const g=c.getContext('2d');
      const s=Math.max(c.width/img.naturalWidth,c.height/img.naturalHeight);
      const w=img.naturalWidth*s, h=img.naturalHeight*s;
      const y=stage.dataset.scene==='urban' ? .68:stage.dataset.scene==='room' ? .55:.5;
      g.drawImage(img,(c.width-w)/2,(c.height-h)*y,w,h);
      const pixels=g.getImageData(0,0,c.width,c.height).data;
      const {exposure,direction,heat}=estimate(pixels,c.width,c.height);
      const sides=[0,1].map(side=>sideColor(pixels,c.width,c.height,side));
      lighting.set(stage,{direction,sides,scene:stage.dataset.scene});
      const set=(key,value)=>stage.style.setProperty('--scene-'+key, value);
      set('exposure',exposure.toFixed(3));
      set('light-x',(direction*1.8).toFixed(2)+'px');
      set('temperature',Math.max(0,heat*.10).toFixed(3));
      set('rim','rgb('+Math.round(238+17*heat)+' 235 '+Math.round(226-29*heat)+' / .26)');
    } catch { /* opaque or undecoded backgrounds retain the neutral defaults */ }
  }
  if (typeof window!=='undefined') window.PsycheLight={apply,wrap};
  if (typeof module!=='undefined') module.exports={estimate,sideColor};
})();
