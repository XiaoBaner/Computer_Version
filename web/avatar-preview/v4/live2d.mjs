// Local, single-image illustration rig. Existing avatar IDs remain compatible.
import { faceAxes, portraitRect } from './illustration-geometry.mjs';
import { preparePatch } from './illustration-features.mjs';
import { articulate, createLipTransition, playbackStopped } from './articulation.mjs';
import { createPerformance, expressionCue } from './face-performance.mjs';
import { buildRigManifest } from './avatar-contract.mjs';

export const LIVE2D_SOURCE = 'live2d';
export const LIVE2D_RIG_TYPE = 'canvas-live2d';
export const LIVE2D_MOTION_MODEL = 'portrait-2d-v3';

export const DEFAULT_LIVE2D_ANCHORS = Object.freeze({
  leftEye: Object.freeze({ x: 0.43, y: 0.34 }),
  rightEye: Object.freeze({ x: 0.57, y: 0.34 }),
  mouth: Object.freeze({ x: 0.50, y: 0.43 }),
});

const clamp = (value, min, max) => Math.max(min, Math.min(max, Number(value)));

export function normalizeLive2DAnchors(input = {}) {
  const out = {};
  for (const key of ['leftEye', 'rightEye', 'mouth']) {
    const value = input && typeof input === 'object' ? input[key] : null;
    const fallback = DEFAULT_LIVE2D_ANCHORS[key];
    const x = Number(value?.x);
    const y = Number(value?.y);
    out[key] = {
      x: Number.isFinite(x) ? clamp(x, 0.02, 0.98) : fallback.x,
      y: Number.isFinite(y) ? clamp(y, 0.02, 0.98) : fallback.y,
    };
  }
  return out;
}

/** Fit an image inside a canvas without cropping (contain, centered). */
export function fitLive2DRect(canvasWidth, canvasHeight, imageWidth, imageHeight) {
  const cw = Number(canvasWidth) > 0 ? Number(canvasWidth) : 1;
  const ch = Number(canvasHeight) > 0 ? Number(canvasHeight) : 1;
  const iw = Number(imageWidth) > 0 ? Number(imageWidth) : 1;
  const ih = Number(imageHeight) > 0 ? Number(imageHeight) : 1;
  const scale = Math.min(cw / iw, ch / ih);
  const w = iw * scale;
  const h = ih * scale;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h, scale };
}

/**
 * Apply a single-channel foreground confidence mask (MediaPipe SelfieSegmenter
 * confidenceMasks[0]) to RGBA pixels. Existing alpha is preserved/multiplied;
 * mask values below 0.2 are background, above 0.75 fully foreground.
 */
export function applyMaskToImageData(data, width, height, mask, maskWidth, maskHeight) {
  const W = Number(width) | 0;
  const H = Number(height) | 0;
  const mw = Number(maskWidth) | 0;
  const mh = Number(maskHeight) | 0;
  if (!data || !(W > 0) || !(H > 0) || data.length < W * H * 4) {
    return { ok: false, opaque: 0, opaqueRatio: 0, reason: 'invalid_data' };
  }
  if (!mask || !(mw > 0) || !(mh > 0) || typeof mask.length !== 'number' || mask.length < mw * mh) {
    return { ok: false, opaque: 0, opaqueRatio: 0, reason: 'invalid_mask' };
  }
  let opaque = 0;
  for (let y = 0; y < H; y += 1) {
    const my = Math.min(mh - 1, Math.floor(((y + 0.5) * mh) / H));
    for (let x = 0; x < W; x += 1) {
      const mx = Math.min(mw - 1, Math.floor(((x + 0.5) * mw) / W));
      const confidence = Number(mask[my * mw + mx]);
      let factor = Number.isFinite(confidence) ? clamp((confidence - 0.20) / 0.55, 0, 1) : 0;
      factor = factor * factor * (3 - 2 * factor);
      const index = (y * W + x) * 4;
      const nextAlpha = Math.round(data[index + 3] * factor);
      data[index + 3] = nextAlpha;
      if (nextAlpha > 16) opaque += 1;
    }
  }
  return { ok: true, opaque, opaqueRatio: opaque / (W * H), reason: null };
}

export function live2dImageDataUrl(canvas) {
  try {
    return canvas && typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : '';
  } catch (error) {
    return '';
  }
}

