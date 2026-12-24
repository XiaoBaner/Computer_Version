import { speechPose } from "./natural-mouth.mjs";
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

export function mouthTargets(pose, amount) {
  if (pose.state==="interrupted" || pose.state==="closing" || !amount)
    return {gap:0, width:1, jaw:0};
  // Convert the default character's pixel-based jaw excursion to mesh units.
  const [gap,width,,,,jaw] = speechPose(amount,pose.mouthTone,pose.jawLevel ?? amount);
  const base = {gap:clamp(gap/.79), width, jaw:clamp(jaw/10.6)};
  // Five mouth groups map to explicit lip/jaw shapes for viseme/pose driven speech:
  // closed, slightly_open, wide, round, pressed.
  switch (pose.mouth) {
    case "pressed": return {gap:0, width:0.82, jaw:0};
    case "round": return {gap:clamp(base.gap*1.05), width:0.62, jaw:clamp(base.jaw*0.55)};
    case "wide": return {gap:clamp(base.gap*1.12), width:1.1, jaw:clamp(base.jaw*1.08)};
    case "slightly_open": return {gap:clamp(base.gap*0.55), width:0.94, jaw:clamp(base.jaw*0.6)};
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
  const interrupted=pose.state==="interrupted" || pose.expression==="interrupted";
  return {
    smile:interrupted?0:concern?-.36:thinking?-.13:pose.expression==="relief"?1:attentive?.45:.22,
    lift:eyesNeutral ? 0 : attentive ? .55 : clarify ? .68 : thinking ? -.3 : concern ? .34 : 0,
    knit:eyesNeutral ? 0 : concern ? 1 : thinking ? .42 : 0, asymmetric:!eyesNeutral && clarify ? 1 : 0,
    round:pose.mouth==="round" && !interrupted?1:0,
    blink:pose.eyelid==="closed"?1:pose.eyelid==="half"?.52:0,
    gazeX:clamp(pose.gazeX||0,-1,1),gazeY:clamp(pose.gazeY||0,-1,1),
    tilt:thinking?.038:concern?-.036:clarify?.029:0,
  };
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
  // Eye interiors have independent UVs. Lids follow the detected lash lines.
  const iris=[];
  for (const [top,bottom] of eyes) {
    const loop=top.concat(bottom.slice(1,-1).reverse());
    const middle=midpoint(rest[top[4]],rest[bottom[4]]);
    const id=rest.push(middle)-1;
    uv.push(midpoint(uv[top[4]],uv[bottom[4]]));
    iris.push({id,top,bottom});
    loop.forEach((v,i)=>indices.push(id,v,loop[(i+1)%loop.length]));
  }
  const innerStart=rest.length;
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
    const [up,down]=x<0?eyes[0]:eyes[1];
    const mid=midpoint(rest[up[4]],rest[down[4]]);
    const offset=y-mid[1];
    const fold=up.includes(i)||down.includes(i)?0:
      bell(x-mid[0],Math.abs(offset)-.047,.083,.031)*(offset<0 ? .027 : -.009);
    return {dx,dy,brow,corners,jaw,strength,fold,lip:bell(dx,dy,.53,.26)};
  });
  const edgeWeight=new Float32Array(rest.length);
  for (const {top,bottom,id} of iris) {
    edgeWeight[id]=1;
    for (const ids of [top,bottom]) ids.forEach((i,k)=>edgeWeight[i]=Math.min(1,Math.sin(k*Math.PI/8)*1.6));
  }
  const verts=new Float32Array(rest.length*7);
  const pos=rest.map(p=>p.slice());
  function animate(m,opening,yaw,pitch,roll,voice={width:1,jaw:0}) {
    for (let i=0;i<surfaceCount;i++) {
      const [x,y,z]=rest[i], {dx,dy,brow,corners,jaw,lip}=weights[i];
      const side=Math.sign(x);
      const raise=m.lift+m.knit*(.27-Math.abs(x))*7+m.asymmetric*side*.56;
      const v=pos[i];
      v[0]=x+side*(corners*m.smile*.011-brow*m.knit*.012)
        +dx*lip*(span*(voice.width-1)-m.round*.075);
      v[1]=y+weights[i].fold*m.blink-brow*raise*.027-corners*m.smile*.026+
        span*((opening*.16+voice.jaw*.07)*jaw-opening*lip*.047*(dy<0?1:0));
      v[2]=z+lip*m.round*.035-jaw*opening*.016;
    }
    for (const {top,bottom,id} of iris) {
      for (let k=1;k<top.length-1;k++) {
        const a=pos[top[k]],b=pos[bottom[k]],gap=b[1]-a[1];
        const closure=clamp(m.blink+.08*Math.max(0,m.smile),0,.997);
        a[1]+=gap*.72*closure;
        b[1]-=gap*.28*closure;
      }
      pos[id]=midpoint(pos[top[4]],pos[bottom[4]]);
      pos[id][0]+=m.gazeX*.024;
      pos[id][1]+=m.gazeY*.008*(1-m.blink);
    }
    // Open the lip contour only once. Lower lip, jaw and chin move together.
    for (let i=0;i<upper.length;i++) {
      const a=pos[upper[i]],b=pos[lower[i]];
      const edge=Math.sin(Math.PI*i/10);
      const gap=span*(.005+opening*(.195+.045*m.round))*edge;
      const line=(rest[upper[i]][1]+rest[lower[i]][1])/2-
        m.smile*.023*(1-edge)-opening*span*.045*edge;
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
      verts[n+5]=i>=innerStart?1:0;
      verts[n+6]=edgeWeight[i]*smooth((m.blink-.45)/.46);
    }
    return verts;
  }
  const pixels=source.getContext("2d").getImageData(0,0,width,height).data;
  let crown=0;
  for (;crown<height;crown++) {
    let count=0;
    for (let x=0;x<width;x+=3) if (pixels[(crown*width+x)*4+3]>120) count++;
    if (count>Math.max(2,scale*.024)) break;
  }
  const above=clamp((center[1]-crown)/scale,.52,1.8);
  const below=(height-center[1])/scale;
  const size=Math.min(301,306/above);
  return {animate, indices:new Uint16Array(indices), size, above, below};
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
out vec4 color;
void main(){
  if(cavity>.5) {
    float x=abs(uv.x-.5)*2.;
    float y=uv.y;
    float light=1.-smoothstep(.18,.96,x);
    float teeth=(1.-smoothstep(.24,.34,y+.13*x*x))*smoothstep(.05,.38,gap)*light;
    float tongue=smoothstep(.55,1.,y)*light;
    vec3 interior=mix(vec3(.13,.047,.053),vec3(.57,.22,.245),tongue);
    color=vec4(mix(interior,vec3(.85,.785,.714),teeth*(.68+.32*smoothstep(0.,.12,y))),1.);
  } else {
    if(any(lessThan(uv,vec2(0)))||any(greaterThan(uv,vec2(1))))discard;
    color=texture(image,uv);
    color.rgb=mix(color.rgb,vec3(.21,.12,.09),.88*smoothstep(.68,.985,closure));
    color.a*=smoothstep(0.,.032,min(uv.x,1.-uv.x))*smoothstep(0.,.016,uv.y);
  }
}`;

function renderer(source,geometry,onContextEvent) {
  const surface=document.createElement("canvas");
  surface.width=864; surface.height=1152;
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
  const eyeY=68+geometry.above*geometry.size;
  return {
    paint(c,vertices,opening,thumb=false) {
      if (lost || gl.isContextLost()) throw new RenderError(RENDER_ERROR_CODES.CONTEXT_LOST);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.DYNAMIC_DRAW);
      gl.uniform3f(frame,geometry.size,eyeY,0);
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
  let respondAt=start-2000, lastBlink=-Infinity;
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
  function tick(now,force=false) {
    if (!context) return;
    if (renderError) { pause(); return; }
    frame=requestAnimationFrame(tick);
    if (document.hidden || (!force && now-last<32)) return;
    const dt=force ? 16 : Math.min(100,now-last);
    last=now;
    const t=(now-start)/1000;
    const level=pose.motionLevel || "full";
    const full=level==="full" && pose.natural!==false;
    const amp=full ? 1 : level==="reduce" && pose.natural!==false ? .22 : 0;
    const target=expressionTargets(pose);
    const welcome=full && t<1.7?Math.sin(Math.PI*t/1.7):0;
    const beat=clamp((now-respondAt)/1000,0,1.2);
    const response=full && beat>=0 && beat<1.2?Math.sin(Math.PI*beat/1.2):0;
    if (full && t>.55 && t<.69 && now-lastBlink>500) target.blink=1;
    target.smile+=welcome*.49;
    target.lift+=.26*welcome+.17*response;
    if (level==="off") {
      target.blink=target.gazeX=target.gazeY=0;
      target.smile=target.lift=target.knit=target.asymmetric=target.tilt=0;
      Object.assign(m,target);
    }
    if (full && !target.gazeX && pose.state!=="speaking") target.gazeX=.12*Math.sin(1.43*t)+.09*Math.sin(t*2.32);
    for (const key of Object.keys(m)) {
      const tau=key==="blink"?(target.blink?19:39):key==="round"?54:155;
      m[key]+=(target[key]-m[key])*(1-Math.exp(-dt/tau));
    }
    const voice=mouthTargets(pose,targetGap);
    opening+=(voice.gap-opening)*(1-Math.exp(-dt/33));
    const nod=welcome*Math.sin(t*4.6)*.064+response*Math.sin(beat*5.2)*.055;
    const vertices=geometry.animate(m,opening,
      amp*(.039*Math.sin(.92*t)+.018*Math.sin(1.7*t)+.078*m.gazeX),
      amp*(nod+.015*Math.sin(t*1.44)+.019*opening+.05*m.gazeY),
      amp*(m.tilt+.013*Math.sin(.87*t)),voice);
    try {
      gpu.paint(context,vertices,opening);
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
    const staticPose={state:next.state || "ready",mouth:next.mouth,expression:next.expression,eyelid:next.eyelid,mouthTone:next.mouthTone,jawLevel:next.jawLevel,gazeX:0,gazeY:0,motionLevel:"off",natural:false};
    return {vertices:geometry.animate(target,clamp(amount),0,0,0,voice),opening:clamp(amount),pose:staticPose};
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
      const {vertices,opening:open}=snapshotVertices(next,amount);
      try { gpu.paint(c,vertices,open,false); }
      catch (error) { pause(); throw reportError(error); }
      return true;
    },
    draw(c,next,amount) {
      if (renderError) throw renderError;
      if (next.eyelid==="closed") lastBlink=performance.now();
      if (next.state!==pose.state && ["listening","thinking","preparing","speaking"].includes(next.state))
        respondAt=performance.now();
      context=c; pose=next; targetGap=amount;
      if (pose.state==="interrupted" || !amount) opening=0;
      if (next.state==="interrupted" || next.state==="closing") {
        opening=targetGap=0;
        m.round=0;
        cancelAnimationFrame(frame);
        frame=undefined;
      }
      if (frame===undefined) tick(performance.now(),true);
    },
    setErrorHandler(handler) {
      errorHandler=typeof handler==="function"?handler:null;
      if (renderError && errorHandler) { try { errorHandler(renderError); } catch (error) {} }
    },
    getRenderError() { return renderError; },
    framing(value) {
      return framingFor(geometry,value);
    },
    pause,
    dispose() { pause(); gpu.dispose(); },
  };
}
