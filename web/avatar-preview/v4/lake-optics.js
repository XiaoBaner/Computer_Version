// Coordinates are in the centre-cropped 1600×900 photo, before CSS parallax.
// Each station is [x, far bank, near bank]. The same geometry drives hit
// testing, the WebGL pass and the Canvas fallback. Stay inside open water,
// clear of the fir branches, boathouse, jetty, floating boom and moored ship.
(function (host) {
  'use strict';
  const banks = {
    lake: [[176, 690, 837], [252, 682, 814], [365, 681, 810], [386, 681, 908],
      [635, 680, 908], [708, 687, 908], [727, 687, 804], [778, 687, 790]],
    dian: [[0, 588, 910], [300, 581, 910], [390, 578, 835], [637, 574, 831],
      [712, 573, 908], [1020, 569, 908], [1090, 569, 863], [1280, 570, 848],
      [1340, 571, 625], [1390, 574, 618], [1470, 574, 683], [1600, 575, 695]],
  };
  const maxWaves = 3;
  const duration = 2250;
  function wet(scene, x, y) {
    const coast = banks[scene];
    if (!coast || !Number.isFinite(x + y) || x < coast[0][0] + 3 ||
      x > coast[coast.length - 1][0] - 3 || y > 900) return false;
    for (let i = 1; i < coast.length; i++) {
      const [r, top, bottom] = coast[i];
      if (x > r) continue;
      const [l, a, b] = coast[i - 1], p = (x - l) / (r - l);
      return y > a + (top - a) * p + 3 && y < b + (bottom - b) * p - 3;
    }
    return false;
  }

  // Emit constant linear segments at load time. No extra textures, CPU
  // readback or second full-screen pass, including on WebGL 1.
  function boundary(name) {
    const stations = banks[name], first = stations[0], last = stations[stations.length - 1];
    const code = ['float ' + name + 'Depth(vec2 p){',
      'float margin = min(p.x - ' + first[0] + '.0, ' + last[0] + '.0 - p.x);',
      'if (margin <= 0.0) return 0.0;', 'vec2 b;'];
    for (let i = 1; i < stations.length; i++) {
      const [l, a, b] = stations[i - 1], [r, c, d] = stations[i];
      const condition = i === stations.length - 1 ? '' : 'if (p.x < ' + r + '.0) ';
      code.push((i > 1 ? 'else ' : '') + condition +
        'b = mix(vec2(' + a + '.0,' + b + '.0), vec2(' + c + '.0,' + d + '.0), (p.x-' + l + '.0)/' + (r - l) + '.0);');
    }
    code.push('return min(margin, min(p.y-b.x, b.y-p.y));}');
    return code.join('\n');
  }
  // Water is already reflecting the landscape in these photographs.
  // Deflect its own texture coordinates along travelling surface slopes.
  // A local, dispersing packet perturbs the same slopes on contact.
  const fragment = `
    #ifdef GL_FRAGMENT_PRECISION_HIGH
      precision highp float;
    #endif
    uniform vec4 uWater; // scene, wave count, quality, ship lamp
    uniform vec4 uWake[${maxWaves}]; // centre, normalised age, strength
    ${boundary('lake')}
    ${boundary('dian')}
    bool waterPass(vec2 uv) {
      if (uWater.x < 0.5 || uv.y > 0.38) return false;
      vec2 p = vec2(1600.0 * uv.x, 900.0 * (1.0-uv.y));
      bool lake = uWater.x < 1.5;
      float edge = lake ? lakeDepth(p) : dianDepth(p);
      if (edge <= 0.0) return false;
      float blend = smoothstep(0.0, 14.0, edge);
      float depth = clamp((p.y - (lake ? 680.0 : 567.0)) / 270.0, 0.0, 1.0);
      float t = uTime;
      float warp = sin(0.048*p.x + 0.16*p.y - 0.84*t);
      float crossWave = sin(0.087*p.x - 0.38*p.y + 1.54*t + warp);
      float longWave = sin(0.027*p.x + 0.28*p.y - 1.04*t + 1.7*warp);
      float fine = uWater.z > 0.5 ? sin(0.118*p.x + 0.94*p.y - 2.0*t + 1.9*crossWave) : 0.0;
      float slope = longWave * 0.49 + crossWave * 0.34 + fine * 0.17;
      // Radial waves deform the reflection along the local surface normal.
      // The far, long waves travel ahead of the fine capillary wake.
      vec2 wake = vec2(0.0);
      for (int i=0; i<${maxWaves}; i++) {
        if (float(i) >= uWater.y) break;
        vec4 w = uWake[i];
        vec2 q = p - w.xy;
        float squash = clamp(0.16 + (w.y - 575.0) * 0.0006, 0.17, 0.35);
        vec2 plane = vec2(q.x, q.y / squash);
        float dist = length(plane);
        float r = dist + 2.3*warp + 1.25*crossWave;
        float travel = r - (202.0 - 44.0*w.z)*w.z;
        float envelope = 1.0-smoothstep(2.0, 22.0+17.0*w.z, abs(travel));
        float crest = envelope * sin(travel*.33 + .37*warp);
        if (uWater.z > .5) {
          float trail = travel + 38.0*w.z;
          crest += .53 * sin(.59*trail + .41*crossWave)
                * (1.0-smoothstep(0.0, 24.0+8.0*w.z, abs(trail)));
        }
        float damping = w.w * (1.0-w.z) * (.84+.16*longWave);
        wake += plane / max(dist,6.0) * (crest*damping);
      }
      float height = (lake ? 1.95 : 1.05) * (0.34 + depth);
      float push = clamp(dot(wake,vec2(-.32,.81)), -1.25, 1.25);
      vec2 displacement = vec2((warp + crossWave)*.43, height*slope)
                        + clamp(wake,vec2(-1.45),vec2(1.45)) * vec2(1.38,-3.25);
      vec3 rgb = texture2D(uTex, uv + displacement * blend / vec2(1600.0,900.0)).rgb;
      // Narrow grazing highlights vary with plate luma, depth and local wind.
      float luma = dot(rgb,vec3(.2126,.7152,.0722));
      float glint = smoothstep(.76,1.25,slope+.68*push+.21*warp) * (.22+.78*depth);
      float sheen = slope*.017 + push*.067 + glint*(.067+.19*luma);
      rgb += blend * sheen * vec3(0.82, 0.94, 1.0);
      if (uWater.w > 0.0) {
        float track = (p.x - 1478.0 + 13.0*crossWave) / (24.0 + 50.0*depth);
        float lamp = (1.0-smoothstep(0.0, 1.0, abs(track))) * (1.0-smoothstep(576.0, 689.0, p.y));
        rgb += vec3(1.0,0.67,0.31) * uWater.w * lamp * blend * (0.052+0.33*smoothstep(0.12,0.9,slope+push));
      }
      gl_FragColor = vec4(rgb, 1.0);
      return true;
    }
  `;

  // The original interactive button remains the focus and pointer target.
  // Draw the gunwale, three thwarts, ribs, strakes, oar and their contact
  // reflection as one local object so the shadow never detaches on a roll.
  function boatArt() {
    return `<svg viewBox="0 0 140 64" aria-hidden="true">
      <defs>
        <linearGradient id="dinghy-planks" x2=".08" y2="1">
          <stop stop-color="#b0784c"/><stop offset=".42" stop-color="#77432b"/>
          <stop offset=".84" stop-color="#43261e"/><stop offset="1" stop-color="#201919"/>
        </linearGradient>
        <linearGradient id="dinghy-inside" x2=".1" y2="1">
          <stop stop-color="#44271c"/><stop offset=".36" stop-color="#986344"/>
          <stop offset=".74" stop-color="#40271e"/><stop offset="1" stop-color="#211916"/>
        </linearGradient>
        <linearGradient id="dinghy-edge" x2=".88" y2=".12">
          <stop stop-color="#9a6741"/><stop offset=".65" stop-color="#dfb07d"/><stop offset="1" stop-color="#f1c596"/>
        </linearGradient>
        <g id="dinghy-hull" stroke-linejoin="round" stroke-linecap="round">
          <path d="M5 29 Q52 17 99 20 L135 23 Q96 37 12 37Z" fill="url(#dinghy-inside)"/>
          <path d="M6 29 Q55 17 100 20 L135 23" fill="none" stroke="#34251f" stroke-width="2.6"/>
          <path d="M6 28 Q55 16 100 19 L135 22" fill="none" stroke="#d8ac77" stroke-width="1.35"/>
          <path d="M18 26l5 7 M37 23l4 10 M53 21l4 11 M72 20l4 12 M89 20l4 9 M108 21l3 6" stroke="#694026" stroke-width="2.3"/>
          <path d="M19 26l5 7 M38 23l4 10 M54 21l4 11 M73 20l4 12 M90 20l4 9 M109 21l3 6" stroke="#be8753" stroke-width=".8"/>
          <path d="M22 27l8-1 10 8-10 1z M55 24l8-1 11 10-9 1z M96 22h7l8 6-8 1z" fill="url(#dinghy-edge)" stroke="#4e2f1e" stroke-width=".7"/>
          <path d="M5 29Q59 36 135 22Q130 36 114 41Q91 46 29 44Q13 42 5 29Z" fill="url(#dinghy-planks)" stroke="#32211a" stroke-width="1.3"/>
          <path d="M11 33Q60 41 130 28 M18 38Q66 45 121 35" stroke="#341e17" stroke-width="1.4" fill="none"/>
          <path d="M13 34Q60 42 130 29 M19 39Q66 46 121 36" stroke="#b3784b" stroke-width=".64" fill="none"/>
          <path d="M5 29Q58 36 135 22" stroke="url(#dinghy-edge)" stroke-width="2.1" fill="none"/>
          <path d="M6 29l6 8m120-12 3-5" fill="none" stroke="#61351f" stroke-width="2"/>
          <path d="M99 19L38 40L19 48L34 40Z" fill="#35261c"/>
          <path d="M99 18L34 40" stroke="#d7aa70" stroke-width="1.9"/>
          <path d="M39 38Q34 38 19 45L21 48L37 42Z" fill="#986338" stroke="#4e3320" stroke-width=".6"/>
          <path d="M20 45L37 39" stroke="#dba773" stroke-width=".8"/>
          <path d="M58 29q2 7 5 0" stroke="#ceb58a" fill="none" stroke-width="1.4"/>
        </g>
      </defs>
      <path d="M12 43Q66 40 126 41Q112 49 33 47Z" fill="#071d20" opacity=".37"/>
      <g opacity=".31" data-reflection="" transform="translate(0 72.9) scale(1 -.62)"><use href="#dinghy-hull"/></g>
      <path d="M23 48q38 1 72-1m-9 4h36m-52 3H22m16 3h54" stroke="#bfd4ca" stroke-width="1.25" fill="none" opacity=".23"/>
      <use href="#dinghy-hull"/>
      <path d="M15 43q16 3 40 2m30 0q21-1 32-4m-5 3l14-3" fill="none" stroke="#d9e9de" opacity=".56" stroke-width=".85"/>
    </svg>`;
  }

  function create() {
    let scene, t, reduced, lowPower, lamp, program, params, wakes, lastBoat, art, reflection;
    let dx = 0, dy = 0, scale = 1, kick = -Infinity;
    let cursorX, cursorY, strokeAt;
    const active = [], packed = new Float32Array(maxWaves * 4);
    function reset(name) {
      scene = name; active.length = 0; kick = -Infinity;
      lastBoat = art = reflection = null;
      cursorX = cursorY = undefined; strokeAt = -Infinity;
    }
    function disturb(x, y, start, strength) {
      const px = (x - 800) / scale + 800 - dx;
      const py = (y - 450) / scale + 450 - dy;
      if (!wet(scene, px, py)) return false;
      if (!reduced) {
        if (active.length >= maxWaves) active.shift();
        active.push({ x: px, y: py, start, strength });
      }
      return true;
    }
    function tap(x, y, now) { return disturb(x, y, now, 1); }
    function nudge(now) {
      if (scene !== 'lake' || reduced || now - kick < 420) return;
      kick = now;
      disturb(205, 722, now, .48);
      disturb(277, 720, now, .65);
    }
    function frame(name, time, now, still, low, lit, smooth, mobile, boat) {
      if (name !== scene) reset(name);
      if (!banks[scene]) return;
      t = time; reduced = still; lowPower = low;
      lamp = scene === 'dian' && lit;
      scale = mobile ? 1 : 1.05;
      dx = mobile ? 0 : -smooth.nx * 8;
      dy = mobile ? 0 : -smooth.ny * 5;
      if (still) { active.length = 0; kick = -Infinity; }
      while (active.length && now - active[0].start >= duration) active.shift();
      // Leave a small wake only while crossing the water. Reserve the final
      // packet slot for an explicit tap and ignore warp on pointer re-entry.
      if (still || low || mobile || smooth.inside === false ||
          !Number.isFinite(smooth.x + smooth.y)) {
        cursorX = cursorY = undefined;
      } else if (cursorX === undefined) {
        cursorX = smooth.x; cursorY = smooth.y;
      } else {
        const stride = Math.hypot(smooth.x-cursorX, smooth.y-cursorY);
        if (stride >= 26 && now-strokeAt > 170) {
          if (stride < 190 && active.length < maxWaves-1 &&
              disturb(smooth.x,smooth.y,now,Math.min(.40,.14+stride*.0029))) strokeAt = now;
          cursorX = smooth.x; cursorY = smooth.y;
        }
      }
      for (let i = 0; i < active.length; i++) {
        const r = active[i];
        packed[4*i] = r.x; packed[4*i+1] = r.y;
        packed[4*i+2] = Math.max(0, (now - r.start) / duration);
        packed[4*i+3] = r.strength;
      }
      if (scene === 'lake' && boat) {
        if (boat !== lastBoat) {
          lastBoat = boat;
          art = boat.querySelector('.obj-art');
          reflection = boat.querySelector('[data-reflection]');
          if (art) {
            art.style.transformOrigin = '50% 70%';
            art.style.transition = 'filter .16s ease-out';
          }
        }
        if (!art) return;
        const a = Math.min(6, (now - kick) / 1000), e = a < 6 ? Math.exp(-1.55*a) : 0;
        const drift = 1.55*Math.sin(.8*t) + 9*e*Math.sin(2.1*a);
        const heave = .78*Math.sin(1.45*t) + .35*Math.sin(2.4*t) - 1.9*e*Math.sin(8*a);
        const roll = .48*Math.sin(1.65*t+.5) + .24*Math.sin(2.12*t) + 3.4*e*Math.sin(7.4*a);
        art.style.transform = still ? 'none' : 'translate(' + drift.toFixed(2) + 'px,' + heave.toFixed(2) + 'px) rotate(' + roll.toFixed(2) + 'deg)';
        if (reflection) {
          // Keep the keel contact (70,45) fixed. The virtual hull tips the
          // other way, compressing as a small crest rolls under the boat.
          const tilt = still ? 0 : -2 * roll * Math.PI / 180;
          const skew = still ? 0 : .055*Math.sin(2.4*t) + .14*e*Math.sin(8*a);
          const h = still ? .62 : .62 + .042*Math.sin(1.85*t) + .12*e*Math.sin(7*a);
          const matrix = [1, tilt, skew, -h, -45*skew, 45*(1+h)-70*tilt];
          reflection.setAttribute('transform', 'matrix(' + matrix.map(v => v.toFixed(4)).join(' ') + ')');
        }
      }
    }
    function bind(gl, pr) {
      if (pr !== program) {
        program = pr;
        params = gl.getUniformLocation(pr, 'uWater');
        wakes = gl.getUniformLocation(pr, 'uWake[0]');
      }
      gl.uniform4f(params, scene === 'lake' ? 1 : scene === 'dian' ? 2 : 0,
        active.length, lowPower ? 0 : 1, lamp && scene === 'dian' ? 1 : 0);
      if (active.length) gl.uniform4fv(wakes, packed);
    }

    // Without GL use only clipped, broken patches of specular light. Never
    // repaint the full photo or allocate a second scene-sized canvas.
    function draw(ctx, accelerated) {
      if (accelerated || !banks[scene]) return;
      const coast = banks[scene];
      ctx.save();
      ctx.translate(800 + scale*dx, 450 + scale*dy);
      ctx.scale(scale, scale); ctx.translate(-800, -450);
      ctx.beginPath();
      for (const [x, y] of coast) ctx.lineTo(x, y);
      for (let i = coast.length - 1; i >= 0; i--) ctx.lineTo(coast[i][0], coast[i][2]);
      ctx.closePath(); ctx.clip();
      const x0 = coast[0][0], width = coast[coast.length - 1][0] - x0;
      ctx.lineWidth = .94;
      for (let i = 0; i < (lowPower ? 18 : 44); i++) {
        const x = x0 + (i * 213.4) % width + 5*Math.sin(.7*t+i);
        const y = 590 + i * 67 % 302 + 1.2*Math.sin(t + .53*i);
        const a = .5 + .5*Math.sin(1.15*t + i*4.7);
        ctx.strokeStyle = 'rgba(195,225,232,' + .15*a*a + ')';
        ctx.beginPath(); ctx.moveTo(x,y); ctx.quadraticCurveTo(x+5,y-.9,x+8+14*a,y+.2); ctx.stroke();
      }
      if (lamp) {
        for (let i = 0; i < 19; i++) {
          const x = 1464 + 12*Math.sin(t*1.42 + 1.1*i);
          ctx.fillStyle = 'rgba(255,207,129,' + .25*(1-i/19) + ')';
          ctx.fillRect(x,579+4.7*i,21+10*Math.sin(i+t),1.8);
        }
      }
      for (let i = 0; i < active.length; i++) {
        const { x, y, strength } = active[i], age = packed[i*4+2];
        const r = (202-44*age)*age;
        for (let k = 0; k < 7; k++) {
          const a = .9*k + t*.2;
          const glitter=.5+.5*Math.sin(2.63*k+t*3);
          const squash=Math.max(.17,Math.min(.35,.16+(y-575)*.0006));
          const radius=Math.max(1,r+2*Math.sin(k+t));
          const end=a+.14+.33*glitter;
          ctx.strokeStyle = 'rgba(212,233,238,' + .33*(1-age)*strength*(.2+.8*glitter) + ')';
          ctx.beginPath(); ctx.ellipse(x,y,radius,squash*radius,0,a,end); ctx.stroke();
          if(!lowPower) {
            const inner=Math.max(1,radius-7-9*age);
            ctx.strokeStyle='rgba(4,32,40,' + .25*(1-age)*strength*glitter + ')';
            ctx.beginPath(); ctx.ellipse(x,y,inner,squash*inner,0,a,end); ctx.stroke();
          }
        }
      }
      ctx.restore();
    }
    return { reset, tap, nudge, frame, bind, draw };
  }
  host.PsycheLake = { create, fragment, boatArt };
})(globalThis);
