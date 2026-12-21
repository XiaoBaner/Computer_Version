import { speechPose } from "./natural-mouth.mjs";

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
  if (["interrupted","interrupting","cancelling","closing"].includes(pose.state) || !amount)
    return {gap:0, width:1, jaw:0};
  // Convert the default character's pixel-based jaw excursion to mesh units.
  const [gap,width,,,,jaw] = speechPose(amount,pose.mouthTone,pose.jawLevel ?? amount);
  return {gap:clamp(gap/.79), width, jaw:clamp(jaw/10.6)};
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
  const state=pose.state, stopped=["interrupted","interrupting","cancelling","closing"].includes(state);
  const thinking=["preparing","thinking","streaming","tts_preparing"].includes(state);
  let key=pose.expression;
  if(stopped) key="interrupted";
  else if(thinking && (!key || key==="neutral" || key==="attentive")) key="thoughtful";
  else if(!key || key==="neutral") key=state==="listening"?"attentive":state==="speaking"?"speaking":"neutral";
  // Smile, brow height, brow tension, asymmetric lift, roll (radians).
  const [smile,lift,knit,asymmetric,tilt]=({
    neutral:[.12,0,0,0,0], attentive:[.37,.44,0,.08,-.021],
    thoughtful:[-.10,-.18,.48,.06,.033], concern:[-.38,.26,.91,0,-.047],
    clarify:[.08,.49,.08,.84,.031], relief:[.92,.18,0,.09,-.012],
    speaking:[.32,.24,0,.13,0], interrupted:[0,.12,.14,0,0],
  })[key] || [.12,0,0,0,0];
  const neutralEyes=pose.eyeExpression==="neutral";
  return {smile,tilt,lift:neutralEyes?0:lift,knit:neutralEyes?0:knit,asymmetric:neutralEyes?0:asymmetric,
    round:pose.mouth==="round" && !stopped?1:0,
    blink:clamp(pose.blinkAmount ?? (pose.eyelid==="closed"?1:pose.eyelid==="half"?.52:0)),
    gazeX:clamp(pose.gazeX||0,-1,1),gazeY:clamp(pose.gazeY||0,-1,1)};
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
    // Separate vertices let lids slide over the eyeball without flattening the iris.
    const rim=loop.map(i=>{uv.push(uv[i].slice());return rest.push(rest[i].slice())-1;});
    iris.push({id,top,bottom,rim,loop});
    rim.forEach((v,i)=>indices.push(id,v,rim[(i+1)%rim.length]));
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
    const corners=bell(Math.abs(dx)-.45,dy,.27,.26);
    const cheek=bell(Math.abs(x)-.29,y-.22,.15,.14);
    const jaw=smooth((dy+.025)/.16)*smooth((1.72-dy)/.88)*bell(dx,0,.94,1);
    const strength=i<468?1:1-smooth((Math.hypot(x,(y-.1)*.92)-.48)/.65);
    // Distribute the fold over the surrounding lid, keeping the lashes thin.
    const [up,down]=x<0?eyes[0]:eyes[1];
    const mid=midpoint(rest[up[4]],rest[down[4]]);
    const offset=y-mid[1];
    const fold=up.includes(i)||down.includes(i)?0:
      bell(x-mid[0],Math.abs(offset)-.047,.083,.031)*(offset<0 ? .027 : -.009);
    return {dx,dy,brow,corners,cheek,jaw,strength,fold,lip:bell(dx,dy,.53,.26)};
  });
  // Smooth the face normals once in rest space. Relight only the change
  // from the original camera angle so the source lighting is not doubled.
  const normals=rest.map(()=>[0,0,0]);
  for(let i=0;i<indices.length;i+=3){
    const [a,b,c]=indices.slice(i,i+3);
    if(Math.max(a,b,c)>=468) continue;
    const [x,y,z]=rest[b].map((n,k)=>n-rest[a][k]);
    const [u,v,w]=rest[c].map((n,k)=>n-rest[a][k]);
    const normal=[y*w-z*v,z*u-x*w,x*v-y*u];
    for(const id of [a,b,c]) for(let k=0;k<3;k++) normals[id][k]+=normal[k]*Math.sign(normal[2]);
  }
  for(const n of normals){
    const len=Math.hypot(...n)||1;
    for(let k=0;k<3;k++) n[k]/=len;
  }
  const edgeWeight=new Float32Array(rest.length);
  const lidOffset=new Float32Array(rest.length);
  for (const {top,bottom,id,rim} of iris) {
    edgeWeight[id]=1;
    for(const v of rim) edgeWeight[v]=1;
    for (const ids of [top,bottom]) ids.forEach((i,k)=>{
      const weight=Math.min(1,Math.sin(k*Math.PI/8)*1.9);
      edgeWeight[i]=weight*(ids===top?1:-1);
      lidOffset[i]=weight*(ids===top?-.019:.012)*scale/height;
    });
  }
  const verts=new Float32Array(rest.length*8);
  const pos=rest.map(p=>p.slice());
  function animate(m,opening,yaw,pitch,roll,voice={width:1,jaw:0},breath=0) {
    for (let i=0;i<surfaceCount;i++) {
      const [x,y,z]=rest[i], {dx,dy,brow,corners,jaw,lip}=weights[i];
      const side=Math.sign(x);
      const raise=m.lift+m.knit*(.27-Math.abs(x))*7+m.asymmetric*side*.56;
      const v=pos[i];
      v[0]=x+side*(corners*m.smile*.011-brow*m.knit*.012)
        +dx*lip*(span*(voice.width-1)-m.round*.075);
      v[1]=y-weights[i].cheek*Math.max(0,m.smile)*.016+weights[i].fold*m.blink-brow*raise*.033-corners*m.smile*.031+
        span*((opening*.16+voice.jaw*.07)*jaw-opening*lip*.047*(dy<0?1:0));
      v[2]=z+lip*m.round*.035-jaw*opening*.016;
    }
    for (const {top,bottom,id,rim,loop} of iris) {
      for (let k=1;k<top.length-1;k++) {
        const a=pos[top[k]],b=pos[bottom[k]],gap=b[1]-a[1];
        const closure=clamp(m.blink+.08*Math.max(0,m.smile),0,.997);
        a[1]+=gap*.83*closure;
        b[1]-=gap*.17*closure;
      }
      pos[id]=midpoint(pos[top[4]],pos[bottom[4]]);
      const sample=(i,weight)=>{
        const v=pos[i];
        uv[i][0]=(center[0]+scale*(v[0]-m.gazeX*.014*weight))/width;
        uv[i][1]=(center[1]+scale*(v[1]-m.gazeY*.008*weight))/height;
      };
      sample(id,1);
      rim.forEach((v,i)=>{pos[v]=pos[loop[i]];sample(v,.33);});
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
      const n=i*8;
      const [nx,ny,nz]=normals[i];
      const light=(-.55*nz-.76*nx)*sy+(.48*nz+.76*ny)*sx;
      verts[n+7]=clamp(light*.56,-.075,.075);
      verts[n]=x+k*(cr*X-sr*Y-x);
      verts[n+1]=y+k*(sr*X+cr*Y+.27-y)-breath*bell(x,y-1.18,1.3,.64);
      verts[n+2]=Z*cx+sx*(y-.27);
      verts[n+3]=uv[i][0];
      verts[n+4]=uv[i][1]+lidOffset[i]*smooth(m.blink);
      verts[n+5]=i>=innerStart?1:0;
      verts[n+6]=edgeWeight[i]*smooth((m.blink-.56)/.42);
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
  return {animate,center,scale, indices:new Uint16Array(indices), size, above, below};
}

const vs=`#version 300 es
in vec3 position;
in vec2 tex;
in float inside;
in float lash;
in float relight;
out float lightChange;
out float closure;
uniform vec3 frame;
out vec2 uv;
flat out float cavity;
void main(){
  vec2 px=position.xy*frame.x+vec2(frame.z,frame.y);
  gl_Position=vec4(px.x/543.-1.,1.-px.y/724.,clamp(-position.z*.2,-.9,.9),1.);
  uv=tex; lightChange=relight; cavity=inside; closure=lash;
}`;
const fs=`#version 300 es
precision highp float;
in vec2 uv;
in float closure;
in float lightChange;
flat in float cavity;
uniform sampler2D image;
uniform bool premultiplied;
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
    if(premultiplied && color.a>.001) color.rgb/=color.a;
    color.rgb+=lightChange*4.*color.rgb*(1.-color.rgb);
    float lash=closure>0.?smoothstep(.81,.998,closure):smoothstep(.68,.99,-closure);
    color.rgb=mix(color.rgb,vec3(.18,.10,.075),.91*lash);
    color.a*=smoothstep(0.,.032,min(uv.x,1.-uv.x))*smoothstep(0.,.016,uv.y);
  }
}`;

function renderer(source,geometry) {
  const surface=document.createElement("canvas");
  // Add actual samples for high-detail photos. Keep 3:4 projection and the
  // original preset resolution; avoid upscaling small inputs on the GPU.
  const hd=geometry.originX==null && geometry.scale>=geometry.size*1.28;
  surface.width=hd?1629:1086; surface.height=hd?2172:1448;
  const gl=surface.getContext("webgl2",{alpha:true,premultipliedAlpha:false,antialias:true});
  if (!gl) throw Error("当前设备需要开启浏览器硬件加速才能显示动态数字人。");
  const program=gl.createProgram();
  for (const [type,code] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]) {
    const shader=gl.createShader(type);
    gl.shaderSource(shader,code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const buffer=gl.createBuffer(), index=gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,index);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,geometry.indices,gl.STATIC_DRAW);
  for (const [key,count,offset] of [["position",3,0],["tex",2,12],["inside",1,20],["lash",1,24],["relight",1,28]]) {
    const id=gl.getAttribLocation(program,key);
    gl.enableVertexAttribArray(id);
    gl.vertexAttribPointer(id,count,gl.FLOAT,false,32,offset);
  }
  const texture=gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D,texture);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,geometry.originX==null);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,source);
  gl.uniform1i(gl.getUniformLocation(program,"premultiplied"),geometry.originX==null?1:0);
  const frame=gl.getUniformLocation(program,"frame"),gap=gl.getUniformLocation(program,"gap");
  const eyeY=68+geometry.above*geometry.size;
  return {
    dimensions:[surface.width,surface.height],
    paint(c,vertices,opening,thumb=false) {
      if (gl.isContextLost()) throw Error("浏览器绘图资源不足，请关闭多余页面后重试。");
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.DYNAMIC_DRAW);
      gl.uniform3f(frame,geometry.size,eyeY,geometry.originX??543);
      gl.uniform1f(gap,opening);
      gl.drawElements(gl.TRIANGLES,geometry.indices.length,gl.UNSIGNED_SHORT,0);
      const k=surface.width/1086;
      const size=geometry.size*k*2.34;
      c.clearRect(0,0,c.canvas.width,c.canvas.height);
      if (thumb) c.drawImage(surface,(surface.width-size)/2,eyeY*k-size*.44,size,size,0,0,c.canvas.width,c.canvas.height);
      else c.drawImage(surface,0,0,c.canvas.width,c.canvas.height);
    },
    dispose() {
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteBuffer(index);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}

