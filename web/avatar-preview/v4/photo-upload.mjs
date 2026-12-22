// v4 custom avatar upload wizard (Phase 3 item 1-4).
// File validation -> preview + consent -> structured detection steps ->
// success confirm or failure with four-point manual calibration.
import { analyze } from '../photo-fit.mjs';
import { qualitySummary } from './avatar-contract.mjs';
import { photoModelFailureMessage, photoModelStatus } from './photo-models.mjs';
import {
  CALIBRATION_POINTS, anchorsFromLandmarks, anchorsValid, createCalibratedPortrait,
  defaultAnchors, manualRigManifest, normalizeAnchors,
} from './photo-calibrate.mjs';

export const STEP_DEFS = Object.freeze([
  { id: 'person', label: '人物与画质' },
  { id: 'single', label: '单人照校验' },
  { id: 'eyes', label: '眼睛状态' },
  { id: 'mouth', label: '嘴部状态' },
  { id: 'matteEdge', label: '透明边缘 / 抠图' },
  { id: 'mouthRig', label: '口型与表情绑定' },
  { id: 'rigManifest', label: 'RigManifest 生成' },
]);
const STEP_LABEL = Object.fromEntries(STEP_DEFS.map((s) => [s.id, s.label]));
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** P0-06: only an auto-detected, matted, rig-bound photo may be saved as a formal avatar. */
export function photoRigSaveGate(meta) {
  const checks = meta?.detection?.checks;
  if (!meta || meta.detection?.manual === true || meta.rigManifest?.type === 'manual-4pt') {
    return { ok: false, reason: 'manual_fallback', message: '四点人工定位没有做前景抠图，不能保存为照片数字人。' };
  }
  if (!checks || checks.matteEdge !== true || checks.mouthRig !== true) {
    return { ok: false, reason: 'missing_checks', message: '自动抠图或口型绑定未通过，不能保存为照片数字人。' };
  }
  if (!(Number(meta.quality?.matteScore) > 0)) {
    return { ok: false, reason: 'matte_not_verified', message: '前景抠图质量未通过，请更换正面清晰单人照。' };
  }
  return { ok: true, reason: null, message: '' };
}

export function validatePhotoFile(file) {
  if (!file) return { ok: false, message: '请选择一张照片。' };
  if (!TYPES.includes(file.type)) return { ok: false, message: '请选择 JPG、PNG 或 WebP 图片。' };
  if (!(file.size > 0) || file.size > MAX_FILE_BYTES) return { ok: false, message: '请选择不超过 8 MB 的照片。' };
  return { ok: true, message: '' };
}

export function progressOf(steps) {
  const total = STEP_DEFS.length;
  let done = 0;
  for (const def of STEP_DEFS) {
    const state = steps[def.id];
    if (!state) continue;
    if (state.status === 'pass' || state.status === 'fail') done += 1;
  }
  return { done, total, pct: Math.round(done / total * 100) };
}

