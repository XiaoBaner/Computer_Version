import { locateIllustrationFace } from './illustration-landmarks.mjs';
import { calibrationError, upperBodyBounds } from './illustration-geometry.mjs';
import { articulate, createLipTransition, playbackStopped } from './articulation.mjs';
import { createPerformance } from './face-performance.mjs';
// Optional, operator-installed Cubism 3/4 model. No third-party scripts, model
// data or network fallbacks are shipped with this adapter. PixiJS 6.x and
// pixi-live2d-display 0.4.0 (cubism4 bundle) must match the installed Core.
const ROOT = '/web/avatar-preview/v4/cubism-local/';
const MODEL = 'model/model.model3.json';
const SCRIPTS = ['live2dcubismcore.min.js', 'pixi.min.js', 'cubism4.min.js'];
const local = name => new URL(ROOT + name, location.origin).href;
const clamp = (v, lo, hi, fallback = 0) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
const request = (name, method) => fetch(local(name), {
  method, mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(5000),
});

export async function hasCubismAssets() {
  try {
    const files = await Promise.all([...SCRIPTS, MODEL].map(name => request(name, 'HEAD')));
    return files.every(file => file.ok && !/text\/html/i.test(file.headers.get('content-type')));
  } catch { return false; }
}

let loading;
function loadScript(file) {
  return new Promise((resolve, reject) => {
    const tag = document.createElement('script');
    function failed() {
      clearTimeout(timer);
      tag.remove();
      reject(new Error('本机 Live2D 组件加载失败：' + file));
    }
    const timer = setTimeout(failed, 10000);
    tag.onload = () => { clearTimeout(timer); resolve(); };
    tag.onerror = failed;
    tag.src = local(file);
    document.head.appendChild(tag);
  });
}

async function loadRuntime() {
  if (!globalThis.Live2DCubismCore) await loadScript(SCRIPTS[0]);
  if (!globalThis.PIXI) await loadScript(SCRIPTS[1]);
  const pixi = globalThis.PIXI;
  if (!globalThis.Live2DCubismCore || !pixi?.VERSION?.startsWith('6.')) {
    throw new Error('请检查本机 Cubism Core 与 PixiJS 6。');
  }
  if (!pixi.live2d?.Live2DModel) await loadScript(SCRIPTS[2]);
  if (!pixi.live2d?.Live2DModel) throw new Error('本机缺少 Cubism 4 渲染组件。');
  return pixi;
}