export function createPortrait(source,points,F,preset=false) {
  const geometry=mesh(source,points,F);
  if(preset){
    geometry.size=geometry.scale;
    geometry.above=(geometry.center[1]-68)/geometry.scale;
    geometry.originX=geometry.center[0];
  }
  const gpu=renderer(source,geometry);
  let frame,context,pose={},opening=0,targetGap=0,last=0;
  const start=performance.now(),m=expressionTargets({});
  let respondAt=start-2000;
  let nextGlance=2+Math.random()*3, glanceAt=-10, direction=1;
  let nextNod=start+3500, nodAt=-Infinity, replyAt=-Infinity;
  function pause() {
    cancelAnimationFrame(frame);
    frame=undefined;
    context=null;
  }
  function tick(now,force=false) {
    if (!context) return;
    frame=requestAnimationFrame(tick);
    if (document.hidden || (!force && now-last<(pose.blinkAmount>0?12:31))) return;
    const dt=force ? 16 : Math.min(100,now-last);
    last=now;
    const t=(now-start)/1000;
    const level=pose.motionLevel || "full";
    const full=level==="full" && pose.natural!==false;
    const amp=full ? 1 : level==="reduce" && pose.natural!==false ? .22 : 0;
    const target=expressionTargets(pose);
    const welcome=full && !["concern","interrupted","thoughtful"].includes(pose.expression) && t<1.7?Math.sin(Math.PI*t/1.7):0;
    const beat=clamp((now-respondAt)/1000,0,1.2);
    const response=full && beat>=0 && beat<1.2?Math.sin(Math.PI*beat/1.2):0;
    const listening=pose.state==="listening";
    const thinking=["preparing","thinking","streaming","tts_preparing"].includes(pose.state);
    if (full && t>=nextGlance) {
      glanceAt=t; nextGlance=t+2.4+Math.random()*3.1;
      direction=Math.random()<.5?-1:1;
    }
    if(full && !target.gazeX){
      const ease=clamp((t-glanceAt)/.68);
      target.gazeX=thinking?.30:direction*(listening?.09:.18)*Math.sin(ease*Math.PI);
      target.gazeY=thinking?.24:0;
    }
    if (listening && now>nextNod) {
      nodAt=now;nextNod=now+4200+Math.random()*3700;
    }
    const ack=full && listening?Math.sin(Math.PI*clamp((now-nodAt)/690))**2:0;
    const reply=full && ["ready","waiting","listening"].includes(pose.state)
      ? Math.sin(Math.PI*clamp((now-replyAt)/1150))**2:0;
    target.lift+=reply*.35;
    target.smile+=reply*(pose.expression==="concern"?0:.22);
    const accent=pose.state==="speaking"?Math.max(0,opening-.24):0;
    target.lift+=ack*.21+accent*.28;
    target.smile+=ack*.16;
    target.smile+=welcome*.49;
    target.lift+=.26*welcome+.17*response;
    if (level==="off") {
      target.blink=target.gazeX=target.gazeY=0;
      target.smile=target.lift=target.knit=target.asymmetric=target.tilt=0;
      Object.assign(m,target);
    }

    for (const key of Object.keys(m)) {
      if(key==="blink" && pose.blinkAmount!=null){m.blink=target.blink;continue;}
      const tau=key==="blink"?(target.blink?19:39):key==="round"?54:155;
      m[key]+=(target[key]-m[key])*(1-Math.exp(-dt/tau));
    }
    const voice=mouthTargets(pose,targetGap);
    opening+=(voice.gap-opening)*(1-Math.exp(-dt/33));
    const nod=-.048*reply-.058*ack+welcome*Math.sin(t*4.6)*.064+response*Math.sin(beat*5.2)*.055;
    const vertices=geometry.animate(m,opening,
      amp*(.039*Math.sin(.92*t)+.018*Math.sin(1.7*t)+.078*m.gazeX),
      amp*(nod+.015*Math.sin(t*1.44)+.019*opening+.05*m.gazeY),
      amp*(m.tilt+.013*Math.sin(.87*t)),voice,amp*.009*Math.sin(1.36*t));
    try {
      gpu.paint(context,vertices,opening);
    } catch (error) {
      pause();
      console.warn("动态形象渲染暂停",error);
      return;
    }
    if (!full && Math.abs(voice.gap-opening)<.001 && Object.keys(m).every(k=>Math.abs(m[k]-target[k])<.001)) {
      cancelAnimationFrame(frame); frame=undefined;
    }
  }
  return {
    dimensions:gpu.dimensions,
    thumbnail(c) { gpu.paint(c,geometry.animate(m,0,0,0,0),0,true); },
    draw(c,next,amount) {
      if(next.state==="listening" && pose.state!=="listening") nextNod=performance.now()+2800+Math.random()*1900;
      if (next.state!==pose.state && ["listening","thinking","preparing","speaking"].includes(next.state))
        respondAt=performance.now();
      if(next.caption && next.caption!==pose.caption && next.turn!=null && performance.now()-replyAt>1400)
        replyAt=performance.now();
      context=c; pose=next; targetGap=amount;
      if (pose.state==="interrupted" || !amount) opening=0;
      if (["interrupted","closing","interrupting","cancelling"].includes(next.state)) {
        opening=targetGap=0;
        m.round=0;
        cancelAnimationFrame(frame);
        frame=undefined;
      }
      if (frame===undefined) tick(performance.now(),true);
    },
    framing(value) {
      return framingFor(geometry,value);
    },
    pause,
    dispose() { pause(); gpu.dispose(); },
  };
}