export function bindPhotoUpload({ trigger, apply, onNotice } = {}) {
  if (!trigger) return null;
  trigger.addEventListener('click', open);
  let dialog = null, refs = null, state = null, onCloseBound = false;

  function build() {
    if (dialog) return;
    dialog = document.createElement('dialog');
    dialog.id = 'photo-wizard';
    dialog.className = 'photo-wizard';
    dialog.setAttribute('aria-labelledby', 'pw-title');
    dialog.innerHTML = `
      <div class="pw-head">
        <div><h2 id="pw-title">照片生成动态数字人</h2><p class="pw-sub">本机处理 · 不上传 · 可随时取消</p></div>
        <button type="button" class="pw-close" data-pw-close aria-label="关闭照片生成">×</button>
      </div>
      <div class="pw-body">
        <div class="pw-preview">
          <canvas id="pw-canvas" width="420" height="520" aria-label="照片预览与四点校正"></canvas>
          <div class="pw-drop" data-pw-drop>
            <p>拖拽照片到这里</p>
            <button type="button" data-pw-pick>选择照片</button>
            <input type="file" accept="image/jpeg,image/png,image/webp" hidden data-pw-input>
            <small>JPG / PNG / WebP · 最大 8 MB · 建议正面半身、光线均匀</small>
          </div>
        </div>
        <div class="pw-panel">
          <section data-pw-panel="pick">
            <h3>选择照片</h3>
            <ul class="pw-tips"><li>单人、平视、露出双肩</li><li>双眼睁开，嘴唇自然合拢</li><li>光线均匀，背景尽量简单</li></ul>
            <p class="pw-note" data-pw-models role="status">正在检查本地视觉模型…</p>
            <label class="pw-consent"><input type="checkbox" data-pw-consent> 我确认已获得本人授权，仅在本机生成动态形象</label>
            <p class="pw-note" data-pw-file-note>尚未选择照片</p>
            <div class="pw-actions"><button type="button" data-pw-pick>选择照片</button><button type="button" class="primary" data-pw-start disabled>开始自动检测</button></div>
          </section>
          <section data-pw-panel="detect" hidden>
            <h3>正在自动检测</h3>
            <ol class="pw-steps" data-pw-steps></ol>
            <div class="pw-progress"><i data-pw-bar></i></div>
            <p class="pw-status" data-pw-status role="status">准备中…</p>
            <div class="pw-actions"><button type="button" data-pw-cancel>取消检测</button></div>
          </section>
          <section data-pw-panel="result" hidden>
            <h3 data-pw-result-title>检测结果</h3>
            <p class="pw-status" data-pw-result-msg role="status"></p>
            <div class="pw-quality" data-pw-quality></div>
            <ol class="pw-steps" data-pw-result-steps></ol>
            <div class="pw-actions">
              <button type="button" data-pw-retry>重新选择</button>
              <button type="button" class="primary" data-pw-apply hidden>确认使用</button>
              <button type="button" data-pw-cancel>取消</button>
            </div>
          </section>
          <section data-pw-panel="calibrate" hidden>
            <h3>四点人工定位不可保存</h3>
            <p class="pw-note">四点定位只调整五官位置，不会把背景抠成透明，因此不能作为正式照片数字人保存。请更换正面清晰单人照后重新自动检测。</p>
            <p class="pw-status" data-pw-cal-status role="status"></p>
            <div class="pw-actions">
              <button type="button" data-pw-cal-back>返回</button>
            </div>
          </section>
        </div>
      </div>`;
    document.body.append(dialog);
    const canvas = dialog.querySelector('#pw-canvas');
    refs = {
      canvas, ctx: canvas.getContext('2d'),
      drop: dialog.querySelector('[data-pw-drop]'),
      input: dialog.querySelector('[data-pw-input]'),
      consent: dialog.querySelector('[data-pw-consent]'),
      fileNote: dialog.querySelector('[data-pw-file-note]'),
      models: dialog.querySelector('[data-pw-models]'),
      start: dialog.querySelector('[data-pw-start]'),
      steps: dialog.querySelector('[data-pw-steps]'),
      bar: dialog.querySelector('[data-pw-bar]'),
      status: dialog.querySelector('[data-pw-status]'),
      resultTitle: dialog.querySelector('[data-pw-result-title]'),
      resultMsg: dialog.querySelector('[data-pw-result-msg]'),
      quality: dialog.querySelector('[data-pw-quality]'),
      resultSteps: dialog.querySelector('[data-pw-result-steps]'),
      apply: dialog.querySelector('[data-pw-apply]'),
      calibrate: null,
      retry: dialog.querySelector('[data-pw-retry]'),
      calPoints: dialog.querySelector('[data-pw-cal-points]'),
      calStatus: dialog.querySelector('[data-pw-cal-status]'),
      calApply: null,
      calBack: dialog.querySelector('[data-pw-cal-back]'),
      panels: Object.fromEntries([...dialog.querySelectorAll('[data-pw-panel]')].map((p) => [p.dataset.pwPanel, p])),
    };
    dialog.querySelectorAll('[data-pw-close],[data-pw-cancel]').forEach((b) => b.addEventListener('click', cancel));
    dialog.querySelectorAll('[data-pw-pick]').forEach((b) => b.addEventListener('click', () => refs.input.click()));
    refs.input.addEventListener('change', () => { pickFile(refs.input.files?.[0]); refs.input.value = ''; });
    refs.consent.addEventListener('change', syncStart);
    refs.start.addEventListener('click', startDetect);
    refs.retry.addEventListener('click', () => showPanel('pick'));
    refs.apply.addEventListener('click', confirmUse);
    refs.calBack.addEventListener('click', () => showPanel('result'));
    refs.drop.addEventListener('dragover', (e) => { e.preventDefault(); refs.drop.classList.add('drag'); });
    refs.drop.addEventListener('dragleave', () => refs.drop.classList.remove('drag'));
    refs.drop.addEventListener('drop', (e) => {
      e.preventDefault(); refs.drop.classList.remove('drag');
      pickFile(e.dataTransfer?.files?.[0]);
    });
    dialog.addEventListener('click', (e) => { if (e.target === dialog) cancel(); });
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); cancel(); });
    bindCalibrationCanvas();
  }

  function resetState() {
    state?.abort?.abort();
    state?.pendingRig?.dispose?.();
    state?.calRig?.dispose?.();
    state?.sourceCanvas && (state.sourceCanvas.width = state.sourceCanvas.height = 1);
    state = {
      stage: 'pick', abort: null, sourceCanvas: null, sourceWidth: 0, sourceHeight: 0,
      steps: {}, pendingRig: null, detection: null, anchors: defaultAnchors(), drag: null, calRig: null,
      file: null, models: null, modelsReady: false,
    };
    if (refs) {
      refs.consent.checked = false;
      refs.fileNote.textContent = '尚未选择照片';
      refs.quality.textContent = '';
      refs.calStatus.textContent = '';
      refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
      syncStart();
    }
  }

  function showPanel(name) {
    if (!refs) return;
    for (const [key, el] of Object.entries(refs.panels)) el.hidden = key !== name;
    refs.drop.hidden = !(name === 'pick' && !state?.sourceCanvas);
  }

  function renderModelStatus(status) {
    if (!refs) return;
    const ready = status?.ready === true;
    refs.models.dataset.error = ready ? 'false' : 'true';
    refs.models.textContent = ready
      ? '本地视觉模型已就绪（人脸 + 前景分割，哈希校验通过，本机运行）'
      : photoModelFailureMessage(status);
  }

  let opening = false;
  async function open() {
    if (opening || (dialog && dialog.open)) return;
    opening = true;
    let status;
    try {
      status = await photoModelStatus();
    } catch (error) {
      status = { ready: false, missing: [], mismatched: [], reason: 'readiness_unavailable' };
    }
    opening = false;
    if (status?.ready !== true) {
      const message = photoModelFailureMessage(status);
      trigger.disabled = true;
      trigger.setAttribute('aria-disabled', 'true');
      trigger.title = message;
      trigger.setAttribute('aria-label', message);
      onNotice?.({ kind: 'photo-models-unavailable', reason: status?.reason || 'not_ready',
        missing: status?.missing || [], mismatched: status?.mismatched || [], message });
      return;
    }
    build();
    resetState();
    showPanel('pick');
    state.models = status;
    state.modelsReady = true;
    renderModelStatus(status);
    syncStart();
    if (!dialog.open) dialog.showModal();
  }

  function cancel() {
    if (state?.abort) state.abort.abort();
    state?.pendingRig?.dispose?.();
    state?.calRig?.dispose?.();
    if (state?.sourceCanvas) state.sourceCanvas.width = state.sourceCanvas.height = 1;
    state = null;
    if (refs) refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
    if (dialog?.open) dialog.close();
  }

  function syncStart() {
    if (!refs || !state) return;
    refs.start.disabled = !(state.sourceCanvas && refs.consent.checked && state.modelsReady);
  }

  async function pickFile(file) {
    if (!state) return;
    const valid = validatePhotoFile(file);
    if (!valid.ok) {
      refs.fileNote.textContent = valid.message;
      refs.fileNote.dataset.error = 'true';
      return;
    }
    refs.fileNote.dataset.error = 'false';
    if (state.sourceCanvas) { state.sourceCanvas.width = state.sourceCanvas.height = 1; state.sourceCanvas = null; }
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch (error) {
      refs.fileNote.textContent = '无法解码这张图片，请重新导出或换一张照片。';
      refs.fileNote.dataset.error = 'true';
      return;
    }
    const minSide = Math.min(bitmap.width, bitmap.height);
    if (minSide < 128 || bitmap.width * bitmap.height > 24e6) {
      bitmap.close();
      refs.fileNote.textContent = '请选用短边至少 128 像素、不超过 2400 万像素的照片。';
      refs.fileNote.dataset.error = 'true';
      return;
    }
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    state.sourceCanvas = canvas;
    state.sourceWidth = canvas.width;
    state.sourceHeight = canvas.height;
    state.file = { name: file.name || 'photo', bytes: file.size, type: file.type };
    state.anchors = defaultAnchors();
    refs.fileNote.textContent = '已选择：' + state.file.name + '（' + canvas.width + '×' + canvas.height + '）';
    drawPreview();
    syncStart();
  }

  function imageRect() {
    const cw = refs.canvas.width, ch = refs.canvas.height;
    const sw = state?.sourceCanvas?.width || 1, sh = state?.sourceCanvas?.height || 1;
    const scale = Math.min(cw / sw, ch / sh);
    const w = sw * scale, h = sh * scale;
    return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
  }

  function drawPreview() {
    if (!refs) return;
    const c = refs.ctx, cw = refs.canvas.width, ch = refs.canvas.height;
    c.clearRect(0, 0, cw, ch);
    c.fillStyle = 'rgba(16,26,22,.35)'; c.fillRect(0, 0, cw, ch);
    if (!state?.sourceCanvas) return;
    const r = imageRect();
    c.drawImage(state.sourceCanvas, r.x, r.y, r.w, r.h);
    if (state.stage === 'calibrate') drawCalibrationHandles(r);
  }

  function drawCalibrationHandles(r) {
    const c = refs.ctx;
    c.save();
    for (const def of CALIBRATION_POINTS) {
      const a = state.anchors[def.key];
      const x = r.x + a.x * r.w, y = r.y + a.y * r.h;
      c.beginPath(); c.arc(x, y, 9, 0, Math.PI * 2);
      c.fillStyle = def.key === 'leftEye' || def.key === 'rightEye' ? '#8fd6ff' : '#ffd785';
      c.fill(); c.lineWidth = 2; c.strokeStyle = 'rgba(12,22,18,.85)'; c.stroke();
      c.beginPath(); c.moveTo(x - 14, y); c.lineTo(x + 14, y); c.moveTo(x, y - 14); c.lineTo(x, y + 14);
      c.lineWidth = 1; c.strokeStyle = 'rgba(12,22,18,.55)'; c.stroke();
      c.font = '12px "Microsoft YaHei UI", sans-serif'; c.textAlign = 'center';
      const tw = c.measureText(def.label).width + 8;
      const ly = Math.max(16, y - 22);
      c.fillStyle = 'rgba(8,16,14,.75)'; c.fillRect(x - tw / 2, ly - 13, tw, 17);
      c.fillStyle = '#fff3dd'; c.fillText(def.label, x, ly);
    }
    c.restore();
  }

  function renderSteps(container, steps, currentId) {
    container.innerHTML = STEP_DEFS.map((def) => {
      const item = steps[def.id] || { status: 'pending', detail: '' };
      const mark = { pending: '待检测', running: '检测中…', pass: '通过', fail: '未通过' }[item.status] || item.status;
      return '<li class="pw-step ' + item.status + (def.id === currentId ? ' current' : '') + '"><span class="pw-dot"></span><b>' + def.label + '</b><em>' + mark + '</em>'
        + (item.detail ? '<small>' + escapeText(item.detail) + '</small>' : '') + '</li>';
    }).join('');
  }
  function escapeText(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function renderDetect() {
    renderSteps(refs.steps, state.steps, state.currentId);
    const p = progressOf(state.steps);
    refs.bar.style.width = p.pct + '%';
  }
  function setStep(event) {
    if (!state || !event?.id) return;
    state.steps[event.id] = { status: event.status, detail: event.detail || '' };
    state.currentId = event.id;
    if (event.status === 'running') refs.status.textContent = STEP_LABEL[event.id] + ' · ' + (event.detail || '处理中…');
    renderDetect();
  }

  async function startDetect() {
    if (!state?.sourceCanvas || refs.start.disabled) return;
    state.stage = 'detect';
    state.abort = new AbortController();
    state.steps = {}; state.currentId = '';
    state.detection = null;
    for (const def of STEP_DEFS) state.steps[def.id] = { status: 'pending', detail: '' };
    state.steps.person.status = 'running';
    refs.status.textContent = '正在定位五官…';
    renderDetect();
    showPanel('detect');
    try {
      const rig = await analyze(state.sourceCanvas, state.abort.signal, (text) => {
        if (refs?.status) refs.status.textContent = text;
      }, setStep);
      if (state.abort.signal.aborted) { rig.dispose?.(); return; }
      state.pendingRig = rig;
      state.stage = 'result';
      refs.resultTitle.textContent = '检测完成';
      refs.resultMsg.textContent = '人物与口型绑定完成。' + (rig.avatarMeta?.qualityIssues?.length ? ' 注意：' + rig.avatarMeta.qualityIssues.join('；') : '');
      refs.resultMsg.dataset.error = 'false';
      refs.quality.textContent = '质量评分：' + qualitySummary(rig.avatarMeta?.quality);
      renderSteps(refs.resultSteps, state.steps);
      refs.apply.hidden = false;
      showPanel('result');
    } catch (error) {
      if (state.abort.signal.aborted) return;
      state.stage = 'result';
      state.detection = error?.detection || { checks: {}, issues: [String(error?.message || error)] };
      refs.resultTitle.textContent = '自动检测未通过';
      refs.resultMsg.textContent = (error?.message || '检测失败，请更换正面清晰单人照后重试。')
        + ' 未完成自动五官定位或前景分割，不能保存为照片数字人。';
      refs.resultMsg.dataset.error = 'true';
      refs.quality.textContent = '';
      renderSteps(refs.resultSteps, state.steps);
      refs.apply.hidden = true;
      showPanel('result');
    }
  }

  function confirmUse() {
    if (!state?.pendingRig) return;
    const rig = state.pendingRig;
    const gate = photoRigSaveGate(rig.avatarMeta);
    if (!gate.ok) {
      refs.resultMsg.textContent = gate.message + '请更换正面清晰单人照后重新自动检测。';
      refs.resultMsg.dataset.error = 'true';
      refs.apply.hidden = true;
      onNotice?.({ kind: 'photo-rejected', reason: gate.reason });
      return;
    }
    state.pendingRig = null;
    try { apply?.(rig); } catch (error) { console.warn('应用照片形象失败', error); rig.dispose?.(); }
    onNotice?.({ kind: 'photo-applied' });
    if (dialog?.open) dialog.close();
    if (state?.sourceCanvas) state.sourceCanvas.width = state.sourceCanvas.height = 1;
    state = null;
  }

  function enterCalibration() {
    if (!state?.sourceCanvas) return;
    state.stage = 'calibrate';
    state.anchors = normalizeAnchors(state.anchors || defaultAnchors());
    refs.calPoints.innerHTML = CALIBRATION_POINTS.map((p) => '<li><b>' + p.label + '</b><span></span></li>').join('');
    updateCalibrationStatus();
    drawPreview();
    showPanel('calibrate');
  }

  function updateCalibrationStatus() {
    const checked = anchorsValid(state.anchors);
    refs.calStatus.textContent = checked.ok ? '四点位置可用，可以生成校正形象。' : checked.message;
    refs.calStatus.dataset.error = checked.ok ? 'false' : 'true';
    refs.calApply.disabled = !checked.ok;
    const spans = refs.calPoints.querySelectorAll('li span');
    CALIBRATION_POINTS.forEach((def, index) => {
      const point = state.anchors[def.key];
      if (spans[index]) spans[index].textContent = Math.round(point.x * 100) + '%, ' + Math.round(point.y * 100) + '%';
    });
  }

  function eventPoint(event) {
    const rect = refs.canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * refs.canvas.width;
    const y = (event.clientY - rect.top) / rect.height * refs.canvas.height;
    return { x, y };
  }
  function nearestHandle(point) {
    const r = imageRect();
    let best = null, bestDist = 26;
    for (const def of CALIBRATION_POINTS) {
      const a = state.anchors[def.key];
      const dx = r.x + a.x * r.w - point.x, dy = r.y + a.y * r.h - point.y;
      const dist = Math.hypot(dx, dy);
      if (dist < bestDist) { bestDist = dist; best = def.key; }
    }
    return best;
  }
  function bindCalibrationCanvas() {
    if (!refs) return;
    refs.canvas.addEventListener('pointerdown', (event) => {
      if (state?.stage !== 'calibrate') return;
      const key = nearestHandle(eventPoint(event));
      if (!key) return;
      state.drag = key;
      state.anchors[key] = { ...state.anchors[key], active: true };
      try { refs.canvas.setPointerCapture?.(event.pointerId); } catch (error) {}
      event.preventDefault();
      drawPreview();
    });
    refs.canvas.addEventListener('pointermove', (event) => {
      if (state?.stage !== 'calibrate' || !state.drag) return;
      const point = eventPoint(event), r = imageRect();
      const nx = Math.max(0, Math.min(1, (point.x - r.x) / r.w));
      const ny = Math.max(0, Math.min(1, (point.y - r.y) / r.h));
      state.anchors = normalizeAnchors({ ...state.anchors, [state.drag]: { x: nx, y: ny } });
      updateCalibrationStatus();
      drawPreview();
    });
    const end = (event) => {
      if (!state?.drag) return;
      state.drag = null;
      try { refs.canvas.releasePointerCapture?.(event.pointerId); } catch (error) {}
    };
    refs.canvas.addEventListener('pointerup', end);
    refs.canvas.addEventListener('pointercancel', end);
  }

  function applyCalibration() {
    // P0-06: four-point placement is geometry only; it never separates the
    // background and must never be saved as a formal transparent photo avatar.
    const message = '四点人工定位没有做前景抠图，不能保存为照片数字人。请更换正面清晰单人照后重新自动检测。';
    if (refs?.calStatus) {
      refs.calStatus.textContent = message;
      refs.calStatus.dataset.error = 'true';
    }
    onNotice?.({ kind: 'photo-calibration-blocked' });
    return false;
  }

  return { open, close: cancel, dialog: () => dialog };
}
