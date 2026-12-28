import { speechPose } from "./natural-mouth.mjs";
import { articulate, createLipTransition, playbackStopped } from "./v4/articulation.mjs";
import { RenderError, RENDER_ERROR_CODES, normalizeRenderError } from "./v4/avatar-errors.mjs";

// Face surface, eyelids, oral cavity, and an outer mantle for hair/neck/shoulders.
// Coordinates are relative to the eye midpoint, in units of one cheek-to-cheek width.
const eyes = [
  [[33,246,161,160,159,158,157,173,133],[33,7,163,144,145,153,154,155,133]],
  [[362,398,384,385,386,387,388,466,263],[362,382,381,380,374,373,390,249,263]],
];
const upper=[78,191,80,81,82,13,312,311,310,415,308];
const lower=[78,95,88,178,87,14,317,402,318,324,308];
const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x));
const smooth=x=>clamp(x)**2*(3-2*clamp(x));
const bell=(x,y,w,h)=>Math.exp(-((x/w)**2+(y/h)**2));
const midpoint=(a,b)=>a.map((v,i)=>(v+b[i])/2);
// A cancelled reply remains visible in history during the next listening
// turn. Stop its mouth immediately, without freezing the listener's face.
const stopped = pose => playbackStopped(pose) && !["ready","listening","waiting"].includes(pose.state);

// Ease the shape boost out as the normalized mesh approaches its limit.
// Constant gain + clipping erased the differences between strong syllables.
const emphasize = (x, boost) => x + boost*x*(1-x);

export function mouthTargets(pose, amount) {
  if (playbackStopped(pose)) return {gap:0, width:1, jaw:0};
  // The player deliberately sends zero aperture for bilabials. Keep the
  // horizontal press even though there is no jaw travel.
  if (pose.mouth==="pressed") return {gap:0, width:0.82, jaw:0};
  if (!(amount>0))
    return {gap:0, width:1, jaw:0};
  // Convert the default character's pixel-based jaw excursion to mesh units.
  const [gap,width,,,,jaw] = speechPose(amount,pose.mouthTone,pose.jawLevel ?? amount);
  const base = {gap:clamp(gap/.79), width, jaw:clamp(jaw/10.6)};
  // With no phoneme marks, the meter supplies only a spectral hint. Use
  // the same bounded cue as the built-in portrait and keep strong vowels
  // distinct from the neutral and bilabial groups.
  const articulation=articulate(pose,amount);
  const spread=clamp(((pose.mouthTone??.45)-.45)/.36);
  const shapeWidth=articulation.width+.046*spread;
  // Five mouth groups map to explicit lip/jaw shapes for viseme/pose driven speech:
  // closed, slightly_open, wide, round, pressed.
  switch (pose.mouth) {
    case "round": return {gap:emphasize(base.gap,.05), width:0.62, jaw:clamp(base.jaw*0.55)};
    case "wide": return {gap:emphasize(base.gap,.12), width:shapeWidth+.047, jaw:emphasize(base.jaw,.08)};
    case "slightly_open": return {gap:clamp(base.gap*0.55), width:shapeWidth-.046, jaw:clamp(base.jaw*0.6)};
    case "closed": return {gap:0, width:1, jaw:0};
    default: return base;
  }
}

// 136112 = 94 * 1448: with `top = 6 - 68/1448*height` the photo bottom sits at
// 6% + ((above+below)*size/1448)*height, so covering the stage bottom needs
// height >= 136112 / span (2% margin for stage border/rounding). Close-up crops
// get a larger floor; scaling the floor with the slider keeps 镜头距离
// continuous instead of pinning it to a constant.
export function framingFor(geometry, value) {
  const span=(geometry.above+geometry.below)*geometry.size;
  const floor=136112*1.02/span;
  const t=Math.min(100,Math.max(0,Number(value)||0))/100;
  const height=Math.max(94+t*93,floor*(1+t*.35));
  return {height,top:Math.max(100-height,6-68/1448*height)};
}

