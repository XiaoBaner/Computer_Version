// The face, mouth and eyes are composited once in the source canvas.
// A joint-weighted mesh keeps the collar continuous when the head turns.
export function bindPosture(source, stage, redraw = () => {}) {
  const surface=document.createElement("canvas");
  surface.setAttribute("aria-hidden","true");
  surface.className="avatar-posture";
  const gl=surface.getContext("webgl",{alpha:true,premultipliedAlpha:true,antialias:false});
  if(!gl)return null;
  const program=gl.createProgram();
  function shader(type,code){
    const part=gl.createShader(type);
    gl.shaderSource(part,code);
    gl.compileShader(part);
    gl.attachShader(program,part);
    gl.deleteShader(part);
  }
  shader(gl.VERTEX_SHADER,`
    attribute vec2 uv;
    varying vec2 tex;
    uniform vec4 neck;
    uniform vec2 torso;
    uniform vec4 expression; // yaw, jaw, brow lift, greeting
    float area(vec2 d) {return 1.-smoothstep(.0,1.,dot(d,d));}
    void main(){
      tex=uv;
      vec2 p=(uv-vec2(.5,.48))*vec2(.75,1.);
      float head=1.-smoothstep(.401,.54,uv.y);
      float shoulder=1.-smoothstep(.50,.995,uv.y);
      // Normalized regions follow the 1086 x 1448 portrait anchors.
      float x=uv.x-.5, y=uv.y;
      float depth=area(vec2(x/.21,(y-.262)/.236));
      float nose=area(vec2(x/.07,(y-.305)/.105));
      float jaw=area(vec2(x/.151,(y-.411)/.099))*smoothstep(.366,.405,y);
      float brow=area(vec2((abs(x)-.067)/.086,(y-.215)/.036));
      float cheek=area(vec2((abs(x)-.102)/.068,(y-.310)/.065));
      float corner=area(vec2((abs(x)-.050)/.048,(y-.355)/.033));
      p.x+=expression.x*(.72*depth+.28*nose);
      p.y+=expression.y*(.008*jaw+.0014*cheek);
      p.y-=.0036*brow*expression.z*(1.+x);
      p.y-=expression.w*(.0038*corner+.0024*cheek);
      p.x+=expression.w*.002*corner*sign(x);
      float a=neck.x*head;
      p=mat2(cos(a),sin(a),-sin(a),cos(a))*p;
      // The chin travels farther than the crown during a nod.
      float pitch=.42+.45*smoothstep(.11,.42,uv.y)+.34*depth+.12*nose;
      p+=head*vec2(neck.y,neck.z*pitch);
      p*=1.+neck.w*head;
      p+=shoulder*vec2(torso.x,torso.y);
      gl_Position=vec4(2.*p.x/.75,.04-2.*p.y,0.,1.);
    }`);
  shader(gl.FRAGMENT_SHADER,`
    precision mediump float;
    uniform sampler2D sprite;
    varying vec2 tex;
    void main(){gl_FragColor=texture2D(sprite,tex);}`);
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))return null;
  gl.useProgram(program);
  const points=[];
  // Connect strips with degenerate triangles. Reserve most resolution for the face.
  const grid=(lo,hi,n)=>Array.from({length:n},(_,i)=>lo+(hi-lo)*i/n);
  const xs=[0,...grid(.25,.75,56),.75,1];
  const ys=[0,...grid(.04,.52,86),...grid(.52,1,12),1];
  for(let row=0;row<ys.length-1;row++){
    if(row)points.push(1,ys[row],0,ys[row]);
    for(const x of xs)points.push(x,ys[row],x,ys[row+1]);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(points),gl.STATIC_DRAW);
  const uv=gl.getAttribLocation(program,"uv");
  gl.enableVertexAttribArray(uv);
  gl.vertexAttribPointer(uv,2,gl.FLOAT,false,0,0);
  gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);
  for(const axis of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,axis,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  const neck=gl.getUniformLocation(program,"neck"),torso=gl.getUniformLocation(program,"torso");
  const expression=gl.getUniformLocation(program,"expression");
  source.after(surface);
  const pref=document.querySelector("#listen-move");
  const full=()=>document.body.dataset.motion==="full" ||
    (document.body.dataset.motion==="system" && document.body.dataset.systemMotion==="full");
  let dirty=true, frame=0, state="", last=0, lost=false;
  let entered=0,ack=-5000,phrase=-5000,quietSince=0,breathStart=0,breathDuration=4600;
  let rest=0,nextRest=0,tilt=0,energy=0,accent=0,spokenAt=-5000;
  let greeting=-5000, pauseDue=Infinity, speechStart=0, pauseLength=0;
  let farewellAt=-Infinity, eyes=null;
  // Only the original portrait uses this layer's fixed eye and jaw anchors.
  const enabled=()=>!lost && !document.hidden && full() && pref.checked &&
    (!source.dataset?.look || source.dataset.look==="psyche");
  function updateEyes(next){
    if(eyes?.eyelid===next?.eyelid && eyes?.gazeY===next?.gazeY)return;
    eyes=next;
    redraw();
  }
  function farewell(){
    if(!enabled())return false;
    greeting=-5000;
    farewellAt=performance.now();
    joints.clear();
    wake();
    return true;
  }
  function greet(){
    const t=performance.now();
    if(!enabled()||t-greeting<2300||!["ready","listening"].includes(stage.dataset.state))return;
    greeting=t;
    updateEyes({eyelid:"open",gazeX:0,gazeY:0});
    wake();
  }
  // The portrait is interactive without covering the controls on either side.
  source.addEventListener("click",event=>{
    const box=source.getBoundingClientRect();
    if(!event.detail || event.clientY < box.top+box.height*.405)greet();
  });
  source.addEventListener("keydown",e=>{
    if(e.key==="Enter"||e.key===" "){e.preventDefault();if(!e.repeat)greet()}
  });
  function heard(final){
    const t=performance.now();
    if(t-spokenAt>1700)speechStart=t;
    spokenAt=t;
    pauseLength=t-speechStart;
    pauseDue=t+(final?90:590);
    if(final)speechStart=t;
  }
  const joints=new Map();
  // Critically damped joints keep their velocity when a turn is interrupted.
  function move(name,target,rate,dt){
    const j=joints.get(name) || {p:0,v:0};
    const x=j.p-target,b=j.v+rate*x,f=Math.exp(-rate*dt);
    j.p=target+(x+b*dt)*f;
    j.v=(j.v-rate*b*dt)*f;
    joints.set(name,j);
    return j.p;
  }
  function nod(){
    const t=performance.now();
    if(t-ack>3200)ack=t;
  }
  function stop(){
    greeting=-5000;farewellAt=-Infinity;
    updateEyes(null);
    cancelAnimationFrame(frame);frame=0;
    source.classList.remove("joint-source");
    surface.hidden=true;
  }
  function tick(t){
    frame=0;
    const ending=stage.dataset.state==="closing";
    if(!enabled() || (ending && t-farewellAt>=4120))return stop();
    frame=requestAnimationFrame(tick);
    if(!dirty && t-last<32)return;
    const dt=Math.min(.08,Math.max(0,t-last)/1000);
    last=t;
    const current=stage.dataset.state;
    if(current!==state){
      state=current; entered=t;
      tilt=(Math.random()<.5?-1:1)*(.011+.011*Math.random());
      if(state==="speaking"){quietSince=t-500;phrase=-5000;energy=0}
      if(state==="interrupted"){ack=-5000;phrase=-5000;energy=0}
      if(!["listening","ready","speaking"].includes(state))greeting=-5000;
    }
    const listening=state==="listening",talk=state==="speaking";
    const thinking=state==="waiting"||state==="preparing";
    const age=t-entered;
    if(t>=pauseDue){
      if(listening && pauseLength>850 && t-spokenAt<1300 && t-greeting>2100)nod();
      pauseDue=Infinity;
    }
    // Inhale briefly, exhale slowly, then settle before another breath.
    if(t-breathStart>breathDuration){
      breathStart=t;breathDuration=3900+Math.random()*1600;
    }
    const phase=(t-breathStart)/breathDuration;
    const breath=.5-.5*Math.cos(Math.PI*(phase<.36?phase/.36:Math.max(0,(.9-phase)/.54)));
    if(t>nextRest){
      rest=(Math.random()-.5)*.012;
      nextRest=t+6200+Math.random()*7400;
    }
    const mouth=Number(stage.dataset.mouthOpening)||0;
    if(talk&&mouth>.065){
      if(t-quietSince>240 && t-phrase>1600){
        phrase=t; accent=.003+.003*Math.random();
      }
      quietSince=t;
    }
    energy+=(mouth-energy)*(1-Math.exp(-dt*6));
    const pulse=(x,w)=>Math.exp(-Math.pow(x/w,2));
    const [gx,gy]=(stage.dataset.gaze||"0,0").split(",").map(Number);
    const gaze=state==="interrupted"?0:gx;
    // These curves affect the transparent portrait only. Keep speech and lip sync live.
    const ageSec=Math.max(0,t-(ending?farewellAt:greeting))/1000;
    const ease=x=>{x=Math.min(1,Math.max(0,x));return x*x*x*(10+x*(-15+6*x))};
    const hold=(a,b,c,d)=>ease((ageSec-a)/(b-a))*(1-ease((ageSec-c)/(d-c)));
    const welcome=!ending && ageSec<3.37;
    const hello=welcome?hold(.16,.95,1.6,3.37):0;
    const lift=welcome?.45*hold(.2,.52,.54,1.04):0;
    const blink=ending?hold(.82,.91,.94,1.05):hold(1.68,1.77,1.8,1.94);
    updateEyes(ending || (welcome && ageSec<2.1) ? {
      gazeX:0, gazeY:ending?hold(.91,1.16,1.55,1.88):0,
      eyelid:blink>.7?"closed":blink>.18?"half":"open"
    }:null);
    const beat=talk?pulse(t-phrase-220,230):0;
    const onset=listening?pulse(age-380,230):0;
    const attend=listening ? Math.min(1,age/550):0;
    const pitch=(talk?accent*beat:.013*pulse(t-ack-230,145))
      +(thinking?.004:0)+.0013*(gy||0);
    const roll=move("roll",rest+tilt*(thinking?1:attend*.72)+.00065*gaze,6,dt);
    const dip=move("dip",pitch,21,dt);
    const lean=move("lean",attend*.019+(talk?.005+energy*.004:0),6,dt);
    const side=move("side",.00094*gaze+rest*.4,8,dt);
    const yaw=move("yaw",.00145*gaze,12,dt);
    const jaw=move("jaw",talk?Math.min(1,mouth):0,36,dt);
    const brows=move("brows",.7*onset+.52*beat+(state==="interrupted"?.65*pulse(age-130,130):0),18,dt);
    const weight=move("weight",rest*.78+side*.24,3.2,dt);
    if(dirty){
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,source);
      dirty=false;
    }
    const blend=ending?1:welcome?1-ease((ageSec-2.1)/1.27):0;
    const nodY=welcome?.010*hold(.42,.85,.86,1.53)-.002*lift:0;
    const approach=welcome?.009*hold(.19,1.03,1.34,3.3):0;
    const smile=ending?.84*hold(.18,1.02,2.48,4.12):hello;
    gl.uniform4f(neck,roll*(1-blend)-.012*hello,side*(1-blend),
      dip*(1-blend)+nodY,lean*(1-blend)+approach);
    gl.uniform4f(expression,yaw*(1-blend),jaw,brows*(1-blend)+.54*lift,.96*smile);
    gl.uniform2f(torso,weight*(1-blend),(-.0036*breath-.10*lean)*(1-blend)
      -.0028*hold(.05,1.28,1.35,3.91)*blend);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,points.length/2);
    surface.hidden=false;
    source.classList.add("joint-source");
  }
  function wake(){
    if(!frame&&!lost&&!document.hidden)frame=requestAnimationFrame(tick);
  }
  function resize(){
    surface.width=Math.min(source.width,Math.max(360,Math.round(source.clientWidth*2)));
    surface.height=Math.round(surface.width*4/3);
    gl.viewport(0,0,surface.width,surface.height);
    dirty=true;wake();
  }
  surface.addEventListener("webglcontextlost",()=>{lost=true;stop()});
  new ResizeObserver(resize).observe(source);
  document.addEventListener("visibilitychange",()=>document.hidden?stop():wake());
  pref.addEventListener("change",wake);
  new MutationObserver(wake).observe(document.body,{attributes:true,attributeFilter:["data-motion","data-system-motion"]});
  new MutationObserver(wake).observe(source,{attributes:true,attributeFilter:["data-look"]});
  resize();
  return {refresh(){dirty=true;wake()},nod,heard,greet,farewell,eyes:()=>eyes,stop};
}
