// v4 custom avatar upload wizard (Phase 3 item 1-4).
// File validation -> preview + consent -> structured detection steps ->
// success confirm or failure with four-point manual calibration.
import { analyze } from '../photo-fit.mjs';
import { qualitySummary, validateRigManifest, manualPhotoEvidence, subjectEvidenceOk } from './avatar-contract.mjs';
import { RENDER_ERROR_CODES, normalizeRenderError } from './avatar-errors.mjs';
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
export const MAX_PHOTO_BYTES = MAX_FILE_BYTES;
export const PHOTO_TYPES = Object.freeze([...TYPES]);
const MIN_SIDE_PX = 128;
const MAX_PIXELS = 24e6;

const sniffFailure = (code, message, type = null) => ({
  ok: false, code, message, type, width: null, height: null, animated: false,
});

function imageBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function parseJpegBytes(bytes) {
  let i = 2, width = 0, height = 0, sawSof = false, sawSos = false;
  while (i + 1 < bytes.length) {
    if (bytes[i] !== 0xFF) { i += 1; continue; }
    while (i < bytes.length && bytes[i] === 0xFF) i += 1;
    if (i >= bytes.length) break;
    const marker = bytes[i]; i += 1;
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
    if (marker === 0xD9) break;
    if (i + 1 >= bytes.length) return sniffFailure('invalid_encoding', '图片编码无效：JPEG 段被截断。', 'image/jpeg');
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 2 || i + len > bytes.length) return sniffFailure('invalid_encoding', '图片编码无效：JPEG 段长度异常。', 'image/jpeg');
    const isSof = marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker);
    if (isSof) {
      if (len < 7) return sniffFailure('invalid_encoding', '图片编码无效：JPEG 帧头不完整。', 'image/jpeg');
      height = (bytes[i + 3] << 8) | bytes[i + 4];
      width = (bytes[i + 5] << 8) | bytes[i + 6];
      sawSof = true;
    }
    i += len;
    if (marker === 0xDA) { sawSos = true; break; }
  }
  if (!sawSof || !sawSos || !(width > 0) || !(height > 0)) {
    return sniffFailure('invalid_encoding', '图片编码无效：JPEG 缺少有效帧头或扫描数据。', 'image/jpeg');
  }
  return { ok: true, code: null, message: '', type: 'image/jpeg', width, height, animated: false };
}

function parsePngBytes(bytes) {
  let i = 8, width = 0, height = 0, sawIhdr = false, sawIdat = false, sawIend = false;
  while (i + 8 <= bytes.length) {
    const len = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    if (i + 12 + len > bytes.length) return sniffFailure('invalid_encoding', '图片编码无效：PNG 数据块被截断。', 'image/png');
    if (!sawIhdr) {
      if (type !== 'IHDR' || len !== 13) return sniffFailure('invalid_encoding', '图片编码无效：PNG 缺少有效 IHDR。', 'image/png');
      width = ((bytes[i + 8] << 24) | (bytes[i + 9] << 16) | (bytes[i + 10] << 8) | bytes[i + 11]) >>> 0;
      height = ((bytes[i + 12] << 24) | (bytes[i + 13] << 16) | (bytes[i + 14] << 8) | bytes[i + 15]) >>> 0;
      sawIhdr = true;
    } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      return sniffFailure('animated_not_allowed', '仅支持单帧静态照片，不支持动图或多帧图片。', 'image/png');
    } else if (type === 'IDAT') sawIdat = true;
    else if (type === 'IEND') { sawIend = true; break; }
    i += 12 + len;
  }
  if (!sawIhdr || !sawIdat || !sawIend || !(width > 0) || !(height > 0)) {
    return sniffFailure('invalid_encoding', '图片编码无效：PNG 缺少完整图像数据。', 'image/png');
  }
  return { ok: true, code: null, message: '', type: 'image/png', width, height, animated: false };
}

function parseWebpBytes(bytes) {
  const ascii = (start, n) => {
    let text = '';
    for (let k = 0; k < n && start + k < bytes.length; k += 1) text += String.fromCharCode(bytes[start + k]);
    return text;
  };
  const riffSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
  if (riffSize < 4 || riffSize + 8 > bytes.length) {
    return sniffFailure('invalid_encoding', '图片编码无效：WebP 数据被截断。', 'image/webp');
  }
  const limit = riffSize + 8;
  let i = 12, width = 0, height = 0, animated = false, sawImage = false;
  while (i + 8 <= limit) {
    const fourcc = ascii(i, 4);
    const size = (bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24)) >>> 0;
    const dataStart = i + 8;
    if (dataStart + size > limit) return sniffFailure('invalid_encoding', '图片编码无效：WebP 数据块被截断。', 'image/webp');
    if (fourcc === 'ANIM' || fourcc === 'ANMF') animated = true;
    if (fourcc === 'VP8X') {
      if (size < 10) return sniffFailure('invalid_encoding', '图片编码无效：WebP VP8X 头不完整。', 'image/webp');
      if (bytes[dataStart] & 0x02) animated = true;
      width = 1 + (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16));
      height = 1 + (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16));
      sawImage = true;
    } else if (fourcc === 'VP8 ') {
      if (size < 10 || bytes[dataStart + 3] !== 0x9D || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2A) {
        return sniffFailure('invalid_encoding', '图片编码无效：WebP 帧头损坏。', 'image/webp');
      }
      width = (bytes[dataStart + 6] | (bytes[dataStart + 7] << 8)) & 0x3FFF;
      height = (bytes[dataStart + 8] | (bytes[dataStart + 9] << 8)) & 0x3FFF;
      sawImage = true;
    } else if (fourcc === 'VP8L') {
      if (size < 5 || bytes[dataStart] !== 0x2F) {
        return sniffFailure('invalid_encoding', '图片编码无效：WebP 无损帧头损坏。', 'image/webp');
      }
      const bits = (bytes[dataStart + 1] | (bytes[dataStart + 2] << 8) | (bytes[dataStart + 3] << 16) | (bytes[dataStart + 4] << 24)) >>> 0;
      width = (bits & 0x3FFF) + 1;
      height = ((bits >> 14) & 0x3FFF) + 1;
      sawImage = true;
    }
    i = dataStart + size + (size & 1);
  }
  if (animated) return sniffFailure('animated_not_allowed', '仅支持单帧静态照片，不支持动图或多帧图片。', 'image/webp');
  if (!sawImage || !(width > 0) || !(height > 0)) {
    return sniffFailure('invalid_encoding', '图片编码无效：WebP 缺少有效图像帧。', 'image/webp');
  }
  return { ok: true, code: null, message: '', type: 'image/webp', width, height, animated: false };
}