export function expressionTargets(pose) {
  const attentive=pose.expression==="attentive", thinking=pose.expression==="thoughtful";
  const concern=pose.expression==="concern", clarify=pose.expression==="clarify";
  const eyesNeutral=pose.eyeExpression==="neutral";
  const interrupted=stopped(pose) || pose.expression==="interrupted";
  // V4 conveys the sentence's own affect separately from the pointer gaze.
  // Keep the legacy eye lock when the caller has no expression driver.
  const affect=pose.affect;
  const channel=(name,fallback,min=-1)=>Number.isFinite(affect?.[name]) ? clamp(affect[name],min,1) : fallback;
  const accent=pose.state==="speaking" && pose.motionLevel!=="off" && !interrupted
    ? channel("accent",0,0) : 0;
  const brow=eyesNeutral ? 0 : attentive ? .55 : clarify ? .68 : thinking ? -.3 : concern ? .34 : 0;
  return {
    smile:interrupted?0:channel("smile",concern?-.36:thinking?-.13:pose.expression==="relief"?1:attentive?.45:.22),
    lift:interrupted?0:clamp(channel("brow",brow)+accent*.21,-1,1),
    knit:interrupted?0:channel("knit",eyesNeutral ? 0 : concern ? 1 : thinking ? .42 : 0,0),
    asymmetric:interrupted?0:channel("asym",!eyesNeutral && clarify ? 1 : 0),
    round:interrupted ? 0 : articulate(pose).round,
    blink:Number.isFinite(pose.eyeOpen)?1-clamp(pose.eyeOpen):pose.eyelid==="closed"?1:pose.eyelid==="half"?.52:0,
    gazeX:clamp(pose.gazeX||0,-1,1),gazeY:clamp(pose.gazeY||0,-1,1),
    tilt:interrupted?0:thinking?.038:concern?-.036:clarify?.029:0,
  };
}

// Build a separate three-row aperture so the eyeball can keep its original
// scale while the lids slide over it. Reusing the surrounding face's UVs
// would squeeze the entire iris into a dark slit during every blink.
function addEye(rest, uv, indices, [top,bottom], index) {
  const first=rest[top[0]], last=rest[top.at(-1)];
  const dx=last[0]-first[0], dy=last[1]-first[1];
  const width=Math.hypot(dx,dy);
  const tx=width ? dx/width : 1, ty=width ? dy/width : 0;
  const nasal=index===0 ? 1 : -1;
  const columns=top.map((upper,k)=>{
    const lower=bottom[k], middle=rest.length+1;
    const taper=k===0 || k===top.length-1 ? 0 : Math.sin(Math.PI*k/(top.length-1));
    for (const id of [upper,upper,lower]) {
      rest.push(rest[id].slice());
      uv.push(uv[id].slice());
    }
    if (k) for (const a of [middle-1,middle]) {
      indices.push(a-3,a-2,a,a,a-2,a+1);
    }
    // Blend the irregular landmark line toward a continuous arc through
    // the canthi. Limit the correction on strongly tilted source images.
    const center=midpoint(rest[upper],rest[lower]);
    const u=clamp(((center[0]-first[0])*tx+(center[1]-first[1])*ty)/(width || 1));
    const y=first[1]+dy*u+width*.087*4*u*(1-u);
    const curve=taper ? clamp(y-(rest[upper][1]*.15+rest[lower][1]*.85),-.09*width,.09*width) : 0;
    return {
      upper,lower,middle,taper,curve,shift:width*.029*nasal*taper,
      topUV:uv[upper].slice(),bottomUV:uv[lower].slice(),
    };
  });
  const a=rest[top[4]], b=rest[bottom[4]];
  const height=Math.abs((b[1]-a[1])*tx-(b[0]-a[0])*ty);
  return {columns,width,height,tx,ty,mid:midpoint(a,b)};
}