export function buildLive2DManifest({ width, height, anchors = {} } = {}) {
  const normalized = normalizeLive2DAnchors(anchors);
  const w = Number(width) > 0 ? Number(width) : 690;
  const h = Number(height) > 0 ? Number(height) : 1215;
  return buildRigManifest({
    source: LIVE2D_SOURCE,
    canvas: { width: 1086, height: 1448 },
    anchors: normalized,
    landmarks: { anchors: normalized, width: w, height: h },
    rig: { type: LIVE2D_RIG_TYPE, width: w, height: h, motion: LIVE2D_MOTION_MODEL },
    textures: [{ role: 'face', width: w, height: h, format: 'image/png' }],
    extra: { qualityApplicable: false },
  });
}

function makeDefaultCanvas(width, height) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function computeRois(anchors, width, height) {
  const lx = anchors.leftEye.x * width;
  const ly = anchors.leftEye.y * height;
  const rx = anchors.rightEye.x * width;
  const ry = anchors.rightEye.y * height;
  const mx = anchors.mouth.x * width;
  const my = anchors.mouth.y * height;
  const eyeDist = Math.max(6, Math.hypot(rx - lx, ry - ly));
  function rect(cx, cy, w, h) {
    const rw = Math.max(4, Math.min(width, Math.round(w)));
    const rh = Math.max(4, Math.min(height, Math.round(h)));
    const x = Math.max(0, Math.min(width - rw, Math.round(cx - rw / 2)));
    const y = Math.max(0, Math.min(height - rh, Math.round(cy - rh / 2)));
    return { x, y, w: rw, h: rh };
  }
  return {
    leftEye: rect(lx, ly, eyeDist * .94, eyeDist * .90),
    rightEye: rect(rx, ry, eyeDist * .94, eyeDist * .90),
    mouth: rect(mx, my, eyeDist * .91, eyeDist * .81),
  };
}

// Keep the face and all patches on one rigid head. Below the neckline
// settle the shoulder displacement into the seated chest. Inverse rotation
// gives the exact displacement needed to pin the lower centre of the rig.
function drawPortrait(c,image,neck,body,dx,dy,angle) {
  const {width:w,height:h} = image;
  const length = body-neck;
  if (length < 24 || neck >= h || !(dx || dy || angle) || typeof c.transform!=='function') {
    c.drawImage(image,0,0,w,h);
    return;
  }
  const ct=Math.cos(angle), st=Math.sin(angle);
  const a=(st*(length-dy)-ct*dx)/length;
  const b=(ct*(length-dy)+st*dx)/length;
  c.save();
  try {
    c.transform(1,0,a,b,-a*neck,(1-b)*neck);
    c.drawImage(image,0,neck,w,h-neck,0,neck,w,h-neck);
  } finally { c.restore(); }
  // Overlap one texel to suppress transparent seams on subpixel rotations.
  const bottom=Math.min(h,neck+1);
  c.drawImage(image,0,0,w,bottom,0,0,w,bottom);
}

