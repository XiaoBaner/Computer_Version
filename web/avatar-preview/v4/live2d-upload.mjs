// Painting is isolated from calibration. Points always refer to the source,
// and only the waist-up crop and mapped landmarks are persisted.
import { locateIllustrationFace } from './illustration-landmarks.mjs';
import { illustrationMatte } from './illustration-matte.mjs';
import { calibrationError, portraitRect, upperBodyBounds } from './illustration-geometry.mjs';
import { createPerformance, previewExpression } from './face-performance.mjs';
import { previewSpeech } from './articulation.mjs';
import {
  createLive2DRig, normalizeLive2DAnchors, fitLive2DRect,
  applyMaskToImageData, live2dImageDataUrl, DEFAULT_LIVE2D_ANCHORS,
} from './live2d.mjs';

export const LIVE2D_MAX_BYTES = 8 * 1024 * 1024;
export const LIVE2D_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
export const LIVE2D_MAX_SIDE = 1600;

const PREVIEW_BACKDROPS = Object.freeze({
  checker: {
    backgroundColor: '#f6f4ec',
    backgroundImage: 'linear-gradient(45deg, #d7d2c5 25%, transparent 25%), linear-gradient(-45deg, #d7d2c5 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #d7d2c5 75%), linear-gradient(-45deg, transparent 75%, #d7d2c5 75%)',
    backgroundSize: '20px 20px',
    backgroundPosition: '0 0, 0 10px, 10px -10px, -10px 0',
  },
  light: { backgroundColor: '#f4f1e8', backgroundImage: 'none', backgroundSize: 'auto', backgroundPosition: '0 0' },
  dark: { backgroundColor: '#1e2622', backgroundImage: 'none', backgroundSize: 'auto', backgroundPosition: '0 0' },
});

const ANCHOR_META = Object.freeze({
  leftEye: { label: '左眼', color: '#3d86c6' },
  rightEye: { label: '右眼', color: '#3d86c6' },
  mouth: { label: '嘴部', color: '#c97535' },
});

export function validateLive2DFile(file) {
  if (!file) return { ok: false, code: 'missing_file', message: '请选择一张 2D 角色图片。' };
  if (!LIVE2D_TYPES.includes(file.type)) {
    return { ok: false, code: 'unsupported_type', message: '请选择 PNG、JPG 或 WebP 图片。' };
  }
  if (!(Number(file.size) > 0)) return { ok: false, code: 'empty_file', message: '图片文件为空，请重新选择。' };
  if (Number(file.size) > LIVE2D_MAX_BYTES) {
    return { ok: false, code: 'size_over_limit', message: '图片不能超过 8 MB，请压缩后重新选择。' };
  }
  return { ok: true, code: null, message: '' };
}

/** Cut out the character with the local MediaPipe SelfieSegmenter confidence mask. */
export async function cutoutWithSelfieSegmenter(source, { importVision } = {}) {
  const root = new URL('../forge/models/', import.meta.url);
  let segmenter = null;
  let result = null;
  try {
    const vision = importVision ? await importVision(root) : await import('../forge/models/vision_bundle.mjs');
    const files = await vision.FilesetResolver.forVisionTasks(new URL('wasm', root).href);
    segmenter = await vision.ImageSegmenter.createFromOptions(files, {
      baseOptions: { modelAssetPath: new URL('selfie_segmenter.tflite', root).href, delegate: 'CPU' },
      outputConfidenceMasks: true,
      outputCategoryMask: false,
    });
    result = segmenter.segment(source);
    const mask = result?.confidenceMasks?.[0];
    if (!mask) return { ok: false, reason: 'mask_missing' };
    const floats = mask.getAsFloat32Array();
    const ctx = source.getContext('2d', { willReadFrequently: true });
    const frame = ctx.getImageData(0, 0, source.width, source.height);
    const stats = applyMaskToImageData(frame.data, source.width, source.height, floats, mask.width, mask.height);
    if (!stats.ok) return { ok: false, reason: stats.reason || 'mask_invalid', stats };
    if (!(stats.opaqueRatio >= 0.015)) return { ok: false, reason: 'cutout_empty', stats };
    const out = document.createElement('canvas');
    out.width = source.width;
    out.height = source.height;
    out.getContext('2d').putImageData(frame, 0, 0);
    return { ok: true, canvas: out, stats, reason: null };
  } catch (error) {
    return { ok: false, reason: String(error?.message || error), error: true };
  } finally {
    try { result?.close?.(); } catch (error) {}
    try { segmenter?.close?.(); } catch (error) {}
  }
}

