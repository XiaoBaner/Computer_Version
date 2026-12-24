// Restore verification for saved photo avatars (A026 / spec 3.2.1-3.2.2).
// A stored record is enabled only after:
//   1. photoRestoreGate accepts its auto-detection evidence and manifest;
//   2. the stored transparent image is decoded and re-checked for alpha gates
//      and key-region/connected-subject consistency using the stored landmarks;
//   3. a fresh portrait is actually rendered and its first frame is non-empty.
import { photoRestoreGate } from './avatar-contract.mjs';
import { inspectTransparentAsset, subjectRejectionMessage } from '../photo-fit.mjs';
import { RENDER_ERROR_CODES, RenderError, assertFrameVisible, normalizeRenderError } from './avatar-errors.mjs';

function defaultLoadImage(src) {
  return new Promise((resolve, reject) => {
    try {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('透明形象图解码失败'));
      image.src = src;
    } catch (error) { reject(error); }
  });
}

function defaultCreateCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function defaultReadPixels(canvas, width, height) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return ctx.getImageData(0, 0, width, height).data;
}

function failure(reason, message, extra = {}) {
  return { ok: false, reason, errorCode: extra.errorCode || reason, message: message || '', rendered: false, ...extra };
}

/**
 * Verify and render a saved photo record without mutating the active stage.
 * Returns { ok, rig, manifest, checks, rendered } on success; callers exchange
 * the rig into the stage only after ok === true. On failure the temporary rig
 * is disposed once and no partial object is enabled.
 */
export async function preparePhotoRestore(record, deps = {}) {
  const gate = photoRestoreGate(record);
  if (!gate.ok) {
    return failure(gate.reason, '本机档案未通过照片准入校验（' + gate.reason + '）。', { errorCode: gate.reason });
  }
  const loadImage = deps.loadImage || defaultLoadImage;
  const createCanvas = deps.createCanvas || defaultCreateCanvas;
  const readPixels = deps.getPixels || ((canvas, width, height) => {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new RenderError(RENDER_ERROR_CODES.ASSET_UNVERIFIED);
    return ctx.getImageData(0, 0, width, height).data;
  });
  let sourceCanvas = null, rig = null;
  try {
    const image = await loadImage(record.transparentAsset);
    const width = Math.max(1, Math.round(Number(record.landmarks?.width) || Number(image?.naturalWidth) || Number(image?.width) || 0));
    const height = Math.max(1, Math.round(Number(record.landmarks?.height) || Number(image?.naturalHeight) || Number(image?.height) || 0));
    if (!(width > 0) || !(height > 0) || width > 8192 || height > 8192) {
      return failure('invalid_dimensions', '透明形象图尺寸无效。', { errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED });
    }
    sourceCanvas = createCanvas(width, height);
    if (!sourceCanvas || typeof sourceCanvas.getContext !== 'function') {
      return failure('render_failed', '无法创建复核画布。', { errorCode: RENDER_ERROR_CODES.RENDER_FAILED });
    }
    sourceCanvas.width = width;
    sourceCanvas.height = height;
    const ctx2d = sourceCanvas.getContext('2d');
    if (!ctx2d) return failure('render_failed', '无法创建复核画布。', { errorCode: RENDER_ERROR_CODES.RENDER_FAILED });
    ctx2d.drawImage(image, 0, 0, width, height);
    const pixels = readPixels(sourceCanvas, width, height);
    const assetCheck = inspectTransparentAsset({ data: pixels, width, height, points: record.landmarks.points });
    if (!assetCheck.ok) {
      const text = assetCheck.subject ? subjectRejectionMessage(assetCheck.subject) : '';
      return failure(assetCheck.reason, '本机档案透明图复核未通过：' + (text || assetCheck.reason) + '未启用该档案。', {
        errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED, details: assetCheck,
      });
    }
    let createPortrait = deps.createPortrait;
    let FaceLandmarker = deps.FaceLandmarker;
    if (!createPortrait) {
      const [{ createPortrait: create }, vision] = await Promise.all([
        import('../portrait-rig.mjs'),
        import('../forge/models/vision_bundle.mjs'),
      ]);
      createPortrait = create;
      FaceLandmarker = vision.FaceLandmarker;
    }
    rig = await createPortrait(sourceCanvas, record.landmarks.points, FaceLandmarker);
    if (!rig || typeof rig.draw !== 'function' || typeof rig.thumbnail !== 'function') {
      return failure('render_failed', '照片形象未生成可渲染的绑定对象。', { errorCode: RENDER_ERROR_CODES.RENDER_FAILED });
    }
    let frame;
    if (typeof deps.verifyFrame === 'function') {
      frame = await deps.verifyFrame(rig, { record, canvas: sourceCanvas });
      if (!frame || frame.ok !== true) {
        return failure((frame && frame.reason) || 'first_frame_transparent', '照片形象首帧渲染校验未通过。', {
          errorCode: (frame && frame.errorCode) || RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT, details: frame,
        });
      }
    } else {
      const target = createCanvas(271, 362);
      const targetCtx = target.getContext('2d', { willReadFrequently: true });
      const neutral = { state: 'ready', expression: 'neutral', mouth: 'closed', eyelid: 'open', motionLevel: 'off', natural: false };
      if (typeof rig.renderPreview === 'function') rig.renderPreview(targetCtx, neutral);
      else rig.draw(targetCtx, neutral, 0);
      frame = assertFrameVisible(target, { minRatio: 0.01 });
    }
    const manifest = record.rigManifest;
    return {
      ok: true, reason: null, rig, manifest, rendered: true,
      checks: { gate: { ok: true }, asset: assetCheck, frame },
    };
  } catch (error) {
    try { rig?.dispose?.(); } catch (disposeError) {}
    const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    return failure(normalized.code, normalized.message, {
      errorCode: normalized.code, details: error && typeof error === 'object' ? { message: String(error.message || '') } : undefined,
    });
  }
}