// Unforced blinks are dominated by upper-lid descent and nasal lower-lid
// movement (PMID 7369314). Coefficients here are artistic, in eye-local units.
function moveEye(eye, rest, pos, uv, m, us, vs) {
  const {columns,width,tx,ty}=eye;
  const closure=clamp(m.blink+(1-m.blink)*.05*Math.max(0,m.smile));
  for (const {upper,lower,middle,taper,shift,curve,topUV,bottomUV} of columns) {
    const a=pos[upper], b=pos[lower];
    const up=pos[middle-1], mid=pos[middle], down=pos[middle+1];
    for (let axis=0;axis<3;axis++) {
      const u=a[axis], v=b[axis];
      const seam=u+(v-u)*.85+shift*(axis===0 ? tx : axis===1 ? ty : 0)+(axis===1 ? curve*.95 : 0);
      // Match x, y AND depth. Otherwise a tilted or rotated head shows a gap.
      up[axis]=a[axis]=u+(seam-u)*closure;
      down[axis]=b[axis]=v+(seam-v)*closure;
      mid[axis]=(a[axis]+b[axis])*.5;
    }
    const gaze=taper*taper*(1-closure);
    for (let axis=0;axis<2;axis++) {
      const scale=axis===0 ? us : vs;
      const normal=axis===0 ? -ty : tx;
      const lash=normal*width*.017*taper*closure;
      // The face unfolds skin just above/below the lashes. The aperture
      // samples the source at its current boundaries, not the open-eye rim.
      const u=rest[upper][axis], v=rest[lower][axis];
      const d=((v-u)*.85+shift*(axis===0 ? tx : ty))*closure;
      const e=((u-v)*.15+shift*(axis===0 ? tx : ty))*closure;
      const upperUV=uv[middle-1][axis]=topUV[axis]+d*scale;
      const lowerUV=uv[middle+1][axis]=bottomUV[axis]+e*scale;
      uv[upper][axis]=topUV[axis]-lash*scale;
      uv[lower][axis]=bottomUV[axis]+lash*.5*scale;
      uv[middle][axis]=(upperUV+lowerUV)*.5-(axis===0 ? m.gazeX*.034 : m.gazeY*.015)*gaze*scale;
    }
  }
}