/** P0 file gate: verify size, real encoding signature/header, single frame and dimensions. */
export function inspectPhotoBytes(input, declaredType = null) {
  const bytes = imageBytes(input);
  if (!bytes) return sniffFailure('invalid_encoding', '无法读取照片文件，请重新选择。');
  if (bytes.length === 0) return sniffFailure('empty_file', '照片文件为空，请重新选择。');
  if (bytes.length > MAX_FILE_BYTES) return sniffFailure('size_over_limit', '请选择不超过 8 MB 的照片。');
  if (declaredType && !TYPES.includes(declaredType)) {
    return sniffFailure('unsupported_type', '请选择 JPG、PNG 或 WebP 图片。');
  }
  let parsed;
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8) parsed = parseJpegBytes(bytes);
  else if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) parsed = parsePngBytes(bytes);
  else if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) parsed = parseWebpBytes(bytes);
  else return sniffFailure('invalid_encoding', '无法识别图片编码：文件内容不是 JPG、PNG 或 WebP 图片。');
  if (!parsed.ok) return parsed;
  if (declaredType && parsed.type !== declaredType) {
    return sniffFailure('type_mismatch', '图片实际编码与文件类型不符，请选择真实的 JPG、PNG 或 WebP 单帧照片。', parsed.type);
  }
  return parsed;
}

export function photoDimensionsGate(width, height) {
  const w = Number(width), h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0)) {
    return { ok: false, code: 'dimensions_invalid', message: '图片尺寸无法识别，请重新导出或换一张照片。' };
  }
  if (Math.min(w, h) < MIN_SIDE_PX) {
    return { ok: false, code: 'dimensions_too_small', message: '请选用短边至少 128 像素、不超过 2400 万像素的照片。' };
  }
  if (w * h > MAX_PIXELS) {
    return { ok: false, code: 'pixels_too_large', message: '请选用短边至少 128 像素、不超过 2400 万像素的照片。' };
  }
  return { ok: true, code: null, message: '' };
}

/** P0-06: only an auto-detected, matted, rig-bound, subject-verified photo may be saved as a formal avatar. */
export function photoRigSaveGate(meta) {
  const checks = meta?.detection?.checks;
  if (!meta || meta.manual === true || manualPhotoEvidence(meta)) {
    return { ok: false, reason: 'manual_fallback', message: '四点人工定位没有做前景抠图，不能保存为照片数字人。' };
  }
  if (!checks || checks.matteEdge !== true) {
    return { ok: false, reason: 'missing_checks', message: '自动抠图或口型绑定未通过，不能保存为照片数字人。' };
  }
  if (!(Number(meta.quality?.matteScore) > 0)) {
    return { ok: false, reason: 'matte_not_verified', message: '前景抠图质量未通过，请更换正面清晰单人照。' };
  }
  if (checks.mouthRig !== true) {
    return { ok: false, reason: 'missing_binding', message: '口型绑定未通过，不能保存为照片数字人。' };
  }
  const points = meta.landmarks?.points;
  if (!Array.isArray(points) || points.length < 468
      || points.some((p) => !Array.isArray(p) || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1])))) {
    return { ok: false, reason: 'missing_binding', message: '缺少完整的五官绑定点位，不能保存为照片数字人。' };
  }
  const manifest = meta.rigManifest;
  if (!manifest || manifest.type !== 'pr65-webgl2' || manifest.version !== 2
      || !validateRigManifest(manifest).ok) {
    return { ok: false, reason: 'missing_binding', message: '缺少有效的 RigManifest 绑定，不能保存为照片数字人。' };
  }
  const subject = meta.detection?.subject;
  if (!subjectEvidenceOk(subject)) {
    return {
      ok: false, reason: (subject && subject.reason) || 'subject_not_verified',
      message: '前景主体与脸部位置不一致或未完成验证，不能保存为照片数字人，请更换正面清晰单人照后重新自动检测。',
    };
  }
  return { ok: true, reason: null, message: '' };
}

