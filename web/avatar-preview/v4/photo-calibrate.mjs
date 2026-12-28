// Four-point manual calibration fallback for photos where automatic face
// detection fails (no face / multiple faces / closed eyes / tilt / matte).
// Pure geometry helpers + a lightweight 2D fallback rig compatible with
// portraits.mjs (`draw(c, pose, amount)`, `thumbnail(c)`, `pause`, `dispose`, `framing`).
import { framingFor } from '../portrait-rig.mjs';
import { buildRigManifest } from './avatar-contract.mjs';
import { paintPortraitEyes } from './portrait-eyes.mjs';
import { paintPortraitLips } from './portrait-lips.mjs';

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
  const at = (a, b = a) => ({
    x: clamp01((points[a][0] + points[b][0]) / (2 * width)),
    y: clamp01((points[a][1] + points[b][1]) / (2 * height)),
  });
  return normalizeAnchors({
    leftEye: at(159, 145), rightEye: at(386, 374),
    mouth: at(13, 14),
    chin: at(152),
  });
}

// Rotate and scale the source once so both pupils lie on the same baseline.
// Keep the actual mouth position (it need not be on the eye bisector). All
// texture samples and warps then use this common, unanimated coordinate space.
export function createCalibratedPortrait(source, anchorsInput, { width = 1086, height = 1448 } = {}) {
  const anchors = normalizeAnchors(anchorsInput);
  const sw = Number(source?.naturalWidth || source?.width) || 1;
  const sh = Number(source?.naturalHeight || source?.height) || 1;
  const dx = (anchors.rightEye.x - anchors.leftEye.x) * sw;
  const dy = (anchors.rightEye.y - anchors.leftEye.y) * sh;
  const midX = (anchors.leftEye.x + anchors.rightEye.x) * sw / 2;
  const midY = (anchors.leftEye.y + anchors.rightEye.y) * sh / 2;
  const x = width / 2, y = height * .39, span = width * .26;
  const scale = span / Math.max(1, Math.hypot(dx, dy));
  const angle = -Math.atan2(dy, dx);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const project = point => {
    const u = (point.x * sw - midX) * scale;
    const v = (point.y * sh - midY) * scale;
    return { x: x + u * cos - v * sin, y: y + u * sin + v * cos };
  };
  const mouthDst = project(anchors.mouth);
  const chinDst = project(anchors.chin);
  const face = { x, y, span, mouth: mouthDst.y, radius: span * .38, arc: span * .03 };
  const lips = { ...face, x: mouthDst.x };
  let texture = null, disposed = false;

  function baseTexture() {
    if (texture) return texture;
    const base = document.createElement('canvas');
    base.width = width;
    base.height = height;
    const c = base.getContext('2d');
    c.translate(x, y);
    c.rotate(angle);
    c.scale(scale, scale);
    c.translate(-midX, -midY);
    c.imageSmoothingQuality = 'high';
    c.drawImage(source, 0, 0, sw, sh);
    texture = base;
    return texture;
  }

  function paint(c, pose = {}, amount) {
    if (disposed || !c) return false;
    const base = baseTexture();
    const w = c.canvas.width, h = c.canvas.height;
    c.save();
    try {
      c.clearRect(0, 0, w, h);
      c.scale(w / width, h / height);
      c.drawImage(base, 0, 0);
      paintPortraitEyes(c, base, face, pose);
      paintPortraitLips(c, base, lips, pose, amount ?? pose.mouthLevel);
    } finally {
      c.restore();
    }
    return true;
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
      if (disposed || !c) return;
      const { width: w, height: h } = c.canvas;
      const size = Math.min(width, height, span * 3.3);
      c.clearRect(0, 0, w, h);
      c.drawImage(baseTexture(), x - size / 2, y - size * .42, size, size, 0, 0, w, h);
    },
    draw: paint,
    renderPreview: paint,
    pause() {},
    dispose() {
      disposed = true;
      if (texture) texture.width = texture.height = 1;
      texture = null;
    },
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