function mesh(source,points,F) {
  const {width,height}=source;
  const center=midpoint(points[33],points[263]);
  const scale=Math.hypot(points[454][0]-points[234][0],points[454][1]-points[234][1]);
  const rest=points.map(p=>p.map((v,i)=>(v-center[i])/scale));
  const uv=points.map(([x,y])=>[x/width,y/height]);
  const indices=F.FACE_LANDMARKS_TESSELATION.map(e=>e.start);
  const oval=F.FACE_LANDMARKS_FACE_OVAL.map(e=>e.start);
  const mouth=midpoint(rest[61],rest[291]);
  const span=rest[291][0]-rest[61][0];
  // Extend the detected contour without copying the face into a separate billboard.
  let prev=oval;
  const reach=2*Math.hypot(width,height)/scale;
  for (const r of [1.09,1.24,1.45,1.75,2.2,3,5,Math.max(6,reach*2)]) {
    const ring=oval.map(id=>{
      const [x,y,z]=rest[id];
      const X=x*r,Y=(y-.15)*r+.15;
      uv.push([(X*scale+center[0])/width,(Y*scale+center[1])/height]);
      return rest.push([X,Y,z-.09*Math.min(1,r-1)])-1;
    });
    for (let i=0;i<ring.length;i++) {
      const j=(i+1)%ring.length;
      indices.push(prev[i],ring[i],ring[j],prev[i],ring[j],prev[j]);
    }
    prev=ring;
  }
  const surfaceCount=rest.length;
  const iris=eyes.map((pair,index)=>addEye(rest,uv,indices,pair,index));
  const innerStart=rest.length;
  const lipCenter=midpoint(rest[13],rest[14]);
  const mouthWidth=Math.max(.001,rest[308][0]-rest[78][0]);
  const innerContour=upper.map((index,i)=>{
    const [x,y]=midpoint(rest[index],rest[lower[i]]);
    const u=clamp((x-lipCenter[0])*2/mouthWidth,-1,1);
    return {u,y};
  });
  for (let i=0;i<upper.length;i++) {
    for (const edge of [upper,lower]) {
      rest.push(rest[edge[i]]);
      uv.push([(rest[edge[i]][0]-mouth[0])/span+.5,edge===upper?0:1]);
    }
    const a=innerStart+2*i;
    if (i) indices.push(a-2,a-1,a,a,a-1,a+1);
  }
  const weights=rest.map(([x,y],i)=>{
    const dx=(x-mouth[0])/span,dy=(y-mouth[1])/span;
    const brow=bell(Math.abs(x)-.22,y+.125,.155,.07);
    const corners=bell(Math.abs(dx)-.45,dy,.23,.24);
    const jaw=smooth((dy+.025)/.16)*smooth((1.72-dy)/.88)*bell(dx,0,.94,1);
    const strength=i<468?1:1-smooth((Math.hypot(x,(y-.1)*.92)-.48)/.65);
    // Distribute the fold over the surrounding lid, keeping the lashes thin.
    const side=x<0 ? 0 : 1;
    const {tx,ty,mid,width:w,height:h}=iris[side];
    const along=(x-mid[0])*tx+(y-mid[1])*ty;
    const offset=(y-mid[1])*tx-(x-mid[0])*ty;
    const fold=!w || !h || eyes[side].some(row=>row.includes(i)) ? 0 :
      bell(along,Math.abs(offset)-h*.68,w*.41,h*.39)*h*(offset<0 ? .35 : -.08);
    const shoulder = (1-strength)*smooth((y-.55)/.38)*(1-smooth((y-1.24)/1.12));
    return {dx,dy,brow,corners,jaw,strength,shoulder,foldX:-ty*fold,foldY:tx*fold,lip:bell(dx,dy,.53,.26)};
  });
  const edgeWeight=new Float32Array(rest.length);
  for (const {columns} of iris) {
    for (const {upper,taper} of columns) edgeWeight[upper]=Math.min(1,taper*2.55);
  }
  const verts=new Float32Array(rest.length*7);
  const pos=rest.map(p=>p.slice());
  function animate(m,opening,yaw,pitch,roll,voice={width:1,jaw:0},breath=0) {
    for (let i=0;i<surfaceCount;i++) {
      const [x,y,z]=rest[i], {dx,dy,brow,corners,jaw,lip}=weights[i];
      const side=Math.sign(x);
      const raise=m.lift+m.knit*(.27-Math.abs(x))*7+m.asymmetric*side*.56;
      const v=pos[i];
      v[0]=x+weights[i].foldX*m.blink+side*(corners*m.smile*.011-brow*m.knit*.012)
        +dx*lip*(span*(voice.width-1)-m.round*.075);
      v[1]=y+weights[i].foldY*m.blink-brow*raise*.027-corners*m.smile*.026-.01*weights[i].shoulder*breath+
        span*((opening*.16+voice.jaw*.07)*jaw-opening*lip*.047*(dy<0?1:0));
      v[2]=z+lip*m.round*.035-jaw*opening*.016;
    }
    for (const eye of iris) moveEye(eye,rest,pos,uv,m,scale/width,scale/height);
    // Open the lip contour only once. Lower lip, jaw and chin move together.
    for (let i=0;i<upper.length;i++) {
      const a=pos[upper[i]],b=pos[lower[i]];
      // Landmark density is highest by the corners. Using the vertex
      // index as distance produced a pointed V when the lips were pursed.
      const {u,y}=innerContour[i];
      const edge=Math.max(0,1-u*u)**(.72+.62*m.round);
      const gap=span*(.003+opening*(.192+.046*m.round))*edge;
      const relax=smooth(opening*2.4)*edge;
      const lift=.047+.032*m.round-.008*smooth(1-Math.abs(u)*4);
      const line=y+(lipCenter[1]-y)*relax*.83-
        m.smile*.023*(1-edge)*(1-.73*m.round)-opening*span*(lift+.043*m.round)*edge;
      if (i>0 && i<10 && m.round) {
        const x=lipCenter[0]+u*mouthWidth*(.29+.065*u*u);
        a[0]+=(x-a[0])*m.round;
        b[0]+=(x-b[0])*m.round;
      }
      if (i>0 && i<10) { a[1]=line; b[1]=line+gap; }
      pos[innerStart+i*2]=a;
      pos[innerStart+i*2+1]=b;
    }
    const sy=Math.sin(yaw),cy=Math.cos(yaw),sx=Math.sin(pitch),cx=Math.cos(pitch);
    const sr=Math.sin(roll),cr=Math.cos(roll);
    for (let i=0;i<pos.length;i++) {
      const [x,y,z]=pos[i], k=i<surfaceCount?weights[i].strength:1;
      const X=cy*x+sy*(z+.22), Z=cy*(z+.22)-sy*x;
      const Y=cx*(y-.27)-sx*Z;
      const n=i*7;
      verts[n]=x+k*(cr*X-sr*Y-x);
      verts[n+1]=y+k*(sr*X+cr*Y+.27-y);
      verts[n+2]=Z*cx+sx*(y-.27);
      verts[n+3]=uv[i][0];
      verts[n+4]=uv[i][1];
      // Distinguish lip interior (+1), eyeball (-1) and skin (0).
      verts[n+5]=i>=innerStart?1:i>=surfaceCount?-1:0;
      verts[n+6]=edgeWeight[i];
    }
    return verts;
  }
  const pixels=source.getContext("2d").getImageData(0,0,width,height).data;
  function visibleRow(row) {
    let count=0;
    for (let x=0;x<width;x+=3) if (pixels[(row*width+x)*4+3]>120) count++;
    return count>Math.max(2,scale*.024);
  }
  let crown=0, bottom=height;
  while (crown<height && !visibleRow(crown)) crown++;
  while (bottom>crown && !visibleRow(bottom-1)) bottom--;
  const above=clamp((center[1]-crown)/scale,.52,1.8);
  const below=(height-center[1])/scale;
  const size=Math.min(301,306/above);
  // Share this renderer's actual rest-pose camera with V4. Crown and lip are
  // fractions of the output texture, not of an uncropped input photograph.
  const eyeY=68+above*size;
  const projection=Object.freeze({
    crown:clamp((eyeY+(crown-center[1])/scale*size)/1448),
    lip:clamp((eyeY+midpoint(rest[13],rest[14])[1]*size)/1448),
    bottom:clamp((eyeY+(bottom-center[1])/scale*size)/1448),
  });
  const lids=eyes.map(([top])=>[...uv[top[0]],...uv[top.at(-1)]]);
  return {animate, lids, indices:new Uint16Array(indices), size, above, below,eyeY,projection};
}