export function bindLive2DUpload({ trigger, apply, onNotice, importVision } = {}) {
  if (!trigger) return null;
  trigger.addEventListener('click', open);
  let dialog = null;
  let refs = null;
  let state = null;
  let opening = false;

  function build() {
    if (dialog) return;
    dialog = document.createElement('dialog');
    dialog.id = 'live2d-wizard';
    dialog.className = 'photo-wizard live2d-wizard';
    dialog.setAttribute('aria-labelledby', 'lw-title');
    dialog.innerHTML = `
      <div class="pw-head">
        <div><h2 id="lw-title">动态立绘</h2><p class="pw-sub">智能半身取景 · 表情与口型 · 仅在本机处理</p></div>
        <button type="button" class="pw-close" data-lw-close aria-label="关闭 动态立绘">×</button>
      </div>
      <div class="pw-body">
        <div class="pw-preview">
          <canvas id="lw-canvas" width="840" height="1040" aria-label="动态立绘预览"></canvas>
          <div class="pw-drop" data-lw-drop>
            <p>拖入或选择一张 2D 角色图片</p>
            <button type="button" data-lw-pick>选择图片</button>
            <input type="file" accept="image/png,image/jpeg,image/webp" hidden data-lw-input>
            <small>PNG / JPG / WebP · 最大 8 MB · 二次元立绘也可用</small>
          </div>
        </div>
        <div class="pw-panel">
          <section data-lw-panel="pick">
            <h3>让立绘加入对话</h3>
            <p class="pw-note" data-lw-models role="status">选一张正面、眼睛清晰的单人立绘，自动找脸并保留半身。</p>
            <p class="pw-note" data-lw-file-note>尚未选择图片</p>
            <div class="pw-preview-controls" data-lw-controls hidden>
              <div class="pw-seg" role="group" aria-label="查看立绘">
                <button type="button" data-lw-mode="chat" aria-pressed="true">对话半身</button>
                <button type="button" data-lw-mode="face" aria-pressed="false">面部特写</button>
                <button type="button" data-lw-mode="edit" aria-pressed="false">校准五官</button>
              </div>
              <div class="pw-seg" role="group" aria-label="口型演示" data-lw-poses>
                <button type="button" data-lw-pose="auto" aria-pressed="true">模拟说话</button>
                <button type="button" data-lw-pose="closed">闭唇</button>
                <button type="button" data-lw-pose="slightly_open">轻启</button>
                <button type="button" data-lw-pose="round">圆唇</button>
                <button type="button" data-lw-pose="wide">宽口</button>
                <button type="button" data-lw-pose="blink">眨眼</button>
              </div>
              <p class="pw-note" data-lw-anchor-note></p>
              <div class="pw-seg" role="group" aria-label="背景">
                <button type="button" data-lw-bg="checker" aria-pressed="true">透明</button>
                <button type="button" data-lw-bg="light" aria-pressed="false">浅色</button>
                <button type="button" data-lw-bg="dark" aria-pressed="false">深色</button>
                <button type="button" data-lw-again>重新定位</button>
              </div>
            </div>
            <label class="pw-consent"><input type="checkbox" data-lw-cutout checked> 智能去背 · 优先保留透明边缘</label>
            <label class="pw-consent"><input type="checkbox" data-lw-consent> 我已获图片使用授权，允许在本机保存半身立绘</label>
            <p class="pw-status" data-lw-status role="status"></p>
            <div class="pw-actions">
              <button type="button" data-lw-pick>选择图片</button>
              <button type="button" class="primary" data-lw-apply disabled>确认使用</button>
              <button type="button" data-lw-cancel>取消</button>
            </div>
          </section>
        </div>
      </div>`;
    document.body.append(dialog);
    const canvas = dialog.querySelector('#lw-canvas');
    const ctx = canvas.getContext('2d');
    refs = {
      canvas, ctx,
      drop: dialog.querySelector('[data-lw-drop]'),
      input: dialog.querySelector('[data-lw-input]'),
      fileNote: dialog.querySelector('[data-lw-file-note]'),
      models: dialog.querySelector('[data-lw-models]'),
      status: dialog.querySelector('[data-lw-status]'),
      cutout: dialog.querySelector('[data-lw-cutout]'),
      consent: dialog.querySelector('[data-lw-consent]'),
      controls: dialog.querySelector('[data-lw-controls]'),
      anchorNote: dialog.querySelector('[data-lw-anchor-note]'),
      apply: dialog.querySelector('[data-lw-apply]'),
      bgButtons: [...dialog.querySelectorAll('[data-lw-bg]')],
      panels: Object.fromEntries([...dialog.querySelectorAll('[data-lw-panel]')].map((p) => [p.dataset.lwPanel, p])),
    };
    dialog.querySelectorAll('[data-lw-close],[data-lw-cancel]').forEach((b) => b.addEventListener('click', cancel));
    dialog.querySelectorAll('[data-lw-pick]').forEach((b) => b.addEventListener('click', () => refs.input.click()));
    refs.input.addEventListener('change', () => {
      const file = refs.input.files?.[0];
      refs.input.value = '';
      pickFile(file);
    });
    refs.consent.addEventListener('change', updateApplyGate);
    refs.modeButtons = [...dialog.querySelectorAll('[data-lw-mode]')];
    refs.poseButtons = [...dialog.querySelectorAll('[data-lw-pose]')];
    for (const button of refs.modeButtons) button.onclick = () => {
      if (!state?.rig || state.busy) return;
      if (button.dataset.lwMode !== 'edit' && issue()) return;
      changeMode(button.dataset.lwMode);
    };
    for (const button of refs.poseButtons) button.onclick = () => {
      if (!state?.rig || state.busy) return;
      state.pose = button.dataset.lwPose;
      drawPreviewFrame(performance.now());
      for (const el of refs.poseButtons) el.setAttribute('aria-pressed', String(el===button));
    };
    dialog.querySelector('[data-lw-again]').onclick = () => {
      if (!state?.rig || state.busy) return;
      state.manual = true;
      state.placed = 0;
      changeMode('edit');
    };
    refs.cutout.addEventListener('change', () => {
      if (!state?.sourceCanvas || state.busy) return;
      const task = state;
      const gen = ++state.job;
      try { task.rig?.dispose?.(); } catch (error) {}
      task.rig = null;
      refs.apply.disabled = true;
      processImage(task, gen).catch(() => {
        if (task===state && gen===task.job) failPick('图像处理失败，请重新选择图片。','image_failed');
      });
    });
    refs.apply.addEventListener('click', confirmUse);
    refs.bgButtons.forEach((b) => b.addEventListener('click', () => setPreviewBackdrop(b.dataset.lwBg)));
    refs.drop.addEventListener('dragover', (event) => { event.preventDefault(); refs.drop.classList.add('drag'); });
    refs.drop.addEventListener('dragleave', () => refs.drop.classList.remove('drag'));
    refs.drop.addEventListener('drop', (event) => {
      event.preventDefault(); refs.drop.classList.remove('drag');
      pickFile(event.dataTransfer?.files?.[0]);
    });
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); cancel(); });
    bindAnchors();
  }

  function setPreviewBackdrop(name) {
    if (!refs || !state) return;
    const key = PREVIEW_BACKDROPS[name] ? name : 'checker';
    state.previewBg = key;
    const style = PREVIEW_BACKDROPS[key];
    refs.canvas.style.backgroundColor = style.backgroundColor;
    refs.canvas.style.backgroundImage = style.backgroundImage;
    refs.canvas.style.backgroundSize = style.backgroundSize;
    refs.canvas.style.backgroundPosition = style.backgroundPosition;
    refs.canvas.dataset.previewBg = key;
    for (const b of refs.bgButtons) b.setAttribute('aria-pressed', String(b.dataset.lwBg === key));
  }

  const keys = Object.keys(ANCHOR_META);
  function issue() {
    if (!state?.outputCanvas) return '请先选择图片。';
    if (state.placed < 3) return '请依次点选画面中的左眼、右眼和嘴部。下一步 · ' + ANCHOR_META[keys[state.placed]].label;
    return calibrationError(state.anchors, state.outputCanvas.width, state.outputCanvas.height);
  }

  function updateApplyGate() {
    if (!refs || !state) return;
    const reason = issue();
    refs.apply.disabled = !(state.rig && !state.busy && !state.dragging && refs.consent.checked && !reason);
    if (!state.rig || state.busy) return;
    for (const b of refs.modeButtons) b.disabled = b.dataset.lwMode !== 'edit' && !!reason;
    refs.status.dataset.error = String(!!reason);
    refs.status.textContent = reason || (state.mode === 'edit' ? '拖动空心环微调。切回对话半身查看效果。' :
      refs.consent.checked ? '将仅保存半身区域，可随时在本机档案中删除。' : '请确认五官位置及图片授权。');
  }

  function changeMode(mode) {
    state.mode = mode;
    state.dragging = null;
    refs.canvas.dataset.mode = mode;
    for (const b of refs.modeButtons) b.setAttribute('aria-pressed', String(b.dataset.lwMode === mode));
    for (const b of refs.poseButtons) b.setAttribute('aria-pressed', String(b.dataset.lwPose === state.pose));
    dialog.querySelector('[data-lw-poses]').hidden = mode === 'edit';
    refs.anchorNote.textContent = mode === 'edit' ? '蓝环对应双眼，橙环对应双唇。定位时已暂停动作。'
      : '预览只演示动作。聊天时口型跟随实际播放的语音。';
    if (mode === 'edit') {
      // Freeze the transform, otherwise every drag would also move the camera.
      const {width:w,height:h} = state.outputCanvas;
      const {width:cw,height:ch} = refs.canvas;
      state.fit = state.placed === 3 && !issue()
        ? portraitRect(cw,ch,w,h,state.anchors,72,true)
        : { ...fitLive2DRect(cw,ch,w,h), y:0 };
    }
    updateApplyGate();
    drawPreviewFrame(performance.now());
  }

  function stopPreviewLoop() {
    if (!state) return;
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
  }

  function drawPreviewFrame(now) {
    if (!refs || !state?.rig || !state.outputCanvas) return;
    const {canvas,ctx:c} = refs;
    if (state.mode === 'edit') {
      const rect = state.fit;
      c.clearRect(0,0,canvas.width,canvas.height);
      c.drawImage(state.outputCanvas,rect.x,rect.y,rect.w,rect.h);
      for (const key of keys.slice(0,state.placed)) {
        const a = state.anchors[key];
        c.beginPath();
        c.arc(rect.x + a.x*rect.w,rect.y+a.y*rect.h,16,0,2*Math.PI);
        c.lineWidth=6; c.strokeStyle='#fff'; c.stroke();
        c.lineWidth=3; c.strokeStyle=ANCHOR_META[key].color; c.stroke();
      }
      return;
    }
    const t = (now-state.start)/1000;
    const phase = t%3.7;
    const auto = state.pose === 'auto';
    const blink = phase<.065 ? 'closed' : phase<.13 || phase>3.65 ? 'half' : 'open';
    const lips = auto ? previewSpeech(Math.max(0,t*1000)) : {
      mouth:state.pose, mouthLevel:({slightly_open:.38,wide:.9,round:.71})[state.pose] || 0,
    };
    const pose = { ...lips, state:'speaking', expression:auto ? previewExpression(Math.max(0,t*1000)) : 'neutral',
      eyelid:auto ? blink : state.pose === 'blink' ? 'closed' : 'open',
      gazeX:auto ? Math.sin(t*.86)*.31 : 0, gazeY:0,
      motionLevel:auto && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'full' : 'off',
      blinkAge:auto ? phase*1000-1170 : undefined,
      now, detail:state.mode==='face', closeness: Number(document.getElementById('closeness')?.value ?? 72),
    };
    try {
      const draw = auto ? state.rig.draw : state.rig.renderPreview;
      draw(c,auto ? state.perform(pose,now) : pose,lips.mouthLevel);
    } catch { failPick('预览失败，请重新选择图片。','preview_failed'); }
  }

  function startPreviewLoop() {
    stopPreviewLoop();
    const task = state;
    const tick = now => {
      if (state !== task || !task?.rig || !dialog?.open) return;
      if (task.mode !== 'edit' && task.pose==='auto' && !document.hidden && now - (task.lastDraw || 0)>=30) {
        task.lastDraw=now;
        drawPreviewFrame(now);
      }
      if (task.rig) task.raf = requestAnimationFrame(tick);
    };
    if (task?.rig) task.raf = requestAnimationFrame(tick);
  }

  function resetState() {
    if (refs) delete refs.status.dataset.error;
    stopPreviewLoop();
    if (state?.rig) { try { state.rig.dispose(); } catch (error) {} }
    state = {
      job: 0, perform:createPerformance(), sourceCanvas: null, outputCanvas: null, rig: null,
      anchors: normalizeLive2DAnchors(DEFAULT_LIVE2D_ANCHORS),
      previewBg: 'checker', dragging: null, busy: false, raf: 0, fileName: '',
    };
    if (refs) {
      refs.drop.hidden = false;
      refs.controls.hidden = true;
      refs.apply.disabled = true;
      refs.apply.hidden = false;
      refs.cutout.checked = true;
      refs.cutout.disabled = false;
      refs.consent.checked = false;
      refs.fileNote.textContent = '尚未选择图片';
      refs.fileNote.dataset.error = 'false';
      refs.models.dataset.error = 'false';
      refs.status.textContent = '选择一张 2D 角色图片开始';
      refs.anchorNote.textContent = '自动定位后可选择「校准五官」微调。';
      refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
      setPreviewBackdrop('checker');
    }
  }

  async function open() {
    if (opening || (dialog && dialog.open)) return;
    opening = true;
    build();
    resetState();
    if (!dialog.open) dialog.showModal();
    opening = false;
    refs.models.textContent = '选一张正面、眼睛清晰的单人立绘，自动找脸并保留半身。';
  }

  function cancel() {
    if (state?.saving) return;
    stopPreviewLoop();
    if (state?.rig) { try { state.rig.dispose(); } catch (error) {} }
    state = null;
    if (refs) {
      try { refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height); } catch (error) {}
      refs.apply.disabled = true;
      refs.drop.hidden = false;
      refs.controls.hidden = true;
    }
    if (dialog?.open) dialog.close();
  }

  function failPick(message, code = 'invalid') {
    if (!refs || !state) return;
    state.job += 1;
    stopPreviewLoop();
    state.busy = false;
    refs.cutout.disabled = false;
    state.sourceCanvas = null;
    state.outputCanvas = null;
    try { state.rig?.dispose?.(); } catch (error) {}
    state.rig = null;
    refs.apply.disabled = true;
    refs.controls.hidden = true;
    refs.drop.hidden = false;
    refs.fileNote.textContent = message;
    refs.fileNote.dataset.error = 'true';
    refs.fileNote.dataset.code = code;
    refs.status.textContent = message;
    refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
  }

  async function processImage(task, gen) {
    if (!refs || !task?.sourceCanvas) return;
    task.busy = true;
    refs.apply.disabled = true;
    refs.cutout.disabled = true;
    refs.status.textContent = refs.cutout.checked ? '正在本地去除背景…' : '正在生成半身预览…';
    const source = task.sourceCanvas;
    let output = source;
    let suffix = '';
    let cutoutNotice = null;
    if (refs.cutout.checked) {
      const {width,height} = source;
      const rgba = source.getContext('2d').getImageData(0,0,width,height);
      const matte = illustrationMatte(rgba);
      if (matte) {
        output = document.createElement('canvas');
        output.width = width;
        output.height = height;
        rgba.data.set(matte.data);
        output.getContext('2d').putImageData(rgba,0,0);
        suffix = matte.method === 'alpha' ? ' · 保留原透明度' : ' · 已分离纯色背景';
      } else {
        const ready = await fetch('/ready',{cache:'no-store'}).then(r=>r.json()).catch(()=>null);
        if (state !== task || task.job !== gen) return;
        const result = ready?.components?.photo_avatar?.ready === true
          ? await cutoutWithSelfieSegmenter(source, { importVision }) : {ok:false,reason:'model_unavailable'};
        if (state !== task || task.job !== gen) return;
        if (result.ok && result.stats.opaqueRatio < .985) {
          output = result.canvas;
          suffix = ' · 已分离背景，请检查发梢';
        } else {
          suffix = ' · 已保留背景';
          cutoutNotice = {kind:'live2d-cutout-unavailable',reason:result.reason || 'mask_invalid'};
        }
      }
    } else {
      suffix = ' · 保留原背景';
    }
    let rig;
    try {
      rig = createLive2DRig({ canvas: output, anchors: task.anchors });
    } catch (error) {
      failPick('无法创建 动态立绘：' + String(error?.message || error), 'rig_failed');
      return;
    }
    if (state !== task || task.job !== gen) { try { rig.dispose(); } catch (error) {} return; }
    try { task.rig?.dispose?.(); } catch (error) {}
    task.rig = rig;
    task.outputCanvas = output;
    task.busy = false;
    refs.cutout.disabled = false;
    refs.drop.hidden = true;
    refs.controls.hidden = false;
    updateApplyGate();
    refs.fileNote.dataset.error = 'false';
    delete refs.fileNote.dataset.code;
    refs.fileNote.textContent = `已选择：${task.fileName}（${task.outputCanvas.width}×${task.outputCanvas.height}${suffix}）`;
    refs.models.textContent = cutoutNotice ? '未能可靠分离人物，已保留原背景。'
      : task.manual ? '请手动校准三个位置，确认后自动裁出半身。' : '已找到双眼和嘴部，镜头已对齐到半身。';
    task.start = performance.now();
    task.perform = createPerformance();
    changeMode(task.placed < 3 || issue() ? 'edit' : 'chat');
    startPreviewLoop();
  }

  async function pickFile(file) {
    const task = state;
    if (!task || task.saving) return;
    if (!file) return;
    const valid = validateLive2DFile(file);
    if (!valid.ok) { failPick(valid.message, valid.code); return; }
    stopPreviewLoop();
    const gen = ++task.job;
    task.busy = true;
    refs.controls.hidden = true;
    refs.apply.disabled = true;
    refs.cutout.disabled = true;
    refs.consent.checked = false;
    refs.fileNote.textContent = '正在读取图片…';
    refs.fileNote.dataset.error = 'false';
    refs.drop.hidden = true;
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch (error) {
      if (state === task && task.job === gen) failPick('无法解码这张图片，请选择 PNG、JPG 或 WebP 图片。', 'decode_failed');
      return;
    }
    if (state !== task || task.job !== gen) { try { bitmap?.close?.(); } catch (error) {} return; }
    const bw = Number(bitmap.width), bh = Number(bitmap.height);
    if (!(bw >= 64) || !(bh >= 64)) {
      try { bitmap.close?.(); } catch (error) {}
      failPick('图片尺寸太小，请选择至少 64×64 像素的图片。', 'dimensions_too_small');
      return;
    }
    const scale = Math.min(1, LIVE2D_MAX_SIDE / Math.max(bw, bh));
    const source = document.createElement('canvas');
    source.width = Math.max(1, Math.round(bw * scale));
    source.height = Math.max(1, Math.round(bh * scale));
    source.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0, source.width, source.height);
    try { bitmap.close?.(); } catch (error) {}
    if (state !== task || task.job !== gen) { source.width = source.height = 1; return; }
    try { task.rig?.dispose?.(); } catch (error) {}
    task.rig = null;
    task.sourceCanvas = source;
    task.outputCanvas = null;
    task.fileName = file.name || 'character.png';
    const pixels = source.getContext('2d').getImageData(0,0,source.width,source.height);
    const hit = locateIllustrationFace(pixels);
    task.manual = !hit || !!calibrationError(hit.anchors,source.width,source.height);
    task.placed = task.manual ? 0 : 3;
    task.pose = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'closed' : 'auto';
    task.anchors = normalizeLive2DAnchors(hit?.anchors ?? DEFAULT_LIVE2D_ANCHORS);
    try { await processImage(task, gen); }
    catch {
      if (task===state && gen===task.job) failPick('图像处理失败，请重新选择图片。','image_failed');
    }
  }

  function anchorPoint(event) {
    const rect = refs.canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / Math.max(1, rect.width) * refs.canvas.width,
      y: (event.clientY - rect.top) / Math.max(1, rect.height) * refs.canvas.height,
    };
  }

  function bindAnchors() {
    const point = event => {
      const {x,y}=anchorPoint(event);
      const fit = state.fit;
      return { x:(x-fit.x)/fit.w, y:(y-fit.y)/fit.h };
    };
    const place = (key, p) => {
      state.anchors = normalizeLive2DAnchors({...state.anchors, [key]:p});
      state.manual = true;
      drawPreviewFrame(performance.now());
      updateApplyGate();
    };
    refs.canvas.addEventListener('pointerdown', event => {
      if (!state?.rig || state.busy || state.mode !== 'edit' || !event.isPrimary) return;
      const p = point(event);
      if (p.x<0 || p.x>1 || p.y<0 || p.y>1) return;
      if (state.placed < 3) {
        place(keys[state.placed++], p);
        if (state.placed === 3 && !issue()) {
          state.rig.setAnchors(state.anchors);
          changeMode('edit');
        }
        return;
      }
      const distance = k => Math.hypot((p.x-state.anchors[k].x)*state.fit.w,(p.y-state.anchors[k].y)*state.fit.h);
      const closest = [...keys].sort((a,b)=>distance(a)-distance(b))[0];
      if (distance(closest)>48) return;
      state.dragging=closest;
      refs.canvas.setPointerCapture(event.pointerId);
      updateApplyGate();
      event.preventDefault();
    });
    refs.canvas.addEventListener('pointermove', event => {
      if (!state?.dragging || !event.isPrimary || state.mode!=='edit') return;
      place(state.dragging, point(event));
      event.preventDefault();
    });
    const end = () => {
      if (!state?.dragging) return;
      state.dragging=null;
      if (!issue()) state.rig.setAnchors(state.anchors);
      updateApplyGate();
    };
    for (const name of ['pointerup','pointercancel','lostpointercapture']) refs.canvas.addEventListener(name,end);
  }

  async function confirmUse() {
    const task = state;
    if (!task?.rig || task.busy) return;
    if (!refs?.consent.checked) {
      refs.status.textContent = '请先勾选授权确认，再点击“确认使用”。';
      updateApplyGate();
      return;
    }
    if (issue() || task.dragging) { updateApplyGate(); return; }
    task.busy = true;
    task.saving = true;
    refs.apply.disabled = true;
    refs.cutout.disabled = true;
    stopPreviewLoop();
    let candidate;
    try {
      const im = task.outputCanvas;
      const box = upperBodyBounds(im.width,im.height,task.anchors);
      const upper = document.createElement('canvas');
      upper.width = box.width;
      upper.height = box.height;
      upper.getContext('2d').drawImage(im,-box.left,-box.top);
      const png = live2dImageDataUrl(upper);
      if (!png) throw new Error('无法保存半身立绘');
      candidate = createLive2DRig({canvas:upper, anchors:box.anchors, transparentAsset:png,
        detection:{manual:task.manual, checks:{upperBody:true}, issues:[]}});
      const result = await apply?.(candidate, { persist:true });
      if (!result?.applied) throw new Error(result?.message || '应用立绘失败');
      task.rig.dispose();
      task.rig = null;
      task.outputCanvas = null;
      state = null;
      onNotice?.({ kind: 'live2d-applied', saved: result?.saved === true });
      if (dialog?.open) dialog.close();
    } catch (error) {
      candidate?.dispose();
      task.busy = false;
      task.saving = false;
      if (refs) {
        refs.cutout.disabled = false;
        updateApplyGate();
        refs.status.textContent = '应用失败：' + String(error?.message || error) + '；当前形象保持不变。';
      }
      onNotice?.({ kind: 'live2d-apply-failed', reason: String(error?.message || error) });
      startPreviewLoop();
    }
  }

  function snapshot() {
    return {
      open: !!dialog?.open,
      busy: !!state?.busy,
      hasImage: !!state?.sourceCanvas,
      hasRig: !!state?.rig,
      fileName: state?.fileName || '',
      anchors: state ? normalizeLive2DAnchors(state.anchors) : null,
      previewBg: state?.previewBg || null,
      cutout: refs ? !!refs.cutout.checked : null,
      consent: refs ? !!refs.consent.checked : false,
      applyDisabled: refs ? !!refs.apply.disabled : true,
      fileNote: refs?.fileNote?.textContent || '',
      status: refs?.status?.textContent || '',
      panels: refs ? Object.fromEntries(Object.entries(refs.panels).map(([k, el]) => [k, !el.hidden])) : null,
    };
  }

  return { open, close: cancel, dialog: () => dialog, snapshot };
}
