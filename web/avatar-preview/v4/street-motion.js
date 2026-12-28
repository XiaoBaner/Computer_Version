// Geometry is measured on the project's three photos after 1600x900 cover,
// object-position and desktop 1.05 overscan. The outer cover is shared by
// #bg and #fx; only the inner CSS parallax needs applying to the paint.
(function (host) {
  'use strict';
  const unit = v => Math.min(1, Math.max(0, v));
  function ease(x) { x = unit(x); return x*x*(3-2*x); }
  function polygon(c, points) {
    c.beginPath();
    c.moveTo(points[0], points[1]);
    for (let i=2; i<points.length; i+=2) c.lineTo(points[i], points[i+1]);
    c.closePath();
  }
  // A fixed palette of small radial sprites avoids rebuilding every
  // headlight and wet-road highlight at the canvas' full device scale.
  const lights=new Map();
  function light(color) {
    if (!lights.has(color)) {
      const surface=typeof host.OffscreenCanvas==='function' ? new host.OffscreenCanvas(96,96) : null;
      const g=surface?.getContext('2d');
      if (g) {
        const spot=g.createRadialGradient(48,48,0,48,48,48);
        spot.addColorStop(0,'rgb('+color+')');
        spot.addColorStop(.44,'rgba('+color+',.38)');
        spot.addColorStop(1,'rgba('+color+',0)');
        g.fillStyle=spot;
        g.fillRect(0,0,96,96);
      }
      lights.set(color,g ? surface : null);
    }
    return lights.get(color);
  }
  function pool(c, x, y, rx, ry, color, alpha) {
    if (alpha < .002) return;
    const sprite=light(color);
    if (sprite) {
      const original=c.globalAlpha;
      c.globalAlpha=alpha;
      c.drawImage(sprite,x-rx,y-ry,2*rx,2*ry);
      c.globalAlpha=original;
      return;
    }
    c.save();
    c.translate(x, y);
    c.scale(rx, ry);
    const g = c.createRadialGradient(0,0,0,0,0,1);
    g.addColorStop(0, 'rgba('+color+','+alpha+')');
    g.addColorStop(.44, 'rgba('+color+','+alpha*.38+')');
    g.addColorStop(1, 'rgba('+color+',0)');
    c.fillStyle = g;
    c.fillRect(-1,-1,2,2);
    c.restore();
  }

  // Wet asphalt breaks an elongated reflected light into horizontal bands.
  // Keep the roughness in road space: its phase never follows the vehicle.
  function reflection(c, x, y, width, height, color, level, t, low, soft=false) {
    pool(c, x, y+.39*height, width*1.35, height*.62, color, level*.62);
    if (low || level<.04) return;
    const phase=x*.041, bands=soft ? 6 : 13;
    for (let i=0; i<bands; i++) {
      const v=(i+.5+.46*Math.sin(3.65*i+phase))/bands, row=y+v*height;
      const shine=.5+.5*Math.cos(.33*row+phase+Math.cos(.11*row+t*1.9));
      const r=width*(.18+.97*shine);
      const blur=soft ? .06+.036*shine : .006+.019*shine;
      pool(c,x+.41*width*Math.sin(.24*row+phase),row,r,height*blur,color,level*(1-v)*(.15+.5*shine));
    }
  }

  // The source WebP contains fragments of a second car, bright pavement
  // between the tyres and a strip of building behind the roof sign.
  const body = [
    28,260, 40,230, 49,202, 73,177, 36,168, 37,152, 45,145, 75,144, 78,162,
    101,128, 146,77, 166,64, 204,62, 205,31, 365,28, 375,61, 433,66,
    450,75, 497,151, 504,146, 526,145, 541,150, 542,168, 503,181,
    525,194, 534,246, 533,385, 520,408, 503,409, 499,436, 435,437,
    423,409, 96,404, 83,437, 40,436, 34,411, 29,359, 25,301,
  ];
  const ink = '5,8,18';
  const white = '255,232,191';
  const red = '255,68,23';
  // The cut-out was shot in daylight. Replace its sky reflection with a
  // moving sample of the upper floors in this street. The windshield is
  // already mirrored in taxiBody. The source is 50% / 68% object-position.
  function windshield(c,plate,k,low) {
    if (!plate?.complete || !plate.naturalWidth || !plate.naturalHeight) return;
    c.save();
    polygon(c,[95,172, 131,105, 156,76, 188,70, 423,71, 442,102, 470,173]);
    c.clip();
    const tint=c.createLinearGradient(0,70,0,172);
    tint.addColorStop(0,'#0e1329c6');
    tint.addColorStop(.64,'#12253596');
    tint.addColorStop(1,'#0a111dd6');
    c.fillStyle=tint; c.fillRect(86,66,394,112);
    if(!low) {
      const w=plate.naturalWidth,h=plate.naturalHeight;
      const scale=Math.max(1600/w,900/h);
      const sx=(842+284*Math.min(1.45,k))/scale+(w-1600/scale)*.5;
      const sy=(100+73*k)/scale+(h-900/scale)*.68;
      c.globalCompositeOperation='screen'; c.globalAlpha=.38;
      c.drawImage(plate,sx,sy,332/scale,179/scale,85,66,396,112);
    }
    // Bright glazed strips track projected travel, not the wall clock.
    // They settle when the vehicle comes to rest.
    c.globalAlpha=1; c.globalCompositeOperation='screen';
    const x=90+(k-.38)*414;
    const strip=c.createLinearGradient(x-90,78,x+64,151);
    strip.addColorStop(0,'#accaff00'); strip.addColorStop(.37,'#accaff19');
    strip.addColorStop(.4,'#b7d0ff05'); strip.addColorStop(.46,'#c1d9ff08');
    strip.addColorStop(.48,'#b6d7ff2c'); strip.addColorStop(.61,'#afd5ff0c');
    strip.addColorStop(1,'#99c2ff00');
    c.fillStyle=strip; c.fillRect(86,66,394,112);
    c.restore();
  }
  function taxiBody(c, image, plate, k, low) {
    c.save();
    // Mirror the three-quarter view for the approaching right lane. Undo
    // that reflection on the roof sign, licence plate and bonnet number.
    c.translate(288,-438);
    c.scale(-1,1);
    polygon(c,body);
    c.clip();
    c.drawImage(image,0,0,576,456);
    for (const [x,y,w,h] of [[206,30,162,32],[205,327,85,43],[389,219,65,23]]) {
      c.save();
      c.translate(2*x+w,0);
      c.scale(-1,1);
      c.drawImage(image,x,y,w,h,x,y,w,h);
      c.restore();
    }
    // This layer is above the CSS twilight grade; match the parked cars.
    const shade=c.createLinearGradient(0,18,0,438);
    shade.addColorStop(0,'rgba(19,23,47,.36)');
    shade.addColorStop(.34,'rgba(19,21,40,.56)');
    shade.addColorStop(.5,'rgba(21,24,49,.36)');
    shade.addColorStop(1,'rgba(6,9,19,.56)');
    c.fillStyle=shade;
    c.fillRect(0,0,576,456);
    windshield(c,plate,k,low);
    if (plate?.complete) {
      // The lit roof sign is translucent; keep type, plate and top edge intact.
      c.globalCompositeOperation='screen';
      const sign=c.createLinearGradient(0,29,0,61);
      sign.addColorStop(0,'#ffce7405'); sign.addColorStop(.45,'#ffdf9542');
      sign.addColorStop(1,'#f3a36610');
      c.fillStyle=sign; c.fillRect(205,31,160,28);
    }
    c.restore();
  }

  // Inverse camera depth drives both wheel position and image scale. Far
  // wheels project to (824,582), the foreground stop to (1334,763).
  const arrive = 5.2, depart = 9.1, exit = 12.25, cycle = 15;
  function project(age) {
    const approach = unit(1-age/arrive);
    const leave = unit((age-depart)/(exit-depart));
    const k = 1/(1 + 1.32*approach**1.55 - .74*leave*leave);
    return { x:824+510*k, y:582+181*k, scale:235*k/576 };
  }
  function signal(time) {
    if (time < 0 || time >= 1.52) return 0;
    const p = time % .76;
    return ease(p/.075)*ease((.425-p)/.11);
  }
  function cab(c, age, ack, t, image, low, plate) {
    if (!image || age >= exit) return;
    const {x,y,scale:s}=project(age);
    if (x-480*s>1600 || x+400*s<1110) return;
    c.save();
    // Limit the lane to the visible road behind the nearer silver car,
    // dark hatchback and mail van. No opacity fade through the vehicles.
    polygon(c,[1110,525, 1700,525, 1700,980, 1090,980, 1090,781, 1176,781,
      1182,754,1181,707,1174,691,1154,669,1179,661,1193,662,1198,655,
      1199,630,1196,613,1191,609,1187,595,1171,588,1155,588,1154,548,1110,548]);
    c.clip();
    c.translate(x,y);
    c.scale(s,s);
    const k=576*s/235;
    const flash = signal(ack);
    const turn = Math.max(flash, signal(age-3.76), signal(age-8.68));
    // Compress the underside into short glints, separated by dry gaps.
    // Keep their jitter in road space as the front tyres cross the wet patch.
    if (plate?.complete && !low) {
      c.save(); c.scale(-1,-1);
      for(let row=0;row<10;row++) {
        const h=8*row+36;
        const jitter=Math.sin(.21*(y+s*h));
        c.globalAlpha=(1-row/10)*(.13+.04*jitter);
        c.drawImage(image,53,388-row*17,464,13,-235+16*jitter,-h,463,6);
      }
      c.restore();
    }
    pool(c,0,-3,334,52,ink,.76);
    pool(c,-179,0,75,14,ink,.87);
    pool(c,226,0,72,14,ink,.9);
    c.globalCompositeOperation='screen';
    for (const lamp of [-116,188]) {
      pool(c,lamp+38,102,205,92,white,.14);
      reflection(c,lamp,22,63,312,white,.5,t,low);
    }
    if (turn) reflection(c,235,13,38,215,'255,137,33',turn*.55,t,low);
    c.globalCompositeOperation='source-over';
    taxiBody(c,image,plate,k,low);
    c.globalCompositeOperation='screen';
    for (const lamp of [-116,188]) {
      pool(c,lamp,-168,81,62,'255,169,106',.27);
      pool(c,lamp,-168,34,29,white,.76);
      if (!low) {
        const beam=(lamp<0?.39:.63)*ease((k-.45)*1.84);
        pool(c,lamp,-168,109,6,white,.16+.29*beam);
        pool(c,lamp,-168,14,12,'255,245,213',beam);
        pool(c,lamp,57,101,58,white,beam*.26);
      }
    }
    pool(c,238,-189,46,35,'255,137,13',turn*.92);
    pool(c,-180,-188,35,26,'255,137,13',flash*.88);
    c.restore();
  }

  function shop(c, lit, sign, t) {
    c.save();
    c.globalCompositeOperation='screen';
    if (lit>.002) {
      // Keep stone pillars, door frames, passers-by and the parked car dark.
      for (const x of [1423,1440,1454,1498,1512,1531,1572,1587]) {
        const top=552-(x-1423)*.073;
        const light=c.createLinearGradient(0,top,0,top+49);
        light.addColorStop(0,'rgba(255,169,79,'+lit*.49+')');
        light.addColorStop(1,'rgba(255,106,45,0)');
        c.fillStyle=light;
        c.fillRect(x,top,11,50);
      }
      for (const x of [1414,1460,1514,1575]) pool(c,x,549-(x-1414)*.071,28,44,'255,157,65',lit*.46);
      pool(c,1495,618,136,77,'255,147,64',lit*.14);
      pool(c,1539,670,125,17,'255,175,94',lit*.21);
    }
    if (sign>.002) {
      pool(c,1209,556,41,43,'255,155,23',.44*sign);
      pool(c,1209,579,24,19,'255,186,64',.29*sign);
    }
    // On the stopped traffic in the plate only the brake lamps change.
    const brake=ease((Math.sin(t*.73)-.2)*2);
    pool(c,1140,619,16,13,red,brake*.44);
    pool(c,1194,620,16,13,red,brake*.44);
    pool(c,1188,670,24,12,red,brake*.29);
    c.restore();
  }

  function rain(c,t,lit,low) {
    c.save();
    c.globalCompositeOperation='screen';
    // The umbrella's edge covers the left edge of the rear lights.
    polygon(c,[1100,482,1133,482,1151,463,1195,449,1195,350,1680,350,1680,920,1100,920]);
    c.clip();
    const braking=.07+.11*ease(3*Math.sin(.93*t)-1.6)+lit*.58;
    for (const x of [1174,1370]) {
      const y=x===1174 ? 486 : 489;
      pool(c,x,y,84,50,'255,49,14',braking*.65);
      for (const dx of [-17,16]) pool(c,x+dx,y,26,21,'255,128,38',braking);
      reflection(c,x,649,64,265,'255,78,21',braking,t,low,true);
    }
    // A passing pair stays out of focus and is occluded by the stopped
    // car. The source image is rain through a long lens, with no hard edges.
    const phase=(t+1.35)%7.4;
    if (phase<3.4) {
      const k=1/(1-.61*phase/3.4), x=1054+290*k, y=434+60*k;
      c.save();
      polygon(c,[1388,423,1410,470,1403,556,1391,629,1386,934,1690,934,1690,423]);
      c.clip();
      for (const side of [-1,1]) {
        const lamp=x+side*36*k;
        pool(c,lamp,y,61*k,42*k,'255,193,104',.35);
        pool(c,lamp,y,18*k,14*k,white,.77);
        reflection(c,lamp,y+69*k,47*k,192*k,'255,151,63',.36,t,low,true);
      }
      c.restore();
    }
    c.restore();
  }

  // The photographed droplets slant down to the right. Batch each depth
  // into one stroke and derive streak length and angle from the exposure.
  function shower(c,t,low) {
    c.save();
    c.lineCap='round';
    c.strokeStyle='#d3e5ff';
    for (let layer=0; layer<3; layer++) {
      const speed=520+layer*315, shutter=.012+.004*layer;
      const drift=.44*speed*t+17*Math.sin(1.23*t);
      const dx=(.44*speed+20.91*Math.cos(1.23*t))*shutter;
      c.globalAlpha=.086+.027*layer;
      c.lineWidth=.74+.36*layer;
      c.beginPath();
      for (let i=0; i<(low ? 29 : 69)-layer*7; i++) {
        const x=(191*layer+311*i+17*i*i+drift)%1700-50;
        const y=(233*layer+89*i+11*i*i+speed*t)%1000-50;
        c.moveTo(x-dx,y-speed*shutter);
        c.lineTo(x,y);
      }
      c.stroke();
    }
    c.restore();
  }

  function splashAt(c,event,age,low) {
    const {x,y,canopy}=event;
    c.save();
    c.strokeStyle=canopy ? '#ccedff' : '#ffe6ba';
    c.lineCap='round';
    if (!canopy) {
      // Constrain the wavefront to wet asphalt, not the pedestrians or car.
      polygon(c,x<440 ? [122,682,315,678,310,902,99,902]
        : [945,648,1610,648,1610,910,938,910]);
      c.clip();
      for (let i=0;i<3;i++) {
        const p=unit((age-i*.12)/1.03);
        if (!p || p===1) continue;
        const r=8+103*(1-(1-p)**1.62);
        // Broken grazing highlights on ripples, not white concentric rings.
        for (let j=0;j<6;j++) {
          const theta=j*1.047+.28*i+.19*Math.cos(j*3.33+i);
          const sparkle=.58+.4*Math.sin(5*j+i+12*p);
          c.globalAlpha=.55*(1-p)*(1-p)*sparkle;
          c.lineWidth=1.2+1.1*sparkle;
          c.beginPath();
          c.ellipse(x,y,r,r*.205,.023,theta,theta+.48+sparkle*.38);
          c.stroke();
        }
      }
    }
    // Several staggered launches from the blue umbrella's sloping edge,
    // or a short crown of water returning to the puddle under gravity.
    for (let i=0;i<(low ? 10 : 22);i++) {
      const a=age-.017*i;
      if (a<0 || a>.68) continue;
      const offset=62*Math.sin(i*5.17);
      const u=canopy ? 94+offset : x+offset*.31;
      const v=canopy ? 346+.00185*u*u : y;
      const vx=canopy ? 24+offset : offset*1.74;
      const vy=canopy ? -50+45*Math.sin(i*3.4) : -112-99*Math.abs(Math.sin(i*1.9));
      const dy=a*(vy+476*a);
      if (!canopy && dy>0) continue;
      c.globalAlpha=.78*(1-a/.68)*(.85+.15*Math.cos(i*6.7));
      c.lineWidth=1.3+.87*Math.abs(offset/62);
      c.beginPath();
      c.moveTo(u+vx*a,v+dy);
      c.lineTo(u+vx*(a-.01),v+dy-(vy+952*a)*.01);
      c.stroke();
    }
    c.restore();
  }

  // Four corners of the glazed faces only, in TL, TR, BR, BL order.
  // Project individual panes rather than laying a rectangular grid over
  // perspective columns, parapets and the sky.
  function offices(c,t,bank,cols,rows,manual,low) {
    const [ax,ay,bx,by,cx,cy,dx,dy]=bank;
    function corner(u,v) {
      c.lineTo(ax+(bx-ax)*u+(dx-ax)*v+(ax-bx+cx-dx)*u*v,
               ay+(by-ay)*u+(dy-ay)*v+(ay-by+cy-dy)*u*v);
    }
    for (let i=0; i<cols*rows; i++) {
      const seed=(i*73+i*i*17+11)%127;
      if (seed>81 || (low && seed>56)) continue;
      // Groups stay lit for seconds; neighbouring floors never strobe in unison.
      const row=Math.floor(i/cols), col=i%cols;
      const occupied=ease((Math.sin(.28*t+seed*.572+row*.2)-.32)*4);
      const active=ease((manual-.58*(row/rows+seed/200))/.26);
      const level=Math.max(.34*occupied,.62*active);
      if (level<.01) continue;
      const u=(col+.13)/cols, v=(row+.14)/rows;
      c.fillStyle=seed%4 ? 'rgb(255,183,92)' : 'rgb(255,237,187)';
      c.globalAlpha=level;
      c.beginPath();
      corner(u,v);
      corner(u+.72/cols,v);
      corner(u+.72/cols,v+.62/rows);
      corner(u,v+.62/rows);
      c.closePath();
      c.fill();
    }
    c.globalAlpha=1;
  }
  const east = [1381,607,1500,566,1489,717,1369,771];
  const west = [331,366,403,359,410,599,336,611];
  function skyline(c, t, lit, windows, low) {
    c.save();
    c.globalCompositeOperation='screen';
    offices(c,t,east,7,15,windows,low);
    offices(c,t,west,9,23,0,low);
    if (lit>.002) {
      const beacon=lit*(.55+.45*ease((Math.cos(2.7*t)-.41)*2));
      pool(c,1492,168,21,20,'255,89,47',beacon*.71);
      pool(c,1492,168,4,4,'255,239,186',beacon);
      pool(c,1459,193,65,13,'255,186,96',.53*lit);
      pool(c,1443,204,42,38,'255,182,112',.27*lit);
    }
    // Two left-hand avenues, broken where a closer building cuts the sight line.
    for (let i=0;i<10;i++) {
      const away=i%2===0;
      const up=(t*(.046+.005*(i%3))+i*.279)%1;
      const q=away ? 1-up : up;
      if (q<.025 || q>.97 || (q>.27 && q<.317)) continue;
      const x=132+159*q+(away ? 3 : -2), y=281+164*q;
      const color=away ? '255,42,16' : white;
      pool(c,x,y,4,3,color,.63);
      pool(c,x+2.6,y-1.6,3,3,color,.68);
    }
    c.restore();
  }

  function create() {
    let age, ack, queued, t, lit, windows, sign;
    const splashes=[];
    function reset() {
      age=3.21; ack=Infinity; queued=false; t=lit=windows=sign=0;
      splashes.length=0;
    }
    reset();
    function splash(u,v) {
      if (!Number.isFinite(u) || !Number.isFinite(v)) return;
      const canopy=u<.2 && v<.63;
      if (!canopy && (v<.69 || (u>.26 && u<.56))) return;
      const x=u<.26 ? Math.max(145,Math.min(300,1600*u)) : Math.max(958,unit(u)*1600);
      const y=Math.max(692,unit(v)*900);
      if (splashes.length===4) splashes.shift();
      splashes.push({x,y,canopy,start:t});
    }
    function summon() {
      if (ack<1.52) return;
      // Never reset a visible vehicle. Confirm with two flashes, then
      // shorten only the empty-road interval before the following taxi.
      if (age>=exit) age=2.35;
      else queued=true;
      ack=0;
    }
    function draw(c, scene, options={}) {
      const { reduced, lowPower, mobile, image, nx=0, ny=0 }=options;
      const dt=reduced ? 0 : Math.min(.05, Math.max(0, Number(options.dt)||0));
      t+=dt;
      const approach=(a,on,rate) => reduced ? Number(!!on) : a+(Number(!!on)-a)*(1-Math.exp(-dt/rate));
      lit=approach(lit,options.lit,.14);
      windows=approach(windows,options.windows,.48);
      sign=approach(sign,options.sign,.10);
      c.save();
      try {
        if (mobile) {
          c.translate(800,450);
          c.scale(1/1.05,1/1.05);
          c.translate(-800,-450);
        } else c.translate(-8.4*nx,-5.25*ny);
        if (scene==='urban') {
          shop(c,lit,sign,t);
          if (image) {
            age+=dt;
            ack+=dt;
            if (age>=(queued ? exit : cycle)) {
              age=age-(queued ? exit : cycle)+(queued ? 2.35 : 0);
              queued=false;
            }
            cab(c,reduced ? arrive : age,reduced && ack<1.52 ? .16 : ack,t,image,lowPower,options.plate);
          }
        } else if (scene==='rain') {
          rain(c,t,lit,lowPower);
          if (reduced) splashes.length=0;
          else {
            shower(c,t,lowPower);
            while (splashes.length && t-splashes[0].start>1.3) splashes.shift();
            for (const e of splashes) splashAt(c,e,t-e.start,lowPower);
          }
        } else if (scene==='city') skyline(c,t,lit,windows,lowPower);
      } finally { c.restore(); }
    }
    return { reset, summon, splash, draw };
  }
  host.PsycheStreet=Object.freeze({create});
})(typeof window==='undefined' ? globalThis : window);