const vs=`#version 300 es
in vec3 position;
in vec2 tex;
in float inside;
in float lash;
out float closure;
uniform vec3 frame;
out vec2 uv;
flat out float cavity;
void main(){
  vec2 px=position.xy*frame.x+vec2(543.,frame.y);
  gl_Position=vec4(px.x/543.-1.,1.-px.y/724.,clamp(-position.z*.2,-.9,.9),1.);
  uv=tex; cavity=inside; closure=lash;
}`;
const fs=`#version 300 es
precision highp float;
in vec2 uv;
in float closure;
flat in float cavity;
uniform sampler2D image;
uniform float gap;
uniform float rounded;
uniform vec4 eyeL, eyeR;
uniform float blink;
out vec4 color;
void main(){
  float edge=(1.-closure)/max(.001,fwidth(closure));
  if(cavity>.5) {
    float x=abs(uv.x-.5)*2.;
    float y=uv.y;
    // Mouth space follows the inner contour. The central incisors stay
    // under the upper lip, while the tongue follows the floor of the jaw.
    float vault = 1. - smoothstep(.13,.95,x);
    float side = 1. - smoothstep(.43,.9,x);
    float relief = .025*exp(-x*x*350.) + .019*exp(-pow(abs(x-.235)*32.,2.));
    float rim = (.325-.11*x*x-relief)*mix(1.,.76,smoothstep(.5,1.,gap));
    float yscale = max(.23,gap);
    float aa = min(.15,max(.028,fwidth(y)*.72));
    float mask = 1.-smoothstep(rim-aa,rim+aa,y);
    float exposure = smoothstep(.16,.60,gap)*(1.-.89*rounded)*side;
    float enamel = (.52+.42*smoothstep(.0,.21,y))*(.74+.26*vault);
    enamel *= 1.-.125*exp(-pow(abs(x-.238)*43.,2.))-.09*exp(-x*x*1500.);
    vec3 teeth = vec3(.85,.789,.737)*enamel;
    float tongue = smoothstep(.46,.85,y+.075*cos(5.*x))*smoothstep(.14,.68,gap);
    vec3 well = mix(vec3(.132,.041,.057),vec3(.29,.105,.115),vault*(.5+.5*y));
    vec3 muscle = vec3(.575,.274,.262)*(.87+.13*cos(8.*x))*(.82+.18*vault);
    vec3 insideColor = mix(well,muscle,tongue);
    insideColor = mix(insideColor,teeth,mask*exposure);
    insideColor *= (.70+.30*vault)*(.70+.30*smoothstep(0.,.15,min(y,1.-y)*yscale));
    color=vec4(insideColor,1.);
  } else {
    if(any(lessThan(uv,vec2(0)))||any(greaterThan(uv,vec2(1))))discard;
    color=texture(image,uv);
    // A single open-eye texture would stretch every lash into a vertical
    // streak. Sample this subject's upper lid in eye-local coordinates,
    // excluding the eyeball and preserving both corners and the crease.
    if(blink>.01 && cavity>-.5) {
      vec4 eye=uv.x<(eyeL.x+eyeR.z)*.5 ? eyeL : eyeR;
      vec2 size=vec2(textureSize(image,0));
      vec2 axis=(eye.zw-eye.xy)*size;
      float span=max(length(axis),1.);
      vec2 t=axis/span, n=vec2(-t.y,t.x), p=(uv-eye.xy)*size/span;
      float x=dot(p,t), y=dot(p,n);
      float bow=clamp(x*(1.-x)*4.,0.,1.);
      // Take skin from just above this eye's own lid, not the brow.
      // Flatten the UV stretch near the closing edge and blend across the
      // canthi. The natural fold fades as it opens out over the eyeball.
      float band=smoothstep(-.50,-.30,y)*(1.-smoothstep(-.07*bow,.14-.07*bow,y));
      float blend=smoothstep(.0,.27,bow)*band*smoothstep(.0,.65,blink);
      if(blend>.0){
        float row = -.215-.196*bow+.13*min(.0,y+.10*bow);
        vec2 sampleUV=eye.xy+(x*t+row*n)*span/size;
        vec2 offset=(.057*t-.014*n)*span/size;
        vec3 skin=(texture(image,sampleUV).rgb*.34+
          (texture(image,sampleUV+offset).rgb+texture(image,sampleUV-offset).rgb)*.22+
          (texture(image,sampleUV+offset*2.).rgb+texture(image,sampleUV-offset*2.).rgb)*.11);
        float fullness=.88+.14*smoothstep(.0,.22,-y);
        float fold=1.-.052*exp(-pow(abs(y+.30*bow+.025)*11.,2.))*bow;
        color.rgb=mix(color.rgb,skin*fullness*fold,blend);
      }
    }
    // A soft occlusion just above a tapering lash root. Keep some lid
    // shadow in the half-open pose while the iris is still visible.
    float root=1.-smoothstep(.12,2.45,edge);
    float soft=1.-smoothstep(.25,5.9,edge);
    float shadow=smoothstep(.0,.7,blink)*smoothstep(.43,.96,closure);
    color.rgb*=1.-vec3(.56,.628,.637)*shadow*(.76*root+.24*soft);
    color.a*=smoothstep(0.,.032,min(uv.x,1.-uv.x))*smoothstep(0.,.016,uv.y);
  }
}`;