export function validatePhotoFile(file) {
  if (!file) return { ok: false, code: 'missing_file', message: '请选择一张照片。' };
  if (!TYPES.includes(file.type)) return { ok: false, code: 'unsupported_type', message: '请选择 JPG、PNG 或 WebP 图片。' };
  if (!(Number(file.size) > 0)) return { ok: false, code: 'empty_file', message: '照片文件为空，请重新选择。' };
  if (Number(file.size) > MAX_FILE_BYTES) return { ok: false, code: 'size_over_limit', message: '请选择不超过 8 MB 的照片。' };
  return { ok: true, code: null, message: '' };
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

const disposedRigs = new WeakSet();
function disposeRigOnce(rig) {
  if (!rig || disposedRigs.has(rig)) return false;
  disposedRigs.add(rig);
  try { rig.pause?.(); } catch (error) {}
  try { rig.dispose?.(); } catch (error) {}
  return true;
}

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
const IDLE_PREVIEW_POSE = Object.freeze({
  state: 'ready', expression: 'neutral', mouth: 'closed', eyelid: 'open',
  gazeX: 0, gazeY: 0, motionLevel: 'reduce', natural: false,
});

export function bindPhotoUpload({ trigger, apply, onNotice, analyzeImpl, analyze: analyzeOption } = {}) {
  const analyzer = analyzeImpl || analyzeOption || analyze;
  if (!trigger) return null;
  trigger.addEventListener('click', open);
  let dialog = null, refs = null, state = null, onCloseBound = false;
  let generationCounter = 0, opSeq = 0, openSeq = 0, fileSeq = 0, taskSeq = 0;
  let attempts = 0;
  function bumpOp(label) {
    opSeq += 1;
    if (state) state.opSeq = opSeq;
    if (dialog?.dataset) {
      dialog.dataset.opSeq = String(opSeq);
      dialog.dataset.wizardEpoch = String(generationCounter);
      dialog.dataset.fileToken = String(state?.fileToken || 0);
      dialog.dataset.selectionSeq = String(state?.selectionSeq || 0);
      dialog.dataset.hasSource = state?.sourceCanvas ? 'true' : 'false';
    }
    return opSeq;
  }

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
            <div class="pw-actions"><button type="button" data-pw-cancel>取消检测</button><button type="button" data-pw-revoke>撤销授权</button></div>
          </section>
          <section data-pw-panel="result" hidden>
            <h3 data-pw-result-title>检测结果</h3>
            <p class="pw-status" data-pw-result-msg role="status"></p>
            <div class="pw-quality" data-pw-quality></div>
            <div class="pw-preview-controls" data-pw-preview-controls hidden>
              <div class="pw-seg" role="group" aria-label="预览来源">
                <button type="button" data-pw-view="result" aria-pressed="true">透明结果</button>
                <button type="button" data-pw-view="source" aria-pressed="false">原图</button>
              </div>
              <div class="pw-seg" role="group" aria-label="检查底色">
                <button type="button" data-pw-bg="checker" aria-pressed="true">棋盘</button>
                <button type="button" data-pw-bg="light" aria-pressed="false">浅底</button>
                <button type="button" data-pw-bg="dark" aria-pressed="false">深底</button>
              </div>
              <div class="pw-preview-actions">
                <button type="button" data-pw-blink>预览眨眼</button>
                <button type="button" data-pw-audition>试音（本机无声动作）</button>
              </div>
              <p class="pw-note" data-pw-preview-status role="status"></p>
            </div>
            <ol class="pw-steps" data-pw-result-steps></ol>
            <div class="pw-actions">
              <button type="button" data-pw-retry>重新选择</button>
              <button type="button" data-pw-redetect hidden>重新检测</button>
              <button type="button" data-pw-page-only hidden>仅本页使用</button>
              <button type="button" class="primary" data-pw-apply hidden>保存并使用</button>
              <button type="button" data-pw-render-retry hidden>重试</button>
              <button type="button" data-pw-revoke>撤销授权</button>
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
      redetect: dialog.querySelector('[data-pw-redetect]'),
      pageOnly: dialog.querySelector('[data-pw-page-only]'),
      renderRetry: dialog.querySelector('[data-pw-render-retry]'),
      revokes: [...dialog.querySelectorAll('[data-pw-revoke]')],
      previewControls: dialog.querySelector('[data-pw-preview-controls]'),
      previewStatus: dialog.querySelector('[data-pw-preview-status]'),
      viewButtons: [...dialog.querySelectorAll('[data-pw-view]')],
      bgButtons: [...dialog.querySelectorAll('[data-pw-bg]')],
      blink: dialog.querySelector('[data-pw-blink]'),
      audition: dialog.querySelector('[data-pw-audition]'),
      calPoints: dialog.querySelector('[data-pw-cal-points]'),
      calStatus: dialog.querySelector('[data-pw-cal-status]'),
      calApply: null,
      calBack: dialog.querySelector('[data-pw-cal-back]'),
      panels: Object.fromEntries([...dialog.querySelectorAll('[data-pw-panel]')].map((p) => [p.dataset.pwPanel, p])),
    };
    dialog.querySelectorAll('[data-pw-close],[data-pw-cancel]').forEach((b) => b.addEventListener('click', cancel));
    dialog.querySelectorAll('[data-pw-pick]').forEach((b) => b.addEventListener('click', () => refs.input.click()));
    refs.input.addEventListener('change', () => { pickFile(refs.input.files?.[0]); refs.input.value = ''; });
    refs.consent.addEventListener('change', onConsentChange);
    refs.start.addEventListener('click', startDetect);
    refs.retry.addEventListener('click', () => showPanel('pick'));
    refs.redetect.addEventListener('click', retryDetection);
    refs.renderRetry.addEventListener('click', retryDetection);
    refs.apply.addEventListener('click', () => confirmUse({ persist: true }));
    refs.pageOnly.addEventListener('click', () => confirmUse({ persist: false }));
    refs.revokes.forEach((b) => b.addEventListener('click', () => revokeDraft()));
    refs.calBack.addEventListener('click', () => showPanel('result'));
    refs.viewButtons.forEach((b) => b.addEventListener('click', () => setPreviewMode(b.dataset.pwView)));
    refs.bgButtons.forEach((b) => b.addEventListener('click', () => setPreviewBackdrop(b.dataset.pwBg)));
    refs.blink.addEventListener('click', () => playPreviewAction('blink'));
    refs.audition.addEventListener('click', () => playPreviewAction('audition'));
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

  function clearDraftFields(target) {
    if (!target) return;
    stopPreviewAction();
    if (target.abort) { try { target.abort.abort(); } catch (error) {} }
    target.detectTask = null;
    if (target.pendingRig) { disposeRigOnce(target.pendingRig); target.pendingRig = null; }
    if (target.calRig) { disposeRigOnce(target.calRig); target.calRig = null; }
    if (target.sourceCanvas) target.sourceCanvas.width = target.sourceCanvas.height = 1;
    if (target.originalCanvas) target.originalCanvas.width = target.originalCanvas.height = 1;
    target.sourceCanvas = null;
    target.originalCanvas = null;
    target.sourceWidth = 0; target.sourceHeight = 0;
    target.file = null; target.fileToken = 0; target.consentFor = 0;
    target.steps = {}; target.currentId = ''; target.detection = null;
    target.stage = 'pick'; target.drag = null;
    target.anchors = defaultAnchors();
    target.resultGeneration = -1;
    if (refs) {
      refs.consent.checked = false;
      refs.quality.textContent = '';
      refs.resultTitle.textContent = '检测结果';
      refs.resultMsg.textContent = '';
      refs.resultMsg.dataset.error = 'false';
      delete refs.resultMsg.dataset.errorCode;
      if (refs.steps) refs.steps.innerHTML = '';
      if (refs.resultSteps) refs.resultSteps.innerHTML = '';
      if (refs.bar) refs.bar.style.width = '0%';
      if (refs.calStatus) refs.calStatus.textContent = '';
      if (refs.fileNote) { refs.fileNote.dataset.error = 'false'; delete refs.fileNote.dataset.code; }
      if (refs.apply) { refs.apply.hidden = true; refs.apply.disabled = false; }
      if (refs.pageOnly) { refs.pageOnly.hidden = true; refs.pageOnly.disabled = false; }
      if (refs.renderRetry) refs.renderRetry.hidden = true;
      if (refs.redetect) refs.redetect.hidden = true;
      if (refs.previewControls) refs.previewControls.hidden = true;
      if (refs.previewStatus) refs.previewStatus.textContent = '';
      resetPreviewChrome();
      refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
      showPanel('pick');
      syncStart();
    }
  }

  function resetState() {
    stopPreviewAction();
    clearDraftFields(state);
    generationCounter += 1;
    state = {
      generation: generationCounter,
      stage: 'pick', abort: null, sourceCanvas: null, originalCanvas: null, sourceWidth: 0, sourceHeight: 0,
      steps: {}, pendingRig: null, detection: null, anchors: defaultAnchors(), drag: null, calRig: null,
      file: null, models: null, modelsReady: false,
      previewMode: 'result', previewBg: 'checker', previewFrames: 0, previewSeen: {},
      previewAction: null, previewToken: 0, applying: false,
      fileToken: 0, consentFor: 0, selectionSeq: 0, opSeq, detectTask: null,
      resultGeneration: -1, renderRetries: 0,
    };
    if (refs) {
      refs.consent.checked = false;
      refs.fileNote.textContent = '尚未选择照片';
      refs.fileNote.dataset.error = 'false';
      delete refs.fileNote.dataset.code;
      refs.quality.textContent = '';
      refs.calStatus.textContent = '';
      refs.status.textContent = '准备中…';
      refs.resultMsg.textContent = '';
      refs.resultMsg.dataset.error = 'false';
      delete refs.resultMsg.dataset.errorCode;
      refs.resultTitle.textContent = '检测结果';
      if (refs.steps) refs.steps.innerHTML = '';
      if (refs.resultSteps) refs.resultSteps.innerHTML = '';
      if (refs.bar) refs.bar.style.width = '0%';
      if (refs.apply) { refs.apply.hidden = true; refs.apply.disabled = false; }
      if (refs.pageOnly) { refs.pageOnly.hidden = true; refs.pageOnly.disabled = false; }
      if (refs.renderRetry) refs.renderRetry.hidden = true;
      if (refs.redetect) refs.redetect.hidden = true;
      if (refs.previewControls) refs.previewControls.hidden = true;
      if (refs.previewStatus) refs.previewStatus.textContent = '';
      resetPreviewChrome();
      refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
      if (dialog?.dataset) {
        dialog.dataset.autoRetries = '0';
        dialog.dataset.renderRetries = '0';
        delete dialog.dataset.renderError;
      }
      showPanel('pick');
      syncStart();
    }
  }

  function showPanel(name) {
    if (!refs) return;
    for (const [key, el] of Object.entries(refs.panels)) el.hidden = key !== name;
    refs.drop.hidden = !(name === 'pick' && !state?.sourceCanvas);
  }

  function resetPreviewChrome() {
    if (!refs) return;
    for (const key of ['previewSource', 'previewRig', 'previewFrames', 'previewActions', 'previewMode', 'previewBg', 'previewAction']) {
      delete refs.canvas.dataset[key];
    }
    for (const key of ['backgroundColor', 'backgroundImage', 'backgroundSize', 'backgroundPosition']) refs.canvas.style[key] = '';
    if (refs.apply) refs.apply.disabled = false;
  }

  function syncPreviewButtons() {
    if (!refs || !state) return;
    for (const b of refs.viewButtons || []) b.setAttribute('aria-pressed', String(b.dataset.pwView === state.previewMode));
    for (const b of refs.bgButtons || []) b.setAttribute('aria-pressed', String(b.dataset.pwBg === state.previewBg));
    refs.canvas.dataset.previewMode = state.previewMode;
    refs.canvas.dataset.previewBg = state.previewBg;
  }

  function applyPreviewBackdrop(name) {
    if (!refs || !state) return;
    const key = PREVIEW_BACKDROPS[name] ? name : 'checker';
    state.previewBg = key;
    const style = PREVIEW_BACKDROPS[key];
    refs.canvas.style.backgroundColor = style.backgroundColor;
    refs.canvas.style.backgroundImage = style.backgroundImage;
    refs.canvas.style.backgroundSize = style.backgroundSize;
    refs.canvas.style.backgroundPosition = style.backgroundPosition;
    syncPreviewButtons();
  }

  function stopPreviewAction() {
    if (!state) return;
    state.previewToken = (state.previewToken || 0) + 1;
    if (state.previewAction) {
      try { cancelAnimationFrame(state.previewAction); } catch (error) {}
      state.previewAction = null;
    }
    try { state.pendingRig?.pause?.(); } catch (error) {}
  }

  // Paint one candidate frame synchronously from the pending rig adapter. The
  // canvas stays transparent so the chosen inspection backdrop shows around
  // the real matted foreground instead of covering it with a solid picture.
  function paintCandidateFrame(pose = IDLE_PREVIEW_POSE, amount = 0) {
    if (!refs || !state?.pendingRig) return false;
    const rig = state.pendingRig;
    try {
      try { rig.pause?.(); } catch (error) {}
      const result = rig.draw(refs.ctx, pose, amount);
      if (result && typeof result.catch === 'function') result.catch(() => {});
      // Keep this preview in explicit frame control: adapter-internal loops
      // must not paint over the source comparison or double-drive the canvas.
      try { rig.pause?.(); } catch (error) {}
      refs.canvas.dataset.previewSource = 'rig';
      refs.canvas.dataset.previewRig = String(rig.avatarMeta?.avatarId || rig.avatarMeta?.rigManifest?.type || 'candidate');
      return true;
    } catch (error) {
      refs.previewStatus.textContent = '预览绘制失败：' + String(error?.message || error);
      return false;
    }
  }

  function paintOriginalPreview() {
    if (!refs || !state?.originalCanvas) return false;
    try { state.pendingRig?.pause?.(); } catch (error) {}
    const c = refs.ctx, cw = refs.canvas.width, ch = refs.canvas.height;
    c.clearRect(0, 0, cw, ch);
    const r = imageRect();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(state.originalCanvas, r.x, r.y, r.w, r.h);
    refs.canvas.dataset.previewSource = 'source';
    refs.canvas.dataset.previewRig = 'original';
    return true;
  }

  function setPreviewMode(mode) {
    if (!refs || !state?.pendingRig) return;
    stopPreviewAction();
    if (mode !== 'source') mode = 'result';
    state.previewMode = mode;
    syncPreviewButtons();
    if (mode === 'source') {
      paintOriginalPreview();
      refs.previewStatus.textContent = '原图对照 · 未提交';
    } else {
      paintCandidateFrame();
      refs.previewStatus.textContent = '当前透明产物（结果预览，尚未确认）';
    }
  }

  function setPreviewBackdrop(name) {
    if (!refs || !state) return;
    applyPreviewBackdrop(name);
    if (state.pendingRig && state.previewMode === 'result') {
      if (state.previewAction) return;
      paintCandidateFrame();
    }
  }

  function actionFrame(kind, index) {
    const blinkFrames = [
      { eyelid: 'open', gazeX: 0, mouth: 'closed', amount: 0 },
      { eyelid: 'closed', gazeX: 0, mouth: 'closed', amount: 0 },
      { eyelid: 'closed', gazeX: 0.36, mouth: 'slightly_open', amount: 0.32 },
      { eyelid: 'open', gazeX: 0.36, mouth: 'slightly_open', amount: 0.32 },
      { eyelid: 'open', gazeX: -0.28, mouth: 'slightly_open', amount: 0.18 },
      { eyelid: 'open', gazeX: 0, mouth: 'closed', amount: 0 },
    ];
    const auditionFrames = [
      { eyelid: 'open', gazeX: 0, mouth: 'closed', amount: 0 },
      { eyelid: 'open', gazeX: 0, mouth: 'slightly_open', amount: 0.3 },
      { eyelid: 'open', gazeX: 0, mouth: 'wide', amount: 0.88 },
      { eyelid: 'open', gazeX: 0, mouth: 'round', amount: 0.72 },
      { eyelid: 'closed', gazeX: 0.3, mouth: 'slightly_open', amount: 0.34 },
      { eyelid: 'open', gazeX: -0.22, mouth: 'slightly_open', amount: 0.2 },
      { eyelid: 'open', gazeX: 0, mouth: 'closed', amount: 0 },
    ];
    const list = kind === 'audition' ? auditionFrames : blinkFrames;
    const frame = list[Math.min(index, list.length - 1)];
    return {
      pose: {
        state: 'ready', expression: 'neutral', mouth: frame.mouth,
        eyelid: frame.eyelid, gazeX: frame.gazeX, gazeY: 0,
        motionLevel: 'full', natural: true,
      },
      amount: frame.amount,
      total: list.length,
      eyelid: frame.eyelid === 'closed',
      gaze: frame.gazeX !== 0,
      mouth: frame.amount > 0,
    };
  }

  function playPreviewAction(kind) {
    if (!refs || !state?.pendingRig) return;
    stopPreviewAction();
    if (state.previewMode !== 'result') {
      state.previewMode = 'result';
      syncPreviewButtons();
    }
    const token = ++state.previewToken;
    const interval = kind === 'audition' ? 160 : 145;
    let index = 0;
    let nextAt = performance.now();
    state.previewAction = null;
    state.controller = kind;
    refs.previewStatus.textContent = kind === 'audition'
      ? '正在试音：本机无声口型动作（不播放音频）'
      : '正在预览眨眼、视线与口型';
    const finish = () => {
      state.previewAction = null;
      state.controller = null;
      paintCandidateFrame();
      refs.previewStatus.textContent = kind === 'audition'
        ? '试音完成：本机无声口型动作（未播放音频）'
        : '眨眼与口型预览完成';
      refs.canvas.dataset.previewFrames = String(state.previewFrames);
    };
    const step = (now) => {
      if (!state || state.previewToken !== token || !state.pendingRig) return;
      if (now < nextAt) {
        state.previewAction = requestAnimationFrame(step);
        return;
      }
      const frame = actionFrame(kind, index);
      if (paintCandidateFrame(frame.pose, frame.amount)) {
        state.previewFrames = (state.previewFrames || 0) + 1;
        if (frame.eyelid) state.previewSeen.eyelid = true;
        if (frame.gaze) state.previewSeen.gaze = true;
        if (frame.mouth) state.previewSeen.mouth = true;
        refs.canvas.dataset.previewFrames = String(state.previewFrames);
        refs.canvas.dataset.previewActions = Object.entries(state.previewSeen)
          .filter(([, seen]) => seen).map(([key]) => key).join(',');
      }
      index += 1;
      if (index >= frame.total) { finish(); return; }
      nextAt = performance.now() + interval;
      state.previewAction = requestAnimationFrame(step);
    };
    state.previewAction = requestAnimationFrame(step);
  }

  function beginResultPreview(rig) {
    if (!refs || !state) return;
    state.previewMode = 'result';
    state.previewBg = 'checker';
    state.previewFrames = 0;
    state.previewSeen = {};
    state.previewAction = null;
    state.controller = null;
    refs.previewControls.hidden = false;
    refs.previewStatus.textContent = '透明结果预览 · 尚未确认，不会保存';
    applyPreviewBackdrop('checker');
    syncPreviewButtons();
    paintCandidateFrame();
    refs.canvas.dataset.previewFrames = '0';
    refs.canvas.dataset.previewActions = '';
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
  let lastStatus = null;
  async function open() {
    if (opening || (dialog && dialog.open)) return;
    const token = ++openSeq;
    opening = true;
    attempts += 1;
    trigger.dataset.photoState = 'checking';
    let status;
    try {
      status = await photoModelStatus();
    } catch (error) {
      status = { ready: false, missing: [], mismatched: [], reason: 'readiness_unavailable' };
    }
    if (token !== openSeq) { opening = false; return; }
    opening = false;
    lastStatus = status;
    if (status?.ready !== true) {
      const message = photoModelFailureMessage(status);
      trigger.disabled = false;
      trigger.dataset.photoState = 'unavailable';
      trigger.dataset.photoReason = status?.reason || 'not_ready';
      if (typeof trigger.removeAttribute === 'function') trigger.removeAttribute('aria-disabled');
      trigger.title = message;
      trigger.setAttribute('aria-label', message);
      onNotice?.({ kind: 'photo-models-unavailable', reason: status?.reason || 'not_ready',
        missing: status?.missing || [], mismatched: status?.mismatched || [], message,
        attempt: attempts, timeoutMs: status?.timeoutMs ?? null });
      return;
    }
    if (dialog?.open) return;
    trigger.disabled = false;
    trigger.dataset.photoState = 'ready';
    delete trigger.dataset.photoReason;
    if (typeof trigger.removeAttribute === 'function') {
      trigger.removeAttribute('aria-disabled');
      trigger.removeAttribute('title');
      trigger.removeAttribute('aria-label');
    }
    build();
    resetState();
    showPanel('pick');
    state.models = status;
    state.modelsReady = true;
    renderModelStatus(status);
    bumpOp('open');
    syncStart();
    if (!dialog.open) dialog.showModal();
    syncStart();
  }

  function cancel() {
    const closing = state;
    const wasOpen = !!dialog?.open;
    if (!closing && !wasOpen) return;
    openSeq += 1;
    if (closing) clearDraftFields(closing);
    state = null;
    if (refs) {
      refs.consent.checked = false;
      refs.start.disabled = true;
      if (refs.apply) refs.apply.hidden = true;
      if (refs.pageOnly) refs.pageOnly.hidden = true;
      if (refs.renderRetry) refs.renderRetry.hidden = true;
      if (refs.redetect) refs.redetect.hidden = true;
      if (refs.previewControls) refs.previewControls.hidden = true;
      if (refs.previewStatus) refs.previewStatus.textContent = '';
      refs.fileNote.textContent = '尚未选择照片';
      refs.fileNote.dataset.error = 'false';
      delete refs.fileNote.dataset.code;
      refs.resultTitle.textContent = '检测结果';
      refs.resultMsg.textContent = '';
      refs.resultMsg.dataset.error = 'false';
      delete refs.resultMsg.dataset.errorCode;
      resetPreviewChrome();
      refs.ctx.clearRect(0, 0, refs.canvas.width, refs.canvas.height);
    }
    bumpOp('cancel');
    if (dialog?.open) dialog.close();
  }

  function revokeDraft(message = '已撤销授权，当前照片草稿已失效。请重新选择照片并确认授权。') {
    if (!state || !refs) return;
    generationCounter += 1;
    clearDraftFields(state);
    state.generation = generationCounter;
    refs.consent.checked = false;
    refs.fileNote.textContent = message;
    refs.fileNote.dataset.error = 'false';
    delete refs.fileNote.dataset.code;
    showPanel('pick');
    bumpOp('revoke');
    syncStart();
    onNotice?.({ kind: 'photo-draft-revoked' });
  }

  function onConsentChange() {
    if (!state || !refs) return;
    if (!refs.consent.checked) {
      if (state.sourceCanvas || state.pendingRig || state.fileToken || state.stage !== 'pick') {
        revokeDraft();
        return;
      }
      state.consentFor = 0;
      syncStart();
      return;
    }
    state.consentFor = state.fileToken || 0;
    syncStart();
  }

  function syncStart() {
    if (!refs || !state) return;
    const allowed = !!(state.sourceCanvas && state.fileToken && state.consentFor === state.fileToken
      && state.modelsReady && refs.consent.checked && dialog?.open === true);
    refs.start.disabled = !allowed;
  }

  async function pickFile(file) {
    const task = state;
    if (!task) return;
    if (!file) return; // cancelling the system file picker keeps the current draft
    const token = ++fileSeq;
    clearDraftFields(task);
    task.selectionSeq = token;
    bumpOp('pick');
    refs.fileNote.dataset.error = 'false';
    delete refs.fileNote.dataset.code;
    const failSelection = (code, message) => {
      if (state !== task || task.selectionSeq !== token) return;
      task.stage = 'pick';
      task.lastReject = { code: code || null, message };
      if (refs) {
        refs.fileNote.textContent = message;
        refs.fileNote.dataset.error = 'true';
        if (code) refs.fileNote.dataset.code = code; else delete refs.fileNote.dataset.code;
        showPanel('pick');
        syncStart();
      }
      bumpOp('reject');
    };
    const valid = validatePhotoFile(file);
    if (!valid.ok) { failSelection(valid.code || 'invalid_file', valid.message); return; }
    if (refs) {
      refs.fileNote.textContent = '正在读取照片…';
      refs.fileNote.dataset.error = 'false';
      delete refs.fileNote.dataset.code;
      refs.drop.hidden = true;
    }
    let inspected = null;
    if (typeof file.arrayBuffer === 'function') {
      let bytes;
      try { bytes = new Uint8Array(await file.arrayBuffer()); }
      catch (error) { failSelection('read_failed', '无法读取照片文件，请重新选择。'); return; }
      if (state !== task || task.selectionSeq !== token) return;
      const info = inspectPhotoBytes(bytes, file.type);
      if (!info.ok) { failSelection(info.code || 'invalid_encoding', info.message); return; }
      const headerDims = photoDimensionsGate(info.width, info.height);
      if (!headerDims.ok) { failSelection(headerDims.code, headerDims.message); return; }
      inspected = info;
    }
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch (error) {
      if (state !== task || task.selectionSeq !== token) return;
      failSelection('decode_failed', '无法解码这张图片，请重新导出或换一张照片。');
      return;
    }
    if (state !== task || task.selectionSeq !== token || !dialog?.open) {
      try { bitmap?.close?.(); } catch (error) {}
      return;
    }
    if (!bitmap || !(Number(bitmap.width) > 0) || !(Number(bitmap.height) > 0)) {
      try { bitmap?.close?.(); } catch (error) {}
      failSelection('decode_failed', '无法解码这张图片，请重新导出或换一张照片。');
      return;
    }
    if (inspected) {
      const dimsMatch = (bitmap.width === inspected.width && bitmap.height === inspected.height)
        || (bitmap.width === inspected.height && bitmap.height === inspected.width);
      if (!dimsMatch) {
        try { bitmap.close?.(); } catch (error) {}
        failSelection('decode_mismatch', '图片尺寸校验不一致，请重新导出或换一张照片。');
        return;
      }
    }
    const decodedDims = photoDimensionsGate(bitmap.width, bitmap.height);
    if (!decodedDims.ok) {
      try { bitmap.close?.(); } catch (error) {}
      const message = decodedDims.code === 'dimensions_too_small'
        ? '照片短边至少需要 128 像素，请换一张更清晰的照片。'
        : decodedDims.message;
      failSelection(decodedDims.code, message);
      return;
    }
    if (!inspected) {
      const minSide = Math.min(bitmap.width, bitmap.height);
      if (minSide < 128) {
        try { bitmap.close?.(); } catch (error) {}
        failSelection('dimensions_too_small', '照片短边至少需要 128 像素，请换一张更清晰的照片。');
        return;
      }
      if (bitmap.width * bitmap.height > 24e6) {
        try { bitmap.close?.(); } catch (error) {}
        failSelection('pixels_too_large', '照片像素过多（超过 2400 万像素），请缩小后重新选择。');
        return;
      }
    }
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    try { bitmap.close?.(); } catch (error) {}
    if (state !== task || task.selectionSeq !== token || !dialog?.open) {
      canvas.width = canvas.height = 1;
      return;
    }
    const original = document.createElement('canvas');
    original.width = canvas.width;
    original.height = canvas.height;
    original.getContext('2d', { willReadFrequently: true }).drawImage(canvas, 0, 0);
    task.sourceCanvas = canvas;
    task.originalCanvas = original;
    task.sourceWidth = canvas.width;
    task.sourceHeight = canvas.height;
    task.fileToken = token;
    task.file = { name: file.name || 'photo', bytes: file.size, type: file.type };
    task.anchors = defaultAnchors();
    task.stage = 'pick';
    // Consent ticked while the new file was still decoding is not bound yet.
    if (refs.consent.checked && task.consentFor !== token) {
      refs.consent.checked = false;
      task.consentFor = 0;
    }
    refs.fileNote.dataset.error = 'false';
    delete refs.fileNote.dataset.code;
    refs.fileNote.textContent = '已选择：' + task.file.name + '（' + canvas.width + '×' + canvas.height + '）';
    refs.canvas.dataset.previewSource = 'source';
    refs.canvas.dataset.previewRig = 'original';
    drawPreview();
    showPanel('pick');
    bumpOp('file');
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
      const mark = { pending: '待检测', running: '检测中…', pass: '通过', fail: '未通过', untested: '未检测' }[item.status] || item.status;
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
    const task = state;
    if (!task?.sourceCanvas || !refs || refs.start.disabled || task.applying) return;
    const taskGen = task.generation;
    if (task.detectTask) return;
    if (!refs.consent.checked || task.consentFor !== task.fileToken) return;
    const taskId = ++taskSeq;
    const abort = new AbortController();
    task.abort = abort;
    task.detectTask = { id: taskId, abort };
    stopPreviewAction();
    if (task.pendingRig) { disposeRigOnce(task.pendingRig); task.pendingRig = null; }
    task.stage = 'detect';
    task.steps = {}; task.currentId = '';
    task.detection = null;
    task.resultGeneration = -1;
    for (const def of STEP_DEFS) task.steps[def.id] = { status: 'pending', detail: '' };
    task.steps.person.status = 'running';
    refs.status.textContent = '正在定位五官…';
    if (refs.resultMsg) { refs.resultMsg.textContent = ''; delete refs.resultMsg.dataset.errorCode; }
    if (refs.apply) { refs.apply.hidden = true; refs.apply.disabled = false; }
    if (refs.pageOnly) { refs.pageOnly.hidden = true; refs.pageOnly.disabled = false; }
    if (refs.renderRetry) refs.renderRetry.hidden = true;
    if (refs.redetect) refs.redetect.hidden = true;
    if (refs.previewControls) refs.previewControls.hidden = true;
    if (dialog?.dataset) delete dialog.dataset.renderError;
    resetPreviewChrome();
    renderDetect();
    showPanel('detect');
    bumpOp('detect');
    const alive = () => state === task && task.generation === taskGen
      && task.abort === abort && !abort.signal.aborted && dialog?.open === true;
    try {
      const rig = await analyzer(task.sourceCanvas, abort.signal, (text) => {
        if (alive() && refs?.status) refs.status.textContent = text;
      }, (event) => {
        if (alive() && event?.id) {
          task.steps[event.id] = { status: event.status, detail: event.detail || '' };
          task.currentId = event.id;
          if (event.status === 'running') refs.status.textContent = STEP_LABEL[event.id] + ' · ' + (event.detail || '处理中…');
          renderDetect();
        }
      });
      if (!alive() || !refs?.consent?.checked) { disposeRigOnce(rig); return; }
      task.detectTask = null;
      task.abort = null;
      task.pendingRig = rig;
      task.stage = 'result';
      task.resultGeneration = task.generation;
      refs.resultTitle.textContent = '检测完成';
      refs.resultMsg.textContent = '人物与口型绑定完成。' + (rig.avatarMeta?.qualityIssues?.length ? ' 注意：' + rig.avatarMeta.qualityIssues.join('；') : '');
      refs.resultMsg.dataset.error = 'false';
      delete refs.resultMsg.dataset.errorCode;
      refs.quality.textContent = '质量评分：' + qualitySummary(rig.avatarMeta?.quality);
      renderSteps(refs.resultSteps, task.steps);
      refs.apply.hidden = false;
      refs.apply.disabled = false;
      refs.pageOnly.hidden = false;
      refs.pageOnly.disabled = false;
      refs.renderRetry.hidden = true;
      refs.redetect.hidden = true;
      refs.canvas.dataset.previewSource = 'source';
      refs.canvas.dataset.previewRig = 'original';
      drawPreview();
      showPanel('result');
      beginResultPreview(rig);
      bumpOp('result');
    } catch (error) {
      if (abort.signal.aborted || state !== task || task.abort !== abort || dialog?.open !== true) return;
      task.detectTask = null;
      task.abort = null;
      for (const def of STEP_DEFS) {
        const item = task.steps[def.id];
        if (item && (item.status === 'pending' || item.status === 'running')) {
          item.status = 'untested';
          item.detail = '未检测';
        }
      }
      task.stage = 'result';
      task.resultGeneration = task.generation;
      task.detection = error?.detection || { checks: {}, issues: [String(error?.message || error)] };
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
      const code = error?.code || error?.detection?.errorCode || error?.reason || normalized?.code || null;
      const renderCode = code && Object.values(RENDER_ERROR_CODES).includes(code) ? code : null;
      refs.resultTitle.textContent = '自动检测未通过';
      const baseMessage = error?.message || '检测失败，请更换正面清晰单人照后重试。';
      const alternative = renderCode ? '' : ' 可切换内置角色继续使用，或更换照片后重试。';
      refs.resultMsg.textContent = baseMessage + ' 未完成自动五官定位或前景分割，不能保存为照片数字人。' + alternative;
      refs.resultMsg.dataset.error = 'true';
      if (code) refs.resultMsg.dataset.errorCode = code; else delete refs.resultMsg.dataset.errorCode;
      refs.quality.textContent = '';
      renderSteps(refs.resultSteps, task.steps);
      refs.apply.hidden = true;
      refs.pageOnly.hidden = true;
      refs.renderRetry.hidden = !renderCode;
      refs.redetect.hidden = true;
      if (refs.previewControls) refs.previewControls.hidden = true;
      if (refs.previewStatus) refs.previewStatus.textContent = '';
      resetPreviewChrome();
      refs.canvas.dataset.previewSource = 'source';
      refs.canvas.dataset.previewRig = 'original';
      try { drawPreview(); } catch (drawError) {}
      if (renderCode) {
        if (dialog?.dataset) dialog.dataset.renderError = renderCode;
        onNotice?.({ kind: 'photo-render-failed', reason: renderCode });
      }
      showPanel('result');
      bumpOp('result-fail');
    }
  }

  function retryDetection() {
    if (!state?.sourceCanvas || state.applying) return;
    if (state.pendingRig) { disposeRigOnce(state.pendingRig); state.pendingRig = null; }
    state.renderRetries = (state.renderRetries || 0) + 1;
    if (dialog?.dataset) {
      dialog.dataset.renderRetries = String(state.renderRetries);
      delete dialog.dataset.renderError;
    }
    if (refs?.resultMsg) delete refs.resultMsg.dataset.errorCode;
    if (refs?.renderRetry) refs.renderRetry.hidden = true;
    state.stage = 'result';
    startDetect();
  }

  async function confirmUse({ persist = false } = {}) {
    const task = state;
    if (!task?.pendingRig || task.applying) return;
    if (!refs?.consent?.checked || task.stage !== 'result' || task.resultGeneration !== task.generation) {
      refs.resultMsg.textContent = '当前照片授权已撤销，草稿已失效，不能保存为数字人。请重新选择并确认授权。';
      refs.resultMsg.dataset.error = 'true';
      refs.apply.hidden = true;
      refs.pageOnly.hidden = true;
      onNotice?.({ kind: 'photo-rejected', reason: 'consent_revoked' });
      return;
    }
    const rig = task.pendingRig;
    const gate = photoRigSaveGate(rig.avatarMeta);
    if (!gate.ok) {
      refs.resultMsg.textContent = gate.message + '请更换正面清晰单人照后重新自动检测。';
      refs.resultMsg.dataset.error = 'true';
      if (gate.reason) refs.resultMsg.dataset.errorCode = gate.reason;
      refs.apply.hidden = true;
      refs.pageOnly.hidden = true;
      onNotice?.({ kind: 'photo-rejected', reason: gate.reason });
      return;
    }
    stopPreviewAction();
    task.applying = true;
    refs.apply.disabled = true;
    refs.pageOnly.disabled = true;
    refs.renderRetry.hidden = true;
    let result = null;
    let failure = null;
    try {
      if (typeof apply !== 'function') throw new Error('应用入口不可用');
      result = await apply(rig, { persist });
      if (result && result.applied === false) {
        failure = Object.assign(new Error(result.message || '形象应用未完成。'), { code: result.errorCode || RENDER_ERROR_CODES.RENDER_FAILED });
      }
    } catch (error) { failure = error || new Error('应用失败'); }
    const stale = state !== task;
    if (!failure) {
      task.pendingRig = null;
      task.applying = false;
      generationCounter += 1;
      task.generation = generationCounter;
      if (refs?.apply) refs.apply.disabled = false;
      if (refs?.pageOnly) refs.pageOnly.disabled = false;
      if (stale) return;
      onNotice?.({
        kind: 'photo-applied', persist,
        saved: result?.saved === true,
        mode: result?.mode || (persist ? 'none' : 'page'),
        errorCode: result?.errorCode || null,
      });
      if (dialog?.open) dialog.close();
      if (task.sourceCanvas) task.sourceCanvas.width = task.sourceCanvas.height = 1;
      if (task.originalCanvas) task.originalCanvas.width = task.originalCanvas.height = 1;
      task.originalCanvas = null;
      state = null;
      return;
    }
    const normalized = normalizeRenderError(failure, RENDER_ERROR_CODES.RENDER_FAILED);
    const code = normalized.code || RENDER_ERROR_CODES.RENDER_FAILED;
    task.applying = false;
    task.pendingRig = null;
    disposeRigOnce(rig);
    if (stale) return;
    task.stage = 'result';
    if (refs) {
      refs.resultTitle.textContent = '应用形象失败';
      refs.resultMsg.textContent = normalized.message + ' 当前形象保持不变，未保存该候选。请重试：重新检测或重新选择照片。';
      refs.resultMsg.dataset.error = 'true';
      refs.resultMsg.dataset.errorCode = code;
      if (refs.apply) { refs.apply.hidden = true; refs.apply.disabled = false; }
      if (refs.pageOnly) { refs.pageOnly.hidden = true; refs.pageOnly.disabled = false; }
      if (refs.renderRetry) refs.renderRetry.hidden = false;
      if (refs.redetect) refs.redetect.hidden = false;
      if (refs.previewControls) refs.previewControls.hidden = true;
      if (refs.previewStatus) refs.previewStatus.textContent = '';
      resetPreviewChrome();
      refs.canvas.dataset.previewSource = 'source';
      refs.canvas.dataset.previewRig = 'original';
      try { drawPreview(); } catch (error) {}
      if (dialog?.dataset) dialog.dataset.renderError = code;
      try { refs.redetect?.focus?.({ preventScroll: true }); } catch (error) {}
    }
    onNotice?.({ kind: 'photo-apply-failed', reason: code, stage: 'apply', message: String(failure?.message || failure) });
  }

  function enterCalibration() {
    if (!state?.sourceCanvas) return;
    state.stage = 'calibrate';
    state.anchors = normalizeAnchors(state.anchors || defaultAnchors());
    if (refs.calPoints) refs.calPoints.innerHTML = CALIBRATION_POINTS.map((p) => '<li><b>' + p.label + '</b><span></span></li>').join('');
    updateCalibrationStatus();
    drawPreview();
    showPanel('calibrate');
  }

  function updateCalibrationStatus() {
    const checked = anchorsValid(state.anchors);
    refs.calStatus.textContent = checked.ok ? '四点位置可用，可以生成校正形象。' : checked.message;
    refs.calStatus.dataset.error = checked.ok ? 'false' : 'true';
    if (refs.calApply) refs.calApply.disabled = !checked.ok;
    const spans = refs.calPoints ? refs.calPoints.querySelectorAll('li span') : [];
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

  function snapshot() {
    const s = state;
    let panel = null;
    if (refs) {
      for (const [key, el] of Object.entries(refs.panels)) {
        if (!el.hidden) { panel = key; break; }
      }
    }
    return {
      dialogOpen: !!dialog?.open,
      closed: !s,
      wizard: s?.generation || generationCounter,
      wizardEpoch: generationCounter,
      opSeq,
      lastOpSeq: s?.opSeq ?? opSeq,
      fileToken: s?.fileToken || 0,
      selectionSeq: s?.selectionSeq || 0,
      stage: s?.stage || null,
      hasSource: !!s?.sourceCanvas,
      file: s?.file ? { ...s.file } : null,
      consent: !!refs?.consent?.checked,
      consentBound: !!(s && s.fileToken && s.consentFor === s.fileToken),
      startDisabled: refs ? !!refs.start.disabled : true,
      pendingRig: !!s?.pendingRig,
      detection: s?.detection || null,
      panel,
      fileNote: refs?.fileNote?.textContent || '',
      fileNoteError: refs?.fileNote?.dataset?.error || null,
      applyVisible: refs ? !refs.apply.hidden : false,
      dropHidden: refs ? !!refs.drop.hidden : null,
      statusText: refs?.status?.textContent || '',
    };
  }

  return { open, close: cancel, dialog: () => dialog, snapshot, revoke: () => revokeDraft() };
}
