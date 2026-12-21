// Upper and lower lash boundaries in the original 1086 x 1448 portraits.
// Control points run from screen left to right. Each eye has its own contour.
const contours = {
  psyche: [
    [[438,365,365],[448,359,368],[459,354,373],[471,352,375],[481,353,375],[491,356,373],[501,362,372],[509,374,374]],
    [[584,374,374],[591,362,371],[600,355,373],[612,351,374],[624,351,372],[635,355,369],[645,361,365],[653,365,365]],
  ],
  lin: [
    [[445,267,267],[452,263,266],[461,258,266],[470,255,268],[481,254,268],[490,256,267],[499,261,267],[506,268,268]],
    [[569,268,268],[576,259,266],[584,254,266],[593,252,266],[602,252,265],[611,255,263],[620,260,262],[628,264,264]],
  ],
  tang: [
    [[433,326,326],[442,322,325],[453,315,329],[464,311,332],[476,310,333],[488,313,331],[497,321,331],[503,332,332]],
    [[581,332,332],[587,320,331],[596,313,332],[607,309,332],[619,310,329],[630,314,326],[642,321,323],[651,326,326]],
  ],
};

const smooth = t => t*t*(3-2*t);
export function closure(elapsed, duration) {
  const t = elapsed/duration;
  if (!(t>0 && t<1)) return 0;
  if (t<.32) return smooth(t/.32);
  if (t<.42) return 1;
  const u = (t-.42)/.58;
  return (1-u)**2*(1+2*u);
}

// Interpolate across irregularly spaced knots, preserving the canthi.
function height(points,i,x,k) {
  const a=points[Math.max(0,i-1)], b=points[i], c=points[i+1], d=points[Math.min(i+2,points.length-1)];
  const span=c[0]-b[0], t=(x-b[0])/span;
  const left=(c[k]-a[k])/(c[0]-a[0]), right=(d[k]-b[k])/(d[0]-b[0]);
  return b[k]+(c[k]-b[k])*smooth(t)+span*t*(1-t)*((1-t)*left-t*right);
}

const cache = new WeakMap();
function prepare(image, id) {
  const eyes=contours[id];
  const x0=eyes[0][0][0], y0=Math.min(...eyes.flat().map(p=>p[1]))-20;
  const w=eyes[1].at(-1)[0]-x0+1, h=Math.max(...eyes.flat().map(p=>p[2]))+14-y0;
  const canvas=document.createElement("canvas");
  canvas.width=w; canvas.height=h;
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  ctx.drawImage(image,x0,y0,w,h,0,0,w,h);
  const original=ctx.getImageData(0,0,w,h).data, pixels=ctx.getImageData(0,0,w,h);
  const columns=[];
  for(const eye of eyes) for(let i=0;i<eye.length-1;i++) {
    for(let x=eye[i][0];x<eye[i+1][0];x++){
      const upper=height(eye,i,x,1)-y0, lower=height(eye,i,x,2)-y0;
      if(lower>upper) columns.push({x:x-x0,upper,lower});
    }
  }
  return {x0,y0,canvas,ctx,original,pixels,columns};
}

export function drawLids(c,item,amount) {
  if (!(amount>0) || !contours[item.base]) return;
  let patch=cache.get(item.image);
  if(!patch) {
    patch=prepare(item.image,item.base);
    cache.set(item.image,patch);
  }
  const {x0,y0,canvas,ctx,original,pixels,columns}=patch;
  const stride=canvas.width*4, data=pixels.data;
  data.set(original);
  // Keep the iris stationary. Extend skin above the lash line, then carry the
  // original lash edge over the iris. Raise the lower lid only slightly.
  for(const {x,upper,lower} of columns){
    const gap=lower-upper, travel=gap*amount;
    const top=upper+.88*travel, bottom=lower-.12*travel;
    for(let y=Math.ceil(upper-18);y<=lower+10;y++){
      let src, mix=1;
      if(y<=top+1){
        const t=Math.max(0,Math.min(1,(top-y)/(top-upper+18)));
        src=y-.88*travel*(1-smooth(t));
        mix=Math.min(1,top+1-y,travel);
      }else if(y>=bottom-1){
        src=y+.12*travel*(1-smooth(Math.max(0,(y-bottom)/(lower+10-bottom))));
        mix=Math.min(1,y-bottom+1,travel);
      }else continue;
      const row=Math.floor(src), frac=src-row;
      const dest=y*stride+4*x, from=row*stride+4*x;
      for(let k=0;k<3;k++){
        const v=original[from+k]*(1-frac)+original[from+stride+k]*frac;
        data[dest+k]+=mix*(v-data[dest+k]);
      }
    }
  }
  ctx.putImageData(pixels,0,0);
  c.drawImage(canvas,x0,y0);
}
