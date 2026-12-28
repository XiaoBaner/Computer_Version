// All distances are scene pixels. The caller owns time, reduced motion,
// bird paths and the original keyboard/pointer discovery controls.
(function (host) {
  'use strict';
  const unit = x => Math.min(1, Math.max(0, x));
  const smooth = x => unit(x) ** 2 * (3 - 2 * unit(x));

  function drawBird(c, bird, t, y, color) {
    const phase = bird.ph;
    const heading = Math.sign(bird.speed ?? bird.v) || 1;
    const air = Math.sin(.57*t + .004*bird.x);
    const bank = .24*Math.sin(.89*t + phase) + .12*air;
    const yaw = .69 + .31*Math.sin(.49*t + phase);
    const effort = smooth(.28 + 1.26*Math.sin(1.21*t + phase) - .25*air);
    const stroke = 1.58*bird.fl*t + phase;
    const elbow = -.15 - .31*effort*Math.sin(stroke);
    const wrist = -.12 - .44*effort*Math.sin(stroke-.32);
    const tip = -.07 - .63*effort*Math.sin(stroke-.88) + .052*air;
    const span = 1 - .24*Math.abs(tip) - .21*yaw;
    const gull = typeof color === 'string' && /^rgba?\(2[34-5]\d,/.test(color);
    const wing = side => {
      // Foreshortening and flex differ on the raised and lowered wings.
      const length = side*span*(1-.24*side*bank);
      const e = .42*length, w = .68*length;
      const x = length - .18*yaw - .08*effort*(1+Math.sin(stroke-.7));
      const a = elbow + side*.15*bank, b = wrist + side*.16*bank;
      const h = tip + side*.21*bank;
      c.fillStyle = color;
      c.beginPath();
      c.moveTo(.055, -.04);
      c.quadraticCurveTo(e*.56+.06, a-.085, e, a-.07);
      c.lineTo(w, b-.045);
      c.quadraticCurveTo(.83*x+.09*length, h-.03, x, h);
      c.quadraticCurveTo(.83*x, h+.071, w-.073*yaw, b+.08);
      c.lineTo(e-.10*yaw, a+.116);
      c.quadraticCurveTo(.12*length-.08, .012, -.095, .035);
      c.fill();
      if (gull) {
        c.fillStyle = 'rgba(48,58,71,.75)';
        c.beginPath(); c.moveTo(x,h);
        c.lineTo(.79*x+.21*w,.8*h+.2*b-.018);
        c.lineTo(.64*x+.36*w,.64*h+.36*b+.06); c.fill();
      }
    };
    c.save();
    c.translate(bird.x, y + bird.size*(.105*air + .043*effort*Math.sin(stroke-.2)));
    c.rotate(.47*bank - .035*effort*Math.cos(stroke));
    c.scale(bird.size*heading, bird.size);
    c.globalAlpha *= .86;
    wing(1);
    c.globalAlpha /= .86;
    c.fillStyle = color;
    const tail = -.36-.15*yaw;
    c.beginPath();
    c.moveTo(tail, .08); c.lineTo(-.19,-.025);
    c.quadraticCurveTo(.015,-.12,.19,-.07);
    c.lineTo(.30,-.09); c.lineTo(.43,-.045);
    c.quadraticCurveTo(.25,-.03,.18,.042);
    c.quadraticCurveTo(.0,.115,-.18,.061);
    c.lineTo(tail+.056,.15); c.fill();
    wing(-1);
    c.restore();
  }

  // Perennial bases line up with the existing object anchors. A fixed seed
  // prevents blades changing species, height or shading on scene re-entry.
  const beds = {
    lake:   { x: 56,  y: 761, h: 131, seed: 27, base: '#0c2119', leaf: '#3d5535', edge: '#8b9563', ear: '#887051' },
    dawn:   { x: 96,  y: 765, h: 112, seed: 11, base: '#37281b', leaf: '#805527', edge: '#ffd38a', ear: '#f2b965' },
    sunset: { x: 96,  y: 859, h: 138, seed: 65, base: '#101718', leaf: '#18191a', edge: '#533529', ear: '#201719' },
    forest: { x: 120, y: 761, h: 112, seed: 53, base: '#0a201b', leaf: '#2c4c28', edge: '#718240', fern: true },
    fog:    { x: 128, y: 765, h: 120, seed: 92, base: '#10231d', leaf: '#294b35', edge: '#648455', fern: true }
  };
  function prepare(bed) {
    let seed = bed.seed;
    const random = () => (seed = (1664525*seed + 1013904223) >>> 0) / 4294967296;
    const items = [];
    // Horizontal reach and rise in the camera plane. Rear fronds overlap
    // one side, younger, lower fronds fold down over the exposed roots.
    const axes = [[-.5,.73],[.33,.83],[.61,.51],[-.09,1],[-.76,.43],
      [.14,.52],[.48,.23],[-.43,.26],[-.65,.05],[.31,.07]];
    const count = bed.fern ? axes.length : 42;
    for (let i=0; i<count; i++) {
      const side = i % 2 ? -1 : 1;
      const ear = !bed.fern && i < 6;
      const spread = bed.fern ? axes[i][0] : (random()-.5)*2;
      const height = bed.fern ? axes[i][1] : ear ? .70+.24*random() : .16+.57*random();
      items.push({
        ear, x: bed.x + spread*(bed.fern ? 5 : 33),
        y: bed.y + 6*random() - 2,
        h: bed.h*height*(.91+.14*random()),
        w: bed.fern ? spread*bed.h+15*random()-7 : side*(ear ? 8+19*random() : 14+47*random()),
        width: .47 + 1.14*random(), phase: 6.28*random(), light: random()
      });
    }
    return items;
  }
  for (const bed of Object.values(beds)) bed.items = prepare(bed);

  // Wind integrates from the anchored base. At half height the stem yields
  // only one quarter of the tip deflection. Fronds carry their leaflets.
  function sway(s, t, gust) {
    return (s.h/120) * (3.3*Math.sin(1.26*t+.031*s.x)
      + 1.18*Math.sin(2.31*t+.7*s.phase) + gust*(13+2*Math.cos(2.8*t+s.phase)));
  }
  function stalk(c, s, bed, t, gust) {
    const {x,y,w,h,width,phase} = s;
    const dx = sway(s,t,gust);
    const ex = x+w+dx, ey = y-h+.15*Math.abs(dx);
    const cx = x+.24*w+.17*dx, cy = y-h*(s.ear ? .56 : .77);
    c.beginPath();
    c.moveTo(x-width*.45,y);
    c.quadraticCurveTo(cx-width,cy,ex,ey);
    c.quadraticCurveTo(cx+width,cy+1.7,x+width*.45,y);
    c.fill();
    if (s.ear) {
      // Fine paired spikelets follow the curved rachis. Keep the stem
      // visible through the panicle instead of a solid cylindrical cap.
      const tilt = (ex-cx)/Math.max(1,cy-ey);
      c.beginPath();
      for (let j=0; j<21; j++) {
        const f = j/21, side = j%2 ? 1 : -1;
        const shape = Math.sin(Math.PI*f);
        const px = ex - tilt*15*f, py = ey + 15*f;
        const reach = side*(1.5+shape*4.4)*(.84+.16*Math.sin(j*4+phase));
        const length = 4.6 + 6*shape + 1.65*Math.cos(j*4.73);
        const end = px + reach + tilt*length + .32*dx;
        c.moveTo(px,py);
        c.quadraticCurveTo(px+.74*reach+tilt*length*.4,py-.64*length,end,py-length);
        c.quadraticCurveTo(px+.52*reach+tilt*length*.4,py-.54*length,px,py);
      }
      c.save(); c.fillStyle = bed.ear; c.globalAlpha *= .82;
      c.fill(); c.restore();
    }
  }
  function fern(c, s, bed, t, gust) {
    const {x,y,w,h,phase} = s;
    const dx = sway(s,t,gust), arc = 15 + Math.abs(w)*.38 + 10*Math.cos(phase);
    const endX = w + dx, endY = -h + .22*Math.abs(dx);
    const bendX = w*.24 + 7*Math.sin(phase), bendY = endY*.58 - arc;
    c.beginPath(); c.moveTo(x,y);
    c.quadraticCurveTo(x+bendX,y+bendY,x+endX,y+endY);
    c.lineWidth = 1.12; c.stroke();
    // Lanceolate pairs taper towards the tip. The rachis tangent rotates
    // each leaflet as the tip bends with the gust.
    for (const side of [-1,1]) {
      c.fillStyle = side === 1 ? bed.leaf : s.light > .5 ? bed.edge : c.strokeStyle;
      c.globalAlpha = side === 1 ? .90 : .42+.25*s.light;
      c.beginPath();
      for (let j=0; j<16; j++) {
        const f = .15 + .052*j + side*.006, q = 1-f;
        const px = x + f*(2*q*bendX+f*endX), py = y + f*(2*q*bendY+f*endY);
        let vx = q*bendX+f*(endX-bendX), vy = q*bendY+f*(endY-bendY);
        const d = Math.max(1,Math.hypot(vx,vy));
        vx /= d; vy /= d;
        const size = 1.9 + 12.8*Math.sin(Math.PI*f)**.78*(1.16-.41*f)*(.89+.17*Math.sin(5*j+phase));
        const l = size*(.49+.36*f+.05*Math.sin(j+phase));
        const r = size*side*(.74+.09*Math.cos(j*1.92+phase));
        const tx = px + vx*l - vy*r, ty = py + vy*l + vx*r;
        const mx = (px+tx)*.5, my = (py+ty)*.5;
        const breadth = .78+size*.135;
        c.moveTo(px,py);
        c.quadraticCurveTo(mx+vx*breadth,my+vy*breadth,tx,ty);
        c.quadraticCurveTo(mx-vx*breadth*1.45,my-vy*breadth*1.45,px,py);
      }
      c.fill();
    }
  }
  function plants(c, kind, t, wind = 0) {
    const bed = beds[kind];
    if (!bed) return;
    const gust = unit(wind);
    c.save();
    const color = c.createLinearGradient(0,bed.y+4,0,bed.y-bed.h);
    color.addColorStop(0,bed.base+'00');
    color.addColorStop(.135,bed.base);
    color.addColorStop(.62,bed.leaf);
    color.addColorStop(1,bed.edge);
    c.lineCap = 'round';
    c.strokeStyle = color;
    for (const s of bed.items) {
      if (bed.fern) {
        c.globalAlpha = .76; fern(c,s,bed,t,gust);
      } else {
        c.globalAlpha = .65 + .33*s.light;
        c.fillStyle = color;
        stalk(c,s,bed,t,gust);
      }
    }
    c.restore();
  }
  host.PsycheGarden = Object.freeze({ drawBird, plants });
})(globalThis);