function asset(value, extension) {
  if (typeof value !== 'string' || !value.endsWith(extension) ||
      /[:%?#\\\x00-\x1f]/.test(value) || value.split('/').some(part => !part || part.trim() === '..')) {
    throw new Error('模型仅支持本机目录内的 ' + extension + ' 文件。');
  }
  return value;
}

// Pass a new settings object, never the raw manifest or its URL. FileReferences
// outside this allowlist (notably Motions[].Sound) never reach the loader.
function settingsFor(json) {
  const refs = json?.FileReferences;
  if (!Array.isArray(refs?.Textures) || !refs.Textures.length || refs.Textures.length > 16) {
    throw new Error('本机 Live2D 模型缺少有效纹理。');
  }
  const files = { Moc: asset(refs.Moc, '.moc3'), Textures: refs.Textures.map(p => asset(p, '.png')) };
  if (refs.Physics) files.Physics = asset(refs.Physics, '.physics3.json');
  if (refs.Pose) files.Pose = asset(refs.Pose, '.pose3.json');
  const Groups = ['EyeBlink', 'LipSync'].map(Name => {
    const ids = json.Groups?.find(g => g?.Name === Name && g.Target === 'Parameter')?.Ids;
    const defaults = Name === 'LipSync' ? ['ParamMouthOpenY'] : ['ParamEyeLOpen', 'ParamEyeROpen'];
    return { Target: 'Parameter', Name, Ids: Array.isArray(ids) && ids.length ? ids : defaults };
  });
  return { url: local(MODEL), Version: 3, FileReferences: files, Groups };
}

// The core restores saved values after each update. Apply the dialogue pose
// *after* physics and automatic blink, immediately before coreModel.update().
function bindPose(internal, groups) {
  const core = internal.coreModel;
  const ids = new Set(core.getModel().parameters.ids);
  const [eyes, lips] = groups.map(group => group.Ids.filter(id => ids.has(id)));
  if (!lips.length || !eyes.length) throw new Error('请检查模型的 LipSync 与 EyeBlink 参数。');
  const set = (id, value) => { if (ids.has(id)) core.setParameterValueById(id, value); };
  let pose = {}, open = 0, lid = 1, smile = 0, brow = 0, shape = articulate(), head;
  let gx = 0, gy = 0, standalone = createPerformance(), transition = createLipTransition();
  function apply() {
    for (const id of eyes) set(id, lid);
    for (const id of lips) set(id, open);
    const form = -.52*shape.round + .17*clamp((shape.width-1)*24,0,1);
    const press = shape.shape === 'pressed';
    set('ParamMouthForm', clamp(press ? smile*.28-.14 : smile + form * open,-1,1));
    set('ParamJawOpen', open ? clamp(pose.jawLevel,0,1,open) : 0);
    // Cubism takes degrees, +Y looks up. The shared pose uses radians and
    // image coordinates. Replace the library's large automatic focus sweep
    // rather than adding an independent bob on top of it.
    const degrees = 180/Math.PI;
    const yaw = clamp((head?.yaw || 0)*degrees, -7,7);
    const pitch = head?.pitch ? clamp(-head.pitch*degrees, -7,7) : 0;
    const roll = clamp((head?.roll || 0)*degrees, -4,4);
    set('ParamAngleX', yaw);
    set('ParamAngleY', pitch);
    set('ParamAngleZ', roll);
    set('ParamBodyAngleX', yaw*.20);
    set('ParamBodyAngleZ', roll*.21);
    set('ParamBreath', clamp(head?.breath,0,1));
    set('ParamEyeBallX', gx);
    set('ParamEyeBallY', gy);
    for (const side of ['L', 'R']) {
      set('ParamBrow' + side + 'Y', brow + (side==='R' ? .32*(pose.affect?.asym || 0) : 0));
      set('ParamBrow' + side + 'Angle', -.35*(pose.affect?.knit || 0));
      set('ParamEye' + side + 'Smile', Math.max(0, smile) * .6);
    }
  }
  internal.on('beforeModelUpdate', apply);
  return {
    update(next, amount, dt, now) {
      pose = next;
      shape = transition(articulate(pose, amount), now);
      // Preserve calibrated wide vowels. Models with no mouth form axis
      // carry the rounding into the aperture, following coarticulation.
      const level = clamp(amount,0,1);
      const aperture = shape.shape === 'slightly_open' ? Math.min(shape.gap,level) : level;
      const closure = ids.has('ParamMouthForm') ? 1 : 1-.30*shape.round;
      open = shape.gap ? aperture*closure : 0;
      const gain = 1 - Math.exp(-dt / 115);
      const concern = pose.expression === 'concern';
      smile += ((pose.expression === 'relief' ? .48 : concern ? -.32 : .05) - smile) * gain;
      brow += ((pose.expression === 'thoughtful' ? -.18 :
        ['attentive', 'clarify'].includes(pose.expression) ? .28 : concern ? .14 : 0) - brow) * gain;
      if (pose.affect) {
        smile = pose.affect.smile*.48;
        brow = pose.affect.brow*.55 + pose.affect.accent*.26;
      }
      const frame = pose.posture ? pose : standalone({...pose, mouthLevel:amount}, now);
      lid = clamp(pose.eyeOpen ?? frame.eyeOpen,0,1,
        pose.eyelid === 'closed' ? 0 : pose.eyelid === 'half' ? .48 : 1);
      const still = playbackStopped(pose) || pose.motionLevel === 'off' || pose.motionLevel === 'reduce'
        || pose.natural === false;
      head = still ? null : frame.posture;
      gx = still ? 0 : clamp(pose.gazeX ?? frame.gazeX, -1, 1);
      gy = still ? 0 : -clamp(pose.gazeY ?? frame.gazeY, -1, 1);
      internal.focusController.focus(gx, gy, still);
    },
    pause() { standalone = createPerformance(); transition = createLipTransition(); smile = brow = 0; },
    dispose() { internal.off('beforeModelUpdate', apply); },
  };
}

// Camera calibration is a one-time offscreen pass. Read the fitted model
// region only, without the renderer's letterbox. Never reframe during speech.
export function modelCamera(pixels) {
  const hit = locateIllustrationFace(pixels);
  if (!hit || calibrationError(hit.anchors,pixels.width,pixels.height)) return null;
  const {width,height}=pixels;
  const box=upperBodyBounds(width,height,hit.anchors);
  return {centerX:(hit.anchors.leftEye.x+hit.anchors.rightEye.x)/2,
    top:box.top/height, visibleHeight:box.height/height};
}
// A clothing motif is a poor landmark. During installation, move one model
// parameter at a time offscreen and locate the meshes that actually deform.
// Positions are Cubism units about the model origin, with Y pointing upwards.
export function rigCamera(core, groups, pixels) {
  const raw = core?.getModel?.(), meta = raw?.canvasinfo, params = raw?.parameters;
  const meshes = raw?.drawables;
  if (!meta || !meshes?.vertexPositions || !params?.values || !core.update) return null;
  const {CanvasWidth:w, CanvasHeight:h, CanvasOriginX:ox, CanvasOriginY:oy, PixelsPerUnit:ppu} = meta;
  if (!(w > 0 && h > 0 && ppu > 0 && Number.isFinite(ox+oy))) return null;
  const [eyes, lips] = groups.map(g => g.Ids.map(id => params.ids.indexOf(id)).filter(i => i >= 0));
  if (eyes.length < 2 || !lips.length) return null;

  function probe(id) {
    const original = params.values[id];
    let sx = 0, sy = 0, mass = 0;
    try {
      params.values[id] = params.minimumValues?.[id] ?? 0;
      core.update();
      const rest = meshes.vertexPositions.map(v => v.slice());
      const opacity = meshes.opacities.slice();
      params.values[id] = params.maximumValues?.[id] ?? 1;
      core.update();
      meshes.vertexPositions.forEach((vertices, j) => {
        const prev = rest[j];
        let left=Infinity, right=-Infinity, bottom=Infinity, top=-Infinity, delta=0;
        for (let i=0;i<vertices.length;i+=2) {
          const x=vertices[i], y=vertices[i+1];
          left=Math.min(left,x); right=Math.max(right,x);
          bottom=Math.min(bottom,y); top=Math.max(top,y);
          delta=Math.max(delta,Math.abs(x-prev[i])+Math.abs(y-prev[i+1]));
        }
        // Ignore head-wide deformation, invisible meshes and float jitter.
        const extent=right-left;
        if (!(extent>0) || extent*ppu>w*.29 || (top-bottom)*ppu>h*.18) return;
        const response=delta*Math.max(opacity[j],meshes.opacities[j])
          + extent*.18*Math.abs(opacity[j]-meshes.opacities[j]);
        if (response*ppu < .2) return;
        const weight=response*extent;
        sx+=(ox+ppu*(left+right)/2)*weight;
        sy+=(oy-ppu*(top+bottom)/2)*weight;
        mass+=weight;
      });
    } finally {
      params.values[id]=original;
      core.update();
    }
    return mass ? {x:sx/mass, y:sy/mass} : null;
  }

  const a=probe(eyes[0]), b=probe(eyes[1]), mouth=probe(lips[0]);
  if (!a || !b || !mouth) return null;
  const span=Math.abs(b.x-a.x), middle=(a.x+b.x)/2, y=(a.y+b.y)/2, gap=mouth.y-y;
  if (span<w*.018 || span>w*.45 || Math.abs(a.y-b.y)>span*.4 ||
      gap<span*.19 || gap>span*1.55 || Math.abs(mouth.x-middle)>span*.58 ||
      middle<0 || middle>w || y<0 || mouth.y>h) return null;
  // Reserve hair and hat clearance using opaque rows in the neutral render.
  let crown=Math.max(0,y-2.06*span);
  if (pixels?.data) {
    const {width:pw,height:ph,data}=pixels;
    const left=Math.max(0,Math.floor((middle-span)*pw/w));
    const right=Math.min(pw,Math.ceil((middle+span)*pw/w));
    for (let row=Math.floor(Math.max(0,y-3*span)*ph/h);row<y*ph/h;row++) {
      let count=0;
      for (let x=left;x<right;x++) if (data[4*(row*pw+x)+3]>64) count++;
      if (count>=(right-left)*.07) { crown=row*h/ph; break; }
    }
  }
  const top=Math.max(-.04*h, Math.min(y-1.4*span,crown-.28*span));
  const bottom=y+4.95*span+.36*gap;
  return {centerX:middle/w, top:top/h, visibleHeight:clamp((bottom-top)/h,.18,.81)};
}
function measureModel(renderer, model, width, height, groups) {
  if (typeof document==='undefined') return null;
  const {width:w,height:h}=model.internalModel;
  const fit=Math.min(width/w,height/h);
  const probe=document.createElement('canvas');
  probe.width=Math.max(1,Math.round(w*fit*.72));
  probe.height=Math.max(1,Math.round(h*fit*.72));
  try {
    const context=probe.getContext('2d',{willReadFrequently:true});
    if (!context) return null;
    model.scale.set(fit);
    model.position.set(0,0);
    model.update(16);
    renderer.render(model);
    context.drawImage(renderer.view,0,0,w*fit,h*fit,0,0,probe.width,probe.height);
    const frame=context.getImageData(0,0,probe.width,probe.height);
    return rigCamera(model.internalModel.coreModel,groups,frame) || modelCamera(frame);
  } finally { probe.width=probe.height=1; }
}

export async function createCubismPortrait() {
  const response = await request(MODEL, 'GET');
  if (!response.ok) throw new Error('尚未安装本机 Live2D 模型。');
  const json = await response.json();
  const settings = settingsFor(json);
  let camera = json.PsycheCamera;
  const pixi = await (loading ??= loadRuntime().catch(error => { loading = null; throw error; }));
  const width = 1086, height = 1448;
  const renderer = new pixi.Renderer({ width, height, resolution: 1, backgroundAlpha: 0,
    antialias: true, clearBeforeRender: true });
  let model, driver, onError, failure, last, disposed = false, distance = 72;
  function lost() {
    if (disposed) return;
    failure = new Error('Live2D 绘图上下文已中断，请重新选择形象。');
    onError?.(failure);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    onError = null;
    renderer.view.removeEventListener('webglcontextlost', lost);
    driver?.dispose();
    try { model?.destroy({ children: true, texture: true, baseTexture: true }); }
    finally { renderer.destroy(true); }
  }
  try {
    if (renderer.plugins?.interaction) renderer.plugins.interaction.useSystemTicker = false;
    renderer.view.addEventListener('webglcontextlost', lost);
    model = await pixi.live2d.Live2DModel.from(settings, {
      autoUpdate: false, autoInteract: false, motionPreload: 'NONE',
    });
    driver = bindPose(model.internalModel, settings.Groups);
    camera ??= measureModel(renderer,model,width,height,settings.Groups) || {};
    if (failure) throw failure;
  } catch (error) {
    dispose();
    throw error;
  }
  const center = clamp(camera.centerX, 0, 1, .5);
  const top = clamp(camera.top, -.15, .7);
  const visible = clamp(camera.visibleHeight, .18, .95, .54);
  function draw(ctx, pose = {}, amount = 0) {
    if (disposed) return;
    if (failure) throw failure;
    const now = Number.isFinite(pose.now) ? pose.now : performance.now();
    const dt = last == null ? 16 : clamp(now - last, 1, 50);
    last = now;
    const { width: w, height: h } = model.internalModel;
    // Hold the crown in place when zooming in. Never default to a full-body shot.
    const span = clamp(visible * (1 + (72 - distance) * .002), .15, visible < .8 ? Math.min(.8, visible*1.09) : .95);
    const scale = height / (h * span);
    model.scale.set(scale);
    model.position.set(width / 2 - center * w * scale, -top * h * scale);
    driver.update(pose, amount, dt, now);
    model.update(pose.motionLevel === 'off' ? .01 : pose.motionLevel === 'reduce' ? dt * .35 : dt);
    renderer.render(model);
    const cw = ctx.canvas.width, ch = ctx.canvas.height;
    const fit = Math.min(cw / width, ch / height);
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(renderer.view, (cw - width * fit) / 2, (ch - height * fit) / 2, width * fit, height * fit);
  }
  return {
    width, height, draw, dispose,
    camera: Object.freeze({centerX:center,top,visibleHeight:visible}),
    thumbnail(ctx) { draw(ctx, { motionLevel: 'off', mouth: 'closed' }); },
    renderPreview(ctx, pose, amount) { draw(ctx, pose, amount); return !disposed; },
    zoom(value) { distance = clamp(value, 0, 100, 72); },
    pause() { last = undefined; driver.pause(); },
    isDisposed: () => disposed,
    getRenderError: () => failure || null,
    setErrorHandler(handler) { onError = handler; if (failure) onError?.(failure); },
  };
}
