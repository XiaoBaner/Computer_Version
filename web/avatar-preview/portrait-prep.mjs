// Rectify the source and its mesh together. Preserve natural skin tone and detail.
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
export function preparePortrait(canvas,p) {
  const {width:w,height:h}=canvas,ctx=canvas.getContext("2d");
  const a=p[33],b=p[263],cx=(a[0]+b[0])/2,cy=(a[1]+b[1])/2;
  const roll=clamp(Math.atan2(b[1]-a[1],b[0]-a[0]),-.23,.23);
  if(Math.abs(roll)>.014){
    const copy=document.createElement("canvas");copy.width=w;copy.height=h;
    copy.getContext("2d").drawImage(canvas,0,0);
    ctx.clearRect(0,0,w,h);
    ctx.save();ctx.translate(cx,cy);ctx.rotate(-roll);ctx.translate(-cx,-cy);
    ctx.drawImage(copy,0,0);
    const transform=ctx.getTransform();
    for(const v of p){
      const q=transform.transformPoint({x:v[0],y:v[1]});
      v[0]=q.x;v[1]=q.y;
    }
    ctx.restore();
  }
  const image=ctx.getImageData(0,0,w,h),data=image.data;
  const size=Math.hypot(p[454][0]-p[234][0],p[454][1]-p[234][1]);
  // Meter diffuse cheek patches, ignoring transparent pixels and highlights.
  function meter(side){
    const values=[];
    for(let y=Math.floor(cy+.10*size);y<Math.min(h,cy+.27*size);y++)
      for(let x=Math.max(0,Math.floor(cx+(.24*side-.08)*size));x<Math.min(w,cx+(.24*side+.08)*size);x++){
        const i=4*(y*w+x);
        if(data[i+3]>220) values.push(.2126*data[i]+.7152*data[i+1]+.0722*data[i+2]);
      }
    values.sort((a,b)=>a-b);
    return values[values.length>>1]??150;
  }
  const left=meter(-1),right=meter(1);
  const exposure=clamp((148-(left+right)/2)*.23,-10,16);
  const balance=clamp((left-right)*.3,-17,17);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const i=4*(y*w+x);
    if(!data[i+3]) continue;
    const u=(x-cx)/size,v=(y-cy)/size;
    const face=Math.exp(-3.6*u*u-2.2*(v-.08)**2);
    const light=exposure*(.3+.7*face)+face*(balance*clamp(u*4,-1,1)+4-10*u);
    for(let k=0;k<3;k++){
      const value=data[i+k]/255;
      data[i+k]+=4*value*(1-value)*light;
    }
  }
  ctx.putImageData(image,0,0);
}