export function createLive2DRig({
  canvas, anchors, avatarId, label, transparentAsset = '', quality = null, detection = null, canvasFactory = null,
} = {}) {
  if (!canvas || !(Number(canvas.width) > 0) || !(Number(canvas.height) > 0)
      || typeof canvas.getContext !== 'function') {
    throw new Error('Live2D 图片无效');
  }
  const image = canvas;
  const width = Number(image.width);
  const height = Number(image.height);
  let normalizedAnchors = normalizeLive2DAnchors(anchors);
  let disposed = false;
  let errorHandler = null;
  let renderError = null;
  let rois = {};
  let closeness = 72;
  let standalone = createPerformance(), transition = createLipTransition();
  const quant = v => Math.round(v*32)/32;
  const makeCanvas = typeof canvasFactory === 'function' ? canvasFactory : makeDefaultCanvas;

  function rebuildRois() {
    rois = {};
    if (disposed) return;
    const axes = faceAxes(normalizedAnchors, width, height);
    const rects = computeRois(normalizedAnchors, width, height);
    let imageCtx = null;
    try { imageCtx = image.getContext('2d', { willReadFrequently: true }); } catch (error) { imageCtx = null; }
    if (!imageCtx || typeof imageCtx.getImageData !== 'function') return;
    for (const [key, rect] of Object.entries(rects)) {
      let src = null;
      try {
        const pixels = imageCtx.getImageData(rect.x, rect.y, rect.w, rect.h);
        if (pixels?.data && pixels.data.length >= rect.w * rect.h * 4) src = new Uint8ClampedArray(pixels.data);
      } catch (error) { src = null; }
      if (!src) continue;
      const buffer = makeCanvas(rect.w, rect.h);
      if (!buffer) continue;
      buffer.width = rect.w;
      buffer.height = rect.h;
      let bctx = null;
      try { bctx = buffer.getContext('2d', { willReadFrequently: true }); } catch (error) { bctx = null; }
      if (!bctx || typeof bctx.putImageData !== 'function') continue;
      const patch = preparePatch(src, rect.w, rect.h, axes, key);
      rois[key] = { ...rect, patch, buffer, bctx, stamp: null };
    }
  }
  rebuildRois();

  function paint(c, pose = {}, amount = 0, { motion = true } = {}) {
    if (!c) return;
    if (disposed) return;
    const cw = Number(c.canvas?.width) || Number(pose.canvasWidth) || 1086;
    const ch = Number(c.canvas?.height) || Number(pose.canvasHeight) || 1448;
    if (typeof c.clearRect === 'function') c.clearRect(0, 0, cw, ch);
    const rect = portraitRect(cw, ch, width, height, normalizedAnchors, pose.closeness ?? closeness, pose.detail);
    const nowMs = Number.isFinite(Number(pose.now))
      ? Number(pose.now)
      : (typeof performance !== 'undefined' ? performance.now() : Date.now());
    // Use the same eye lead, beat spacing and nod as the photo rig. Direct
    // draws outside the portrait controller still have a local motion clock.
    const frame = motion && !pose.posture ? standalone({...pose, mouthLevel:amount}, nowMs) : pose;
    const target = articulate(pose, amount);
    const lips = motion ? transition(target,nowMs) : target;
    const still = !motion || playbackStopped(pose) || pose.motionLevel === 'off'
      || pose.motionLevel === 'reduce' || pose.natural === false;
    const head = still ? null : frame.posture;
    const affect = pose.affect || frame.affect || expressionCue(pose.expression);
    const smile = ['happy','warm','smile'].includes(pose.expression) ? .028
      : pose.expression==='sad' ? -.027 : (affect.smile || 0)*.041;
    const open = pose.eyeOpen ?? frame.eyeOpen ?? (pose.eyelid === 'closed' ? 0 : pose.eyelid === 'half' ? .48 : 1);
    // The head travels in face units regardless of viewport aspect ratio.
    const pivot = faceAxes(normalizedAnchors,width,height);
    const neck = Math.max(normalizedAnchors.mouth.y*height+.56*pivot.span,pivot.y+1.26*pivot.span);
    const body = Math.min(height,(ch-rect.y)/rect.scale);
    const unit = Math.min(pivot.span,Math.max(0,body-neck)*.85);
    const dx = unit * clamp((head?.yaw || 0)*1.05,-.077,.077);
    const dy = unit * clamp((head?.pitch || 0)*.85-(head?.breath || 0)*.018,-.063,.086);
    const rot = clamp(head?.roll || 0,-.026,.026);

    c.save();
    try {
      c.imageSmoothingEnabled = true;
      c.imageSmoothingQuality = 'high';
      c.translate(rect.x + dx*rect.scale, rect.y + dy*rect.scale);
      c.scale(rect.w / width, rect.h / height);
      c.translate(pivot.x, neck);
      c.rotate(rot);
      c.translate(-pivot.x, -neck);
      // With no recognizable eyes the neckline cannot be trusted.
      if (rois.leftEye?.patch.hasInk && rois.rightEye?.patch.hasInk) {
        drawPortrait(c,image,neck,body,dx,dy,rot);
      } else c.drawImage(image,0,0,width,height);

      // Quantise only cached artwork. Audio timing remains sample-driven.
      const eye = {open:quant(open), gx:still ? 0 : quant(frame.gazeX || 0), gy:still ? 0 : quant(frame.gazeY || 0)};
      const lip = {open:quant(lips.gap), wide:quant(lips.width), round:quant(lips.round), smile:Math.round(smile*200)/200};
      for (const [key, roi] of Object.entries(rois)) {
        const isEye = key !== 'mouth';
        const raised = key==='rightEye' ? affect.asym : 0;
        const params = isEye ? {...eye,
          open:quant(clamp(eye.open*(1-.14*Math.max(0,affect.smile)-.095*affect.knit+.09*affect.brow+.12*raised),0,1)),
          brow:quant(affect.brow+raised*.42+affect.accent*.29),
          knit:quant(affect.knit),
        } : lip;
        if (isEye && params.open===1 && !eye.gx && !eye.gy && !params.brow && !params.knit) continue;
        if (!roi.patch.hasInk) continue;
        const stamp = Object.values(params).join('/');
        if (stamp !== roi.stamp) {
          const pixels = roi.patch.render(params);
          const frame = roi.frame ||= roi.bctx.createImageData(roi.w,roi.h);
          frame.data.set(pixels);
          // Tilted heads can put the lip patch on top of an eyelid. A
          // transparent, unchanged pixel must not reintroduce the old iris.
          const footprint=roi.patch.footprint;
          for (let p=0;p<footprint.length;p++) {
            if (footprint[p]<255) frame.data[p*4+3]*=footprint[p]/255;
          }
          roi.bctx.putImageData(frame,0,0);
          roi.stamp = stamp;
        }
        c.drawImage(roi.buffer,roi.x,roi.y);
      }
    } finally { c.restore(); }
  }

  function draw(c, pose = {}, amount = 0) {
    if (disposed) return;
    try {
      paint(c, pose, amount, { motion: true });
      renderError = null;
    } catch (error) {
      renderError = error;
      try { errorHandler?.(error); } catch (handlerError) {}
      throw error;
    }
  }

  const initialManifest = buildLive2DManifest({ width, height, anchors: normalizedAnchors });
  const record = {
    source: LIVE2D_SOURCE,
    avatarId: avatarId || ('local-live2d-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)),
    label: label || '动态立绘',
    anchors: normalizedAnchors,
    landmarks: { anchors: normalizedAnchors, width, height },
    rigManifest: initialManifest,
    transparentAsset: transparentAsset || '',
    sourceImage: '',
    quality: quality || {
      faceConfidence: 0, eyesScore: 0, mouthScore: 0, matteScore: 0,
      poseScore: 0, occlusionScore: 0, resolutionScore: 0,
    },
    detection: detection || { manual: false, checks: {}, issues: [] },
  };

  return {
    avatarMeta: record,
    width,
    height,
    draw,
    frame(c, pose = {}, amount = 0) { draw(c, pose, amount); },
    renderPreview(c, pose = {}, amount = 0) { paint(c, { ...pose, motionLevel: 'off' }, amount, { motion: false }); return true; },
    thumbnail(c) {
      if (!c || disposed) return;
      const cw = Number(c.canvas?.width) || 180;
      const ch = Number(c.canvas?.height) || 180;
      if (typeof c.clearRect === 'function') c.clearRect(0, 0, cw, ch);
      paint(c, { mouth:'closed', closeness:85 }, 0, { motion:false });
    },
    zoom(value) { closeness = clamp(Number(value)||0,0,100); },
    imageRect(cw, ch) { return portraitRect(cw, ch, width, height, normalizedAnchors, closeness); },
    anchors() { return normalizeLive2DAnchors(normalizedAnchors); },
    setAnchors(next) {
      normalizedAnchors = normalizeLive2DAnchors(next);
      const manifest = buildLive2DManifest({ width, height, anchors: normalizedAnchors });
      record.anchors = normalizedAnchors;
      record.landmarks = { anchors: normalizedAnchors, width, height };
      record.rigManifest = manifest;
      rebuildRois();
    },
    setTransparentAsset(dataUrl) { record.transparentAsset = typeof dataUrl === 'string' ? dataUrl : ''; },
    setErrorHandler(handler) {
      errorHandler = typeof handler === 'function' ? handler : null;
      if (errorHandler && renderError) { try { errorHandler(renderError); } catch (callbackError) {} }
    },
    getRenderError() { return renderError; },
    pause() { standalone = createPerformance(); transition = createLipTransition(); },
    dispose() {
      disposed = true;
      errorHandler = null;
      rois = {};
    },
    isDisposed() { return disposed; },
  };
}
