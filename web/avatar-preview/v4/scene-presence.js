// Scene coordinates were measured on the shipped plates at the reference
// 1600 x 900 cover, including the 5% overscan. Pan is in scene pixels.
(function (root) {
  'use strict';
  const clamp = x => Math.min(1, Math.max(0,x));
  const amber = '255,180,85';
  const day = '255,233,171';
  function bloom(c,x,y,w,h,rgb,power,rotation=0) {
    if (power < .002) return;
    c.save(); c.translate(x,y); c.rotate(rotation); c.scale(w,h);
    const g=c.createRadialGradient(0,0,0,0,0,1);
    for(const [k,a] of [[0,1],[.19,.72],[.44,.32],[.76,.055],[1,0]])
      g.addColorStop(k,'rgba('+rgb+','+power*a+')');
    c.fillStyle=g; c.fillRect(-1,-1,2,2); c.restore();
  }
  // Translucent fabric, light cast on wall and low porcelain base. Keep
  // the shade hems and frame dark so the lamp still reads as a volume.
  function shade(c,l) {
    bloom(c,490,325,222,158,amber,.18*l);
    bloom(c,489,398,112,64,'255,176,71',.39*l);
    bloom(c,501,441,115,11,'255,213,124',.31*l);
    c.save();
    c.beginPath(); c.moveTo(440,322); c.quadraticCurveTo(489,319,537,321);
    c.lineTo(539,368); c.quadraticCurveTo(495,372,441,369); c.closePath(); c.clip();
    c.globalCompositeOperation='source-over';
    const fabric=c.createLinearGradient(440,0,540,0);
    for(const [stop,col] of [[0,'#edb473'],[.16,'#ffcf84'],[.47,'#ffecb6'],[.83,'#ffd38a'],[1,'#eaa958']])
      fabric.addColorStop(stop,col);
    c.globalAlpha=l*.77; c.fillStyle=fabric; c.fillRect(439,318,101,55);
    c.globalCompositeOperation='screen';
    bloom(c,486,351,55,38,'255,244,202',.94);
    for(let x=441;x<540;x+=1.7) {
      c.fillStyle='rgba(255,248,217,'+(.07+.05*Math.cos(x*5))+')';
      c.fillRect(x,319,.6,54);
    }
    c.restore();
    bloom(c,486,388,17,23,'255,232,177',.5*l);
    bloom(c,478,403,6,23,'255,212,144',.35*l);
  }
  function windows(c,kind,l) {
    const church=kind==='lake';
    const panes=church?[[1325,674,2.4,8],[1334.5,674,2.4,9],[1361,681,3,6]]:
      [[1470,548,6,4],[1483,548,7,4],[1499,547,5,4],[1510,547,6,5],[1525,546,5,4],[1540,546,5,4],[1551,519,4,5],[1558,519,4,5]];
    for(let i=0;i<panes.length;i++){
      const [x,y,w,h]=panes[i], p=clamp(l*1.24-i*.035);
      if(!p) continue;
      c.fillStyle='rgba(255,209,122,'+p*.94+')';
      c.beginPath(); c.roundRect(x-w/2,y-h/2,w,h,church?[1.2,1.2,0,0]:.5); c.fill();
      bloom(c,x,y,w*3.7,h*1.4,amber,p*.61);
    }
    if(church) {
      bloom(c,1331,675,62,39,amber,.32*l);
      bloom(c,1363,690,19,6,amber,.4*l);
    } else bloom(c,1507,547,77,14,amber,.22*l);
  }
  // Anisotropic shafts follow the source in each photograph. The gradient
  // runs across each shaft instead of drawing hard-edged radial rays.
  const shafts={
    forest:[437,255,.57,650,'255,217,133'], fog:[1161,302,.92,890,'213,247,234'],
    dawn:[396,318,-.98,900,'255,180,78'], hills:[1246,318,.58,710,'255,220,143'],
    sunset:[489,726,-1.52,1330,'255,138,67']
  };
  function daylight(c,kind,t,l,low) {
    const [x,y,a,len,col]=shafts[kind];
    const morning=kind==='dawn'||kind==='sunset',sweep=Math.sin(t*.29);
    bloom(c,x,y,morning?670:420,morning?170:280,col,.053+.2*l);
    c.save(); c.translate(x,y); c.rotate(a);
    for(let i=0,n=low?4:7;i<n;i++){
      const x0=49*(i-2.2)+sweep*(4+i*.9);
      const spread=12+((i*17)%36);
      const m=.7+.3*Math.sin(t*.37+i*2.86);
      c.save(); c.translate(x0,0); c.rotate((2.3-i)*.065+.004*sweep);
      const g=c.createLinearGradient(-spread,0,spread,0);
      g.addColorStop(0,'rgba('+col+',0)');g.addColorStop(.44,'rgba('+col+','+m*(.022+l*.098)+')');g.addColorStop(1,'rgba('+col+',0)');
      c.fillStyle=g; c.beginPath(); c.moveTo(-1,-82); c.lineTo(spread,len);
      c.lineTo(-spread,len); c.closePath(); c.fill(); c.restore();
    }
    c.restore();
    if(kind==='forest'||kind==='hills') {
      for(let i=0;i<12;i++) {
        const sx=kind==='forest'?140:1020;
        bloom(c,sx+(i*173)%478+4*Math.sin(t*.58+i),514+(i*149)%208,
          34+i*3,4+i%5,day,(.019+.085*l)*(.68+.31*Math.sin(t*.51+i)),.13*Math.sin(i));
      }
    }
  }
  function mountain(c,q) {
    if(q<=0 || q>=1) return;
    // Far to near. Occlusion by the foreground begins at the caption area.
    const f=q/(1.6-.6*q),x=1615-f*466,y=721+36*f+23*f*f;
    const r=.83+.86*f;
    c.save(); c.translate(x,y); c.rotate(-.09-.068*f);
    c.globalAlpha=clamp(Math.min(q*12,(1-q)*6));
    c.globalCompositeOperation='source-over'; c.scale(r,r);
    c.fillStyle='#111c20'; c.beginPath(); c.roundRect(-5,-3.4,10,3.5,1);c.fill(); c.fillRect(-3,-5.3,5,2);
    c.fillStyle='#9e9a86'; c.fillRect(-3,-5,.8,1.3); c.fillRect(-4,-3,8,.58);
    c.globalCompositeOperation='screen';
    bloom(c,-11,-1,17,3,day,.46); bloom(c,-5,-2,4,3,day,.89);
    c.fillStyle='#fff2d1'; c.fillRect(-5.2,-2,1.6,.9); c.fillStyle='#f16b49'; c.fillRect(4,-2,.95,.75);
    c.restore();
  }
  // A rain lens inverts the background around its optical axis. The centre
  // crop and overscan match #bg; the caller already applied its pan. Crop a
  // small source rect instead of reading back the full-resolution plate.
  function refract(c,plate,x,y,r) {
    const w=plate?.naturalWidth, h=plate?.naturalHeight;
    if(!w || !h || !plate.complete || !c.drawImage) return;
    const scale=1.05*Math.max(1600/w,900/h);
    const size=r*6.8/scale;
    const sx=(x-800)/scale+w*.5-size, sy=(y-450)/scale+h*.5-size;
    if(sx<0 || sy<0 || sx+2*size>w || sy+2*size>h) return;
    c.save(); c.clip(); c.scale(-1,-1);
    c.drawImage(plate,sx,sy,size*2,size*2,-1.25,-1.44,2.5,2.88);
    c.restore();
  }
  function bead(c,x,y,r,length,opacity,plate) {
    c.save(); c.translate(x,y); c.globalAlpha=opacity; c.globalCompositeOperation='source-over';
    c.scale(r,r); const g=c.createLinearGradient(0,-1,0,1.15);
    g.addColorStop(0,'#061629b5'); g.addColorStop(.34,'#061e3890'); g.addColorStop(.67,'#86c2e325'); g.addColorStop(1,'#e2f2ffcb');
    c.beginPath(); c.moveTo(0,-length);
    c.bezierCurveTo(-.42,-.95,-1.05,-.3,-.92,.35);
    c.bezierCurveTo(-.78,1.42,.84,1.55,.92,.31);
    c.bezierCurveTo(1.05,-.4,.28,-.85,0,-length);
    if (plate && r>3) refract(c,plate,x,y,r);
    c.fillStyle=g; c.fill();
    c.lineWidth=.08; c.strokeStyle='#b9dbeb92'; c.stroke();
    c.fillStyle='#f3fcffe3'; c.beginPath(); c.ellipse(-.38,-.3,.13,.23,.63,0,Math.PI*2); c.fill();
    c.restore();
  }
  function create() {
    let level=0, taps=[];
    function reset() {level=0;taps=[];}
    function drop(x,y,t) { if(taps.length>=6)taps.shift(); taps.push({x,y,t}); }
    function paint(c,kind,{dt,t,lit,reduced,low,nx,ny,drive,dew,breath,plate}){
      const reach=lit?1:0;
      level=reduced?reach:level+(reach-level)*(-Math.expm1(-Math.min(.08,dt)/(lit?.105:.22)));
      if(Math.abs(level-reach)<.0005) level=reach;
      c.save(); c.globalCompositeOperation='screen'; c.translate(-nx*8.4,-ny*5.25);
      if(level>0) {
        if(kind==='room') shade(c,level);
        if(kind==='lake'||kind==='dian') windows(c,kind,level);
      }
      if(shafts[kind]) daylight(c,kind,t,level,low);
      if(kind==='hills'&&!reduced) mountain(c,drive);
      if(kind==='fog') {
        const age=clamp(dew);
        const fall=clamp((age-.11)*2.6);
        if(!age||age>.75) bead(c,344,396,3,1.3,.44+.19*Math.sin(t*2));
        else if(fall<1) bead(c,344+Math.sin(7*age)*3,396+Math.pow(fall,2)*385,4,1.4+fall*3,1-fall*fall);
      }
      if(kind==='snow'&&breath>0&&breath<1) {
        for(let i=0;i<16;i++) {
          const ph=i*2.4;
          bloom(c,1250+Math.cos(ph)*i*6,414+Math.sin(ph)*i*8-55*breath,62+55*breath,71+44*breath,'212,231,252',.079*Math.sin(Math.PI*breath));
        }
      }
      if(kind==='rainy'&&!reduced){
        for(let i=taps.length-1;i>=0;i--){
          const tap=taps[i],age=t-tap.t;
          if(age>3.8){taps.splice(i,1);continue;}
          // The large bead releases first. A slip front leaves a fine
          // meandering trail, collecting two pinned drops along the way.
          const ph=tap.x*.13+tap.y*.071;
          const u=clamp((age-.135)/2.4);
          const distance=740*(u*u*(2.3-1.3*u));
          const path=s=>tap.x+3.1*(Math.sin(ph+s*.041)-Math.sin(ph))+s*.012;
          const headX=path(distance), headY=tap.y+distance;
          const life=clamp(age*8)*clamp(6*(1-u));
          if(!low && distance>1 && life>0) {
            const span=Math.min(distance,48+u*63);
            c.save(); c.globalCompositeOperation='source-over';
            const film=c.createLinearGradient(headX,headY-span,headX,headY);
            film.addColorStop(0,'#b5d0e000'); film.addColorStop(.7,'#91c3e435');
            film.addColorStop(1,'#dcf3ff81');
            c.globalAlpha=life; c.strokeStyle=film; c.lineWidth=1.2+1.2*u;
            c.beginPath(); c.moveTo(headX,headY);
            for(let k=1;k<=10;k++){
              const d=distance-span*k/10;
              c.lineTo(path(d),tap.y+d);
            }
            c.stroke(); c.restore();
          }
          const a=clamp((distance-52)/12), b=clamp((distance-119)/12);
          for(let j=low?3:6;j>0;j--) {
            const k=j*3.72+ph, d=14+4*j;
            const v=clamp((age-.08*j)/3.2);
            const join=j===1?a:j===2?b:0;
            const spot=j===1?58:125;
            const x=j<=2 ? path(spot) : tap.x+d*Math.cos(k)+2*Math.sin(6*v+k);
            const y=j<=2 ? tap.y+spot : tap.y+d*.72*Math.sin(k)+(42+31*j)*v*v;
            const fade=clamp(age*9)*clamp(4*(1-v))*(1-join);
            if(fade>0) bead(c,x,y,j<=2?3.7:1.1+(j%4)*.72,1.23+v,fade);
          }
          if(life>0) bead(c,headX,headY,5.7+.68*(a+b),1.19+1.15*u,life,low?null:plate);
        }
      } else taps=[];
      c.restore();
      return level;
    }
    return {reset,paint,drop};
  }
  root.PsychePresence={create};
})(globalThis);