function renderer(source,geometry,onContextEvent) {
  const surface=document.createElement("canvas");
  // Match the destination grid; drawing a smaller buffer back to the
  // portrait canvas blurred lashes and the upper lip on desktop.
  surface.width=1086; surface.height=1448;
  const gl=surface.getContext("webgl2",{alpha:true,premultipliedAlpha:false,antialias:true});
  if (!gl) throw new RenderError(RENDER_ERROR_CODES.WEBGL2_UNAVAILABLE);
  let lost=false;
  surface.addEventListener("webglcontextlost",(event)=>{
    try { event.preventDefault(); } catch (error) {}
    lost=true;
    try { onContextEvent?.(new RenderError(RENDER_ERROR_CODES.CONTEXT_LOST), "lost"); } catch (error) {}
  });
  surface.addEventListener("webglcontextrestored",()=>{
    // Resources must be rebuilt by a fresh portrait; never auto-retry in a loop.
    try { onContextEvent?.(null, "restored"); } catch (error) {}
  });
  const program=gl.createProgram();
  for (const [type,code] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]) {
    const shader=gl.createShader(type);
    gl.shaderSource(shader,code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED,'（着色器初始化失败）');
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED,'（着色器链接失败）');
  gl.useProgram(program);
  const buffer=gl.createBuffer(), index=gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,index);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,geometry.indices,gl.STATIC_DRAW);
  for (const [key,count,offset] of [["position",3,0],["tex",2,12],["inside",1,20],["lash",1,24]]) {
    const id=gl.getAttribLocation(program,key);
    gl.enableVertexAttribArray(id);
    gl.vertexAttribPointer(id,count,gl.FLOAT,false,28,offset);
  }
  const texture=gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D,texture);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,source);
  const frame=gl.getUniformLocation(program,"frame"),gap=gl.getUniformLocation(program,"gap");
  const blink=gl.getUniformLocation(program,"blink");
  const rounded=gl.getUniformLocation(program,"rounded");
  const eyeY=geometry.eyeY;
  gl.uniform4f(gl.getUniformLocation(program,"eyeL"),...geometry.lids[0]);
  gl.uniform4f(gl.getUniformLocation(program,"eyeR"),...geometry.lids[1]);
  return {
    paint(c,vertices,opening,thumb=false,closure=0,round=0) {
      if (lost || gl.isContextLost()) throw new RenderError(RENDER_ERROR_CODES.CONTEXT_LOST);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.DYNAMIC_DRAW);
      gl.uniform3f(frame,geometry.size,eyeY,0);
      gl.uniform1f(blink,closure);
      gl.uniform1f(rounded,round);
      gl.uniform1f(gap,opening);
      gl.drawElements(gl.TRIANGLES,geometry.indices.length,gl.UNSIGNED_SHORT,0);
      const k=surface.width/1086;
      const size=geometry.size*k*2.34;
      c.clearRect(0,0,c.canvas.width,c.canvas.height);
      if (thumb) c.drawImage(surface,(surface.width-size)/2,eyeY*k-size*.44,size,size,0,0,c.canvas.width,c.canvas.height);
      else c.drawImage(surface,0,0,c.canvas.width,c.canvas.height);
    },
    dispose() {
      try {
        gl.deleteTexture(texture);
        gl.deleteBuffer(buffer);
        gl.deleteBuffer(index);
        gl.deleteProgram(program);
        if (!lost) gl.getExtension("WEBGL_lose_context")?.loseContext();
      } catch (error) {}
    },
  };
}

