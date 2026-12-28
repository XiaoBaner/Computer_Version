// Motion of the existing weather sprites in the 1600 × 900 scene plane.
// The environment clock is independent of speech, avatar motion and UI time.
(function (host) {
  'use strict';
  const TAU = 2 * Math.PI;
  const wrap = (x, min, max) => min + ((x - min) % (max - min) + max - min) % (max - min);
  const unit = x => Math.max(0, Math.min(1, x));
  const range = (lo, hi) => lo + (hi - lo) * Math.random();

  function create(width, height) {
    let t = 0, dt = 0, gust = 1, travel = 0, still = false;
    let start = -Infinity, extra = 0, impulse = 0;
    // The disturbance ramps up once, then decays continuously over 3.2s.
    // Repeated clicks cannot compound into an implausible wind speed.
    function stir() {
      if (!still && t - start >= 3.2) start = t;
    }
    function step(seconds, reduce) {
      still = !!reduce;
      dt = still || !Number.isFinite(seconds) ? 0 : Math.max(0, Math.min(.05, seconds));
      t += dt;
      // Common wind at two time scales. Integrate speed for mist positions,
      // so a gust cannot suddenly move a bank by a fraction of its total path.
      if (still) start = -Infinity;
      impulse = t - start < 3.2 ? Math.sin((t - start) / 3.2 * Math.PI) ** 2 : 0;
      extra += impulse * dt;
      gust = 1 + .24 * Math.sin(.43 * t) + .12 * Math.sin(.93 * t) + impulse;
      travel = t + extra + .24 / .43 * (1 - Math.cos(.43 * t)) + .12 / .93 * (1 - Math.cos(.93 * t));
      return { t, dt };
    }
    // A moving cursor entrains a local air current. Sample velocity in
    // scene units per second so the effect is independent of refresh rate.
    let px, py, vx=0, vy=0, low=false;
    function hover(x,y,inside,economy) {
      low=!!economy;
      if(!inside || still || !dt || !Number.isFinite(x+y)) {
        px=py=undefined; vx=vy=0; return;
      }
      const dx=x-px, dy=y-py;
      if (px===undefined || Math.hypot(dx,dy)>220) vx=vy=0;
      else {
        const gain=-Math.expm1(-dt/.125);
        vx+=(Math.max(-690,Math.min(690,dx/dt))-vx)*gain;
        vy+=(Math.max(-690,Math.min(690,dy/dt))-vy)*gain;
      }
      px=x; py=y;
    }
    function current(x,y) {
      if (px===undefined || still) return 0;
      const weight=1-((x-px)**2+(y-py)**2)/(low?120:174)**2;
      return weight>0 ? weight*weight : 0;
    }
    function wind(x, y) {
      return gust + .19 * Math.sin(.006 * x - .004 * y - .85 * t)
        + .08 * Math.sin(.015 * y + .003 * x - 1.57 * t);
    }
    function cloud(ctx, c, sprite, strength, speed, distant = false) {
      // Distant clouds are drawn into the existing half-resolution sky mask.
      const k = distant ? .5 : 1;
      const depth = distant ? .65 : .29 + .32 * unit((c.sc - 1.1) / .36);
      const phase = c.ph + t * .115;
      const w = sprite.width * c.sc * (1 + .028 * Math.sin(phase));
      const h = sprite.height * c.sc * (1 + .038 * Math.cos(phase));
      const flow=wind(c.x+w/2,c.y);
      c.x += c.v * depth * speed * flow * dt;
      if (dt && c.x > width + 100) c.x = -w - 100;
      ctx.globalAlpha = c.a * strength * (distant ? .72 : .65) * (.88 + .12 * Math.cos(phase));
      ctx.drawImage(sprite, c.x * k, (c.y + Math.sin(phase) * 8) * k, w * k, h * k);
    }
    function mist(ctx, blobs, color) {
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (const b of blobs) {
        // Wrap the entire disc beyond the edge. Wrapping its centre at x=0
        // would remove half of a visible gradient in one frame.
        const r = b.r;
        const x = wrap((b.x + travel * b.v) * width, -r, width + r);
        const y = b.y * height + 6 * Math.sin(.18 * t + b.x * 11);
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, 'rgba(' + color + ',' + b.a + ')');
        g.addColorStop(.55, 'rgba(' + color + ',' + b.a * .45 + ')');
        g.addColorStop(1, 'rgba(' + color + ',0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      ctx.restore();
    }
    function rain(ctx, drops, windowOnly) {
      const right = windowOnly ? width * .61 : width + 60;
      ctx.save();
      ctx.strokeStyle = 'rgb(213,232,246)';
      for (const d of drops) {
        const near = unit((d.speed - 520) / 530);
        const vx = d.drift * wind(d.x, d.y);
        const vy = d.speed;
        d.x += vx * dt;
        d.y += vy * dt;
        if (dt && d.y > height + 40) { d.y = -4; d.x = range(0, right); }
        if (dt && d.x < -45) d.x = right;
        // Both axes use the same virtual exposure. Trail ends at the head,
        // exactly parallel to its motion over the preceding frame.
        const shutter = .009 + .009 * near + .00015 * d.len;
        const edge = windowOnly ? unit((right - d.x) / 92) : 1;
        ctx.globalAlpha = d.a * edge * (.58 + near * .55) * (still ? .45 : 1);
        ctx.lineWidth = .65 + .8 * near;
        ctx.beginPath();
        ctx.moveTo(d.x - vx * shutter, d.y - vy * shutter);
        ctx.lineTo(d.x, d.y);
        ctx.stroke();
      }
      ctx.restore();
    }
    function glass(ctx, drops) {
      // A small rounded bead sticks, gathers, then slips down the pane.
      // It leaves a tapering film rather than a bright falling point of light.
      ctx.save();
      const edge = width * .6;
      for (const d of drops) {
        if (d.x > edge) d.x = wrap(d.x, 18, edge);
        const wave = .5 + .5 * Math.sin(t * 1.35 + d.ph);
        const slip = unit(wave*wave*wave + current(d.x,d.y)*Math.abs(vy)*.002);
        d.y += d.speed * (.015 + slip) * dt;
        if (dt && d.y > height + d.len) { d.y = -8; d.x = range(18, edge - 10); }
        if (d.y < 0) continue;
        const r = 1.6 + .018 * d.speed;
        const x = d.x + Math.sin(d.y * .031 + d.ph) * 1.4;
        const y = d.y;
        ctx.globalAlpha = unit((edge - x) / 72);
        const tail = d.len * (.12 + .52 * slip);
        const g = ctx.createLinearGradient(x, y - tail, x, y);
        g.addColorStop(0, 'rgba(217,236,246,0)');
        g.addColorStop(1, 'rgba(217,236,246,.19)');
        const tailX=d.x+Math.sin((y-tail)*.031+d.ph)*1.4;
        const bend=d.x+Math.sin((y-.5*tail)*.031+d.ph)*1.6;
        ctx.beginPath(); ctx.moveTo(tailX, y-tail);
        ctx.quadraticCurveTo(bend-r*.24,y-tail*.42,x-r*.55,y);
        ctx.lineTo(x+r*.55,y);
        ctx.quadraticCurveTo(bend+r*.24,y-tail*.42,tailX,y-tail);
        ctx.fillStyle = g; ctx.fill();
        ctx.fillStyle = 'rgba(34,52,74,.23)';
        ctx.beginPath(); ctx.ellipse(x, y, r, r * (1.22 + slip), 0, 0, TAU); ctx.fill();
        ctx.fillStyle = 'rgba(232,248,255,.67)';
        ctx.beginPath(); ctx.ellipse(x + .2 * r, y + .7 * r, r * .62, r * .33, -.38, 0, TAU); ctx.fill();
      }
      ctx.restore();
    }
    function snow(ctx, flakes) {
      const airX=vx, airY=vy;
      ctx.save();
      ctx.fillStyle = 'rgb(246,250,255)';
      for (const f of flakes) {
        const near = unit((f.r - .8) / 2.2);
        const phase = t * (.88 + near * .42) + f.ph;
        const vx = (wind(f.x, f.y) * 14 + f.drift * .45 + Math.sin(phase) * 9) * (.56 + near);
        const vy = (f.speed * .42 + 9 + near * 29) * (1 + .10 * Math.cos(phase));
        const flow=current(f.x,f.y)*(.015+.14*near);
        f.x += (vx+flow*airX) * dt; f.y += (vy+flow*airY) * dt;
        if (dt && f.y > height + 8) { f.y = -8; f.x = range(-8, width + 8); }
        if (dt && (f.x < -40 || f.x > width + 40)) f.x = wrap(f.x, -40, width + 40);
        ctx.globalAlpha = (.28 + .32 * near) * (.82 + .18 * Math.sin(phase));
        ctx.beginPath(); ctx.arc(f.x, f.y, f.r * (1 - near * .25), 0, TAU); ctx.fill();
        if (near > .76) {
          ctx.globalAlpha *= .24;
          ctx.beginPath(); ctx.arc(f.x, f.y, f.r * 1.45, 0, TAU); ctx.fill();
        }
      }
      ctx.restore();
    }
    function leaf(ctx, p, y, angle, phase, alpha) {
      const r = p.r;
      const roll = Math.sin(phase);
      const thickness = .13 + .83 * Math.abs(roll);
      ctx.save(); ctx.translate(p.x, y); ctx.rotate(angle); ctx.scale(r, r * thickness);
      ctx.globalAlpha = alpha * (.72 + .28 * Math.cos(phase));
      if (low || r < 3) ctx.fillStyle = 'rgb(' + p.col + ')';
      else {
        const tone=ctx.createLinearGradient(-.9,-.9,.45,1);
        const tilt=roll>0;
        tone.addColorStop(0,tilt?'#e9c579':'#81602d');
        tone.addColorStop(.46,'rgb('+p.col+')');
        tone.addColorStop(1,tilt?'#684328':'#ead891');
        ctx.fillStyle=tone;
      }
      ctx.beginPath(); ctx.moveTo(-1.8, 0);
      ctx.quadraticCurveTo(-1.06,-1.16,-.24,-.84); ctx.lineTo(-.35,-1.02);
      ctx.quadraticCurveTo(.27,-.76,.85,-.75); ctx.quadraticCurveTo(.93,-.53,1.95,-.2);
      ctx.quadraticCurveTo(.16, 1.72, -1.8, 0); ctx.fill();
      ctx.fillStyle = roll > 0 ? 'rgba(88,46,19,.28)' : 'rgba(255,242,183,.34)';
      ctx.beginPath(); ctx.moveTo(-1.8, 0); ctx.quadraticCurveTo(.16, 1.72, 1.95, -.2); ctx.fill();
      ctx.lineWidth=.09; ctx.strokeStyle='rgba(246,224,142,.6)';
      ctx.beginPath(); ctx.moveTo(-2.37,-.14); ctx.quadraticCurveTo(-.94,.2,1.55,-.17);
      ctx.moveTo(-.57,.02);ctx.lineTo(-.06,-.60);ctx.moveTo(.10,.02);ctx.lineTo(.55,.46);ctx.stroke();
      ctx.restore();
    }
    function scatter(ctx, particles, age) {
      for(const p of particles) {
        const s=age-p.delay;
        if(s<=0 || s>3.55)continue;
        const phase=p.ph+s*3.3;
        const lift=p.lift*(1-Math.exp(-2.9*s))*Math.exp(-.53*s);
        const x=p.x+p.run*(1-Math.exp(-.48*s))+13*Math.sin(phase)*Math.min(1,s);
        const y=p.y-lift+9*s*s+5*Math.sin(phase*.71);
        leaf(ctx,{...p,x},y,p.ph+1.4*s+.58*Math.cos(phase),phase,unit(5*s)*unit(3.55-s)*.91);
      }
    }
    function leaves(ctx, particles) {
      for (const p of particles) {
        const w = wind(p.x, p.y);
        // Broadside leaves fall slowly. At the end of a swing the leaf
        // rolls edge-on, accelerates, then catches the next gust.
        const phase=p.ph + t*(1.42+.32*p.vr) + .16*Math.sin(t*.82+p.rot);
        const fold=Math.sin(phase), swing=Math.cos(phase);
        const flow=current(p.x,p.y), force=.18*flow;
        const lag=-Math.expm1(-dt/(.15+.019*p.r));
        const targetX=p.vx*.45+w*15+swing*(17+1.6*p.r)+force*vx;
        const targetY=p.vy*(1-.32*Math.abs(fold)) - impulse*14 + force*vy;
        p.dx=(p.dx??targetX)+(targetX-(p.dx??targetX))*lag;
        p.dy=(p.dy??targetY)+(targetY-(p.dy??targetY))*lag;
        p.x+=p.dx*dt; p.y+=p.dy*dt;
        p.rot+=(p.vr*.58+.24*w+swing*.38+flow*(vx-vy)*.003)*dt;
        if (dt && p.y > height + 18) { p.y = -18; p.x = range(0, width); }
        if (dt && (p.x > width + 24 || p.x < -24)) p.x = wrap(p.x, -24, width + 24);
        leaf(ctx, p, p.y, p.rot + .55 * fold, phase, .84);
      }
    }
    function dust(ctx, particles, kind) {
      const forest = kind === 'forest';
      ctx.save();
      for (const p of particles) {
        const phase = t * (.82 + .05 * p.r) + p.ph;
        // Indoor dust drifts on a much smaller current than outdoor foliage.
        const flow=current(p.x,p.y)*(forest?.09:.046);
        p.x += (p.v*(forest ? wind(p.x,p.y) : .26+.46*impulse)+flow*vx)*dt;
        if (dt) p.y = wrap(p.y+flow*vy*dt,-48,height+48);
        if (dt && p.x > width + 30) p.x = -30;
        const y = p.y + Math.sin(phase) * p.sway * (forest ? 1 : .36);
        if (forest) leaf(ctx, p, y, p.rot + Math.sin(phase) * .84, phase * 1.5, p.a);
        else {
          ctx.globalAlpha = p.a * (.5 + .36 * Math.sin(phase));
          ctx.fillStyle = 'rgb(255,240,212)';
          ctx.beginPath(); ctx.arc(p.x, y, p.r, 0, TAU); ctx.fill();
        }
      }
      ctx.restore();
    }
    function resetWind() { start=-Infinity; impulse=0; extra=0; hover(0,0,false,low); }
    return { step, stir, hover, cloud, mist, rain, glass, snow, leaves, dust, scatter, resetWind, impulse:()=>impulse };
  }
  host.PsycheDynamics = Object.freeze({ create });
})(typeof window === 'undefined' ? globalThis : window);
