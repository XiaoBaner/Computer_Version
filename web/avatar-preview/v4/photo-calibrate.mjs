// Four-point manual calibration fallback for photos where automatic face
// detection fails (no face / multiple faces / closed eyes / tilt / matte).
// Pure geometry helpers + a lightweight 2D fallback rig compatible with
// portraits.mjs (`draw(c, pose, amount)`, `thumbnail(c)`, `pause`, `dispose`, `framing`).
import { framingFor } from '../portrait-rig.mjs';
import { buildRigManifest } from './avatar-contract.mjs';

export const CALIBRATION_POINTS = Object.freeze([
  { key: 'leftEye', label: '左眼（画面左侧）' },
  { key: 'rightEye', label: '右眼（画面右侧）' },
  { key: 'mouth', label: '嘴巴中心' },
  { key: 'chin', label: '下巴尖' },
]);
export const DEFAULT_ANCHORS = Object.freeze({
  leftEye: { x: 0.38, y: 0.40 }, rightEye: { x: 0.62, y: 0.40 },
  mouth: { x: 0.50, y: 0.62 }, chin: { x: 0.50, y: 0.80 },
});

const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

export function defaultAnchors() {
  return {
    leftEye: { ...DEFAULT_ANCHORS.leftEye }, rightEye: { ...DEFAULT_ANCHORS.rightEye },
    mouth: { ...DEFAULT_ANCHORS.mouth }, chin: { ...DEFAULT_ANCHORS.chin },
  };
}

/** Clamp drag coordinates into the image and keep a minimum anatomical order. */
export function normalizeAnchors(input = {}) {
  const base = defaultAnchors();
  const out = {};
  for (const key of ['leftEye', 'rightEye', 'mouth', 'chin']) {
    const point = input && input[key];
    out[key] = point
      ? { x: clamp01(point.x), y: clamp01(point.y) }
      : base[key];
  }
  if (out.leftEye.x > out.rightEye.x - 0.04) {
    const mid = (out.leftEye.x + out.rightEye.x) / 2;
    const x = Math.max(0.04, Math.min(0.96, mid));
    out.leftEye.x = Math.max(0.02, x - 0.12);
    out.rightEye.x = Math.min(0.98, x + 0.12);
  }
  const eyeY = (out.leftEye.y + out.rightEye.y) / 2;
  if (out.mouth.y < eyeY + 0.05) out.mouth.y = Math.min(0.96, eyeY + 0.16);
  if (out.chin.y < out.mouth.y + 0.04) out.chin.y = Math.min(0.99, out.mouth.y + 0.12);
  return out;
}

export function anchorsValid(input) {
  const a = normalizeAnchors(input);
  const w = Math.hypot(a.rightEye.x - a.leftEye.x, a.rightEye.y - a.leftEye.y);
  const h = a.chin.y - (a.leftEye.y + a.rightEye.y) / 2;
  if (w < 0.08) return { ok: false, message: '左右眼距离太近，请把两个眼点分别放在双眼上。' };
  if (h < 0.12) return { ok: false, message: '下巴离眼睛太近，请把下巴点放在下巴尖。' };
  if (h / w > 2.6) return { ok: false, message: '四点比例异常，请重新对齐眼睛、嘴巴和下巴。' };
  return { ok: true, message: '', anchors: a };
}

/** Initial guesses: detected landmarks when available, otherwise sensible defaults. */
export function anchorsFromLandmarks(points, width, height) {
  if (!Array.isArray(points) || points.length < 468 || !(width > 0) || !(height > 0)) return defaultAnchors();
  const at = (index) => ({ x: clamp01(points[index][0] / width), y: clamp01(points[index][1] / height) });
  return normalizeAnchors({
    leftEye: at(33), rightEye: at(263),
    mouth: { x: (points[13][0] + points[14][0]) / (2 * width), y: (points[13][1] + points[14][1]) / (2 * height) },
    chin: at(152),
  });
}