export function createPortrait(source,points,F) {
  let geometry;
  try {
    geometry=mesh(source,points,F);
  } catch (error) {
    throw normalizeRenderError(error,RENDER_ERROR_CODES.RENDER_FAILED);
  }
  let frame,context,pose={},opening=0,targetGap=0,last=0;
  let errorHandler=null,renderError=null;
  const start=performance.now(),m=expressionTargets({});
  const transition=createLipTransition();
  let respondAt=start-2000;
  function reportError(error) {
    renderError=renderError || normalizeRenderError(error,RENDER_ERROR_CODES.RENDER_FAILED);
    try { errorHandler?.(renderError); } catch (handlerError) {}
    return renderError;
  }
  function pause() {
    cancelAnimationFrame(frame);
    frame=undefined;
    context=null;
  }
  const gpu=renderer(source,geometry,(error,kind)=>{
    if (kind==="lost") {
      pause();
      reportError(error);
    }
  });
  function tick(now,force=false,external=false) {
    if (!context) return;
    if (renderError) { pause(); return; }
    if (!external) frame=requestAnimationFrame(tick);
    const continuousLid=Number.isFinite(pose.eyeOpen);
    const lidChanged=continuousLid && Math.abs(1-clamp(pose.eyeOpen)-m.blink)>.0001;
    if (document.hidden || (!force && !lidChanged && now-last<32)) return;
    const dt=last && (external || !force) ? clamp(now-last,0,100) : 16;
    last=now;
    const t=(now-start)/1000;
    const level=pose.motionLevel || "full";
    const full=level==="full" && pose.natural!==false && !stopped(pose);
    const amp=full ? 1 : level==="reduce" && pose.natural!==false ? .22 : 0;
    const target=expressionTargets(pose);
    const welcome=full && !external && t<1.7 && !stopped(pose) && pose.state!=="speaking"
      && (!pose.expression || pose.expression==="neutral") ? Math.sin(Math.PI*t/1.7) : 0;
    const beat=clamp((now-respondAt)/1000,0,1.2);
    const response=full && !external && beat>=0 && beat<1.2?Math.sin(Math.PI*beat/1.2):0;
    target.smile+=welcome*.49;
    target.lift+=.26*welcome+.17*response;
    if (level==="off") {
      target.blink=target.gazeX=target.gazeY=0;
      target.smile=target.lift=target.knit=target.asymmetric=target.tilt=0;
      Object.assign(m,target);
    }
    if (full && !pose.posture && !target.gazeX && pose.state!=="speaking") target.gazeX=.12*Math.sin(1.43*t)+.09*Math.sin(t*2.32);
    if (stopped(pose) || (external && pose.affect)) Object.assign(m,target);
    for (const key of Object.keys(m)) {
      if (key==="blink" && continuousLid) {
        m.blink=target.blink;
        continue;
      }
      // V4 has already eased the phrase-level controls. Retain only a short
      // mesh response there, instead of adding a second long expression delay.
      const tau=key==="blink"?(target.blink?19:39):key==="round"?54:pose.affect?48:155;
      m[key]+=(target[key]-m[key])*(1-Math.exp(-dt/tau));
    }
    let voice=mouthTargets(pose,targetGap);
    if (external) {
      // The playback meter already handles attack and release. Easing the
      // aperture again hides short vowels. Blend only adjacent lip shapes.
      voice=transition({...voice,round:target.round},now);
      m.round=voice.round;
      opening=voice.gap;
    } else {
      opening=voice.gap ? opening+(voice.gap-opening)*(1-Math.exp(-dt/33)) : 0;
    }
    const nod=welcome*Math.sin(t*4.6)*.064+response*Math.sin(beat*5.2)*.055;
    // The mesh projects +pitch upward. V4's pose uses screen coordinates and
    // already includes the neck lag, so don't apply another periodic head sway.
    const body=pose.posture;
    const vertices=body ? geometry.animate(m,opening,
      amp*body.yaw,-amp*body.pitch,amp*body.roll,voice,amp*body.breath)
      : geometry.animate(m,opening,
        amp*(.039*Math.sin(.92*t)+.018*Math.sin(1.7*t)+.078*m.gazeX),
        amp*(nod+.015*Math.sin(t*1.44)+.019*opening+.05*m.gazeY),
        amp*(m.tilt+.013*Math.sin(.87*t)),voice);
    try {
      gpu.paint(context,vertices,opening,false,m.blink,m.round);
    } catch (error) {
      pause();
      reportError(error);
      return;
    }
    if (!full && Math.abs(voice.gap-opening)<.001 && Object.keys(m).every(k=>Math.abs(m[k]-target[k])<.001)) {
      cancelAnimationFrame(frame); frame=undefined;
    }
  }
  function snapshotVertices(next,amount) {
    const target=expressionTargets(next);
    const voice=mouthTargets(next,amount);
    const body=next.posture;
    return {vertices:geometry.animate(target,voice.gap,body?.yaw||0,-(body?.pitch||0),body?.roll||0,voice,body?.breath||0),
      opening:voice.gap,blink:target.blink,round:target.round};
  }
  return {
    thumbnail(c) {
      if (renderError) throw renderError;
      try { gpu.paint(c,geometry.animate(m,0,0,0,0),0,true); }
      catch (error) { pause(); throw reportError(error); }
    },
    renderPreview(c,previewPose={},amount=0) {
      if (renderError) throw renderError;
      const next={eyelid:"open",mouth:"closed",expression:"neutral",state:"ready",motionLevel:"off",natural:false,...previewPose};
      const {vertices,opening:open,blink,round}=snapshotVertices(next,amount);
      try { gpu.paint(c,vertices,open,false,blink,round); }
      catch (error) { pause(); throw reportError(error); }
      return true;
    },
    draw(c,next,amount) {
      if (renderError) throw renderError;
      if (next.state!==pose.state && ["listening","thinking","preparing","speaking"].includes(next.state))
        respondAt=performance.now();
      context=c; pose=next; targetGap=amount;
      if (!amount || pose.mouth==="pressed" || pose.mouth==="closed") opening=0;
      if (stopped(next)) {
        opening=targetGap=0;
        m.round=0;
        cancelAnimationFrame(frame);
        frame=undefined;
      }
      // V4 provides the real animation clock and owns the RAF. Running
      // another loop delayed the lips and replayed a stale pose on stop.
      if (next.posture && Number.isFinite(next.now)) {
        if (frame!==undefined) {cancelAnimationFrame(frame); frame=undefined;}
        tick(next.now,true,true);
      } else if (frame===undefined) tick(performance.now(),true);
    },
    setErrorHandler(handler) {
      errorHandler=typeof handler==="function"?handler:null;
      if (renderError && errorHandler) { try { errorHandler(renderError); } catch (error) {} }
    },
    getRenderError() { return renderError; },
    get projection() { return geometry.projection; },
    framing(value) {
      return framingFor(geometry,value);
    },
    pause,
    dispose() { pause(); gpu.dispose(); },
  };
}