function colorAt(source, x, y) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, Math.round(x), Math.round(y), 1, 1, 0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return `rgb(${r},${g},${b})`;
  } catch (error) {
    return 'rgb(217,165,136)';
  }
}

/**
 * Lightweight calibrated rig: maps the photo so the four anchors land on a
 * canonical face layout, then overlays eyelid/mouth animation. It is the
 * explicit fallback when MediaPipe mesh binding cannot be used.
 */
export function createCalibratedPortrait(source, anchorsInput, { width = 1086, height = 1448 } = {}) {
  const anchors = normalizeAnchors(anchorsInput);
  const sw = Number(source?.width) || Number(source?.naturalWidth) || 1;
  const sh = Number(source?.height) || Number(source?.naturalHeight) || 1;
  const dst = {
    leftEye: { x: width * 0.37, y: height * 0.39 },
    rightEye: { x: width * 0.63, y: height * 0.39 },
    mouth: { x: width * 0.50, y: height * 0.565 },
    chin: { x: width * 0.50, y: height * 0.70 },
  };
  const srcLeft = { x: anchors.leftEye.x * sw, y: anchors.leftEye.y * sh };
  const srcRight = { x: anchors.rightEye.x * sw, y: anchors.rightEye.y * sh };
  const srcMid = { x: (srcLeft.x + srcRight.x) / 2, y: (srcLeft.y + srcRight.y) / 2 };
  const srcSpan = Math.max(1, Math.hypot(srcRight.x - srcLeft.x, srcRight.y - srcLeft.y));
  const dstSpan = dst.rightEye.x - dst.leftEye.x;
  const scale = dstSpan / srcSpan;
  const angle = Math.atan2(dst.rightEye.y - dst.leftEye.y, dst.rightEye.x - dst.leftEye.x)
    - Math.atan2(srcRight.y - srcLeft.y, srcRight.x - srcLeft.x);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const toDst = (px, py) => {
    const dx = (px - srcMid.x) * scale, dy = (py - srcMid.y) * scale;
    return { x: dst.leftEye.x + (dst.rightEye.x - dst.leftEye.x) / 2 + dx * cos - dy * sin,
      y: (dst.leftEye.y + dst.rightEye.y) / 2 + dx * sin + dy * cos };
  };
  const mouthDst = toDst(anchors.mouth.x * sw, anchors.mouth.y * sh);
  const chinDst = toDst(anchors.chin.x * sw, anchors.chin.y * sh);
  const eyeSpan = dstSpan;
  const skin = colorAt(source, (srcMid.x + srcLeft.x) / 2, srcMid.y + srcSpan * 0.72);
  let disposed = false;

  function paint(c, pose = {}, amount = 0) {
    if (disposed || !c) return;
    c.save();
    c.clearRect(0, 0, width, height);
    c.translate(dst.leftEye.x + dstSpan / 2, (dst.leftEye.y + dst.rightEye.y) / 2);
    c.rotate(angle);
    c.scale(scale, scale);
    c.translate(-srcMid.x, -srcMid.y);
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(source, 0, 0, sw, sh);
    c.restore();

    // Eyelids: open / half / closed with sampled skin-tone cover.
    const lid = pose.eyelid || 'open';
    if (lid !== 'open') {
      const cov = lid === 'closed' ? 1 : 0.5;
      c.save();
      for (const eye of [dst.leftEye, dst.rightEye]) {
        const rx = eyeSpan * 0.14, ry = eyeSpan * 0.085 * cov;
        c.fillStyle = skin;
        c.beginPath();
        c.ellipse(eye.x, eye.y + eyeSpan * 0.012, rx, ry, 0, 0, Math.PI * 2);
        c.fill();
        c.strokeStyle = 'rgba(70,42,34,.78)';
        c.lineWidth = eyeSpan * 0.018;
        c.lineCap = 'round';
        c.beginPath();
        c.moveTo(eye.x - rx, eye.y + eyeSpan * 0.012);
        c.quadraticCurveTo(eye.x, eye.y + eyeSpan * (lid === 'closed' ? 0.085 : 0.055), eye.x + rx, eye.y + eyeSpan * 0.012);
        c.stroke();
      }
      c.restore();
    }

    // Mouth: five shapes map to width/height of a dark opening + lip line.
    const opening = ['interrupted', 'closing'].includes(pose.state) ? 0 : Math.max(0, Math.min(1, Number(amount) || Number(pose.mouthLevel) || 0));
    const shape = pose.mouth || 'closed';
    const baseW = Math.max(eyeSpan * 0.42, Math.abs(mouthDst.x - dst.leftEye.x) * 0.55);
    const mouthW = shape === 'round' ? baseW * 0.52 : shape === 'wide' ? baseW * 1.08 : baseW;
    const mouthH = opening * (shape === 'round' ? baseW * 0.62 : baseW * 0.42);
    const lipH = shape === 'pressed' ? baseW * 0.035 : baseW * 0.075;
    c.save();
    if (opening > 0.03 && shape !== 'pressed') {
      c.fillStyle = 'rgba(74,30,34,.9)';
      c.beginPath();
      c.ellipse(mouthDst.x, mouthDst.y + mouthH * 0.32, mouthW * 0.5, mouthH * 0.58, 0, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = 'rgba(196,110,104,.55)';
      c.beginPath();
      c.ellipse(mouthDst.x, mouthDst.y + mouthH * 0.56, mouthW * 0.3, mouthH * 0.2, 0, 0, Math.PI * 2);
      c.fill();
    }
    c.strokeStyle = 'rgba(118,58,52,.85)';
    c.lineWidth = Math.max(2, lipH);
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(mouthDst.x - mouthW * 0.5, mouthDst.y);
    c.quadraticCurveTo(mouthDst.x, mouthDst.y + (opening > 0.03 ? -mouthH * 0.12 : lipH * 0.9), mouthDst.x + mouthW * 0.5, mouthDst.y);
    c.stroke();
    c.restore();
  }

  return {
    manual: true,
    anchors,
    mouthDst,
    chinDst,
    framing(value) {
      const above = Math.max(0.75, anchors.leftEye.y * 2.2);
      const below = Math.max(1.2, (1 - anchors.leftEye.y) * 2.4);
      return framingFor({ above, below, size: 260 }, value);
    },
    thumbnail(c) {
      if (!c) return;
      const w = c.canvas?.width || 180, h = c.canvas?.height || 180;
      const size = Math.min(sw, sh) * 0.9;
      const sx = Math.max(0, Math.min(sw - size, anchors.leftEye.x * sw - size * 0.5));
      const sy = Math.max(0, Math.min(sh - size, (anchors.leftEye.y * sh + anchors.chin.y * sh) / 2 - size * 0.48));
      c.clearRect(0, 0, w, h);
      c.drawImage(source, sx, sy, size, size, 0, 0, w, h);
    },
    draw(c, pose = {}, amount = 0) { paint(c, pose, amount); },
    pause() {},
    dispose() { disposed = true; },
  };
}

export function manualRigManifest(anchorsInput, canvas = { width: 1086, height: 1448 }, sourceCanvas = {}) {
  const anchors = normalizeAnchors(anchorsInput);
  const width = Number(sourceCanvas.width) || canvas.width || 1086;
  const height = Number(sourceCanvas.height) || canvas.height || 1448;
  return buildRigManifest({
    source: 'photo',
    canvas,
    anchors: {
      leftEye: { x: anchors.leftEye.x * width, y: anchors.leftEye.y * height },
      rightEye: { x: anchors.rightEye.x * width, y: anchors.rightEye.y * height },
      mouth: { x: anchors.mouth.x * width, y: anchors.mouth.y * height },
      chin: { x: anchors.chin.x * width, y: anchors.chin.y * height },
    },
    landmarks: { points: [], width, height },
    rig: { type: 'manual-4pt', calibration: 'four-point' },
    textures: [{ role: 'source', width, height, format: 'image' }],
    extra: { calibration: { method: 'four-point', anchors } },
  });
}
