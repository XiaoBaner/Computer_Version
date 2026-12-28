// Versioned custom-avatar contract (PR67 §15.2 / §15.3 + Phase 3 upgrades).
// Pure data helpers shared by the v4 custom dialog, photo-fit, upload wizard and tests.
export const AVATAR_VERSION = 1;
export const RIG_MANIFEST_VERSION = 2;
export const AVATAR_SOURCES = Object.freeze(['photo', 'sculpt', 'preset', 'live2d']);
export const QUALITY_KEYS = Object.freeze([
  'faceConfidence', 'eyesScore', 'mouthScore', 'matteScore',
  'poseScore', 'occlusionScore', 'resolutionScore',
]);
export const EYELID_STATES = Object.freeze(['open', 'half', 'closed']);
export const MOUTH_SHAPES = Object.freeze(['closed', 'slightly_open', 'wide', 'round', 'pressed']);
export const RIG_TYPES = Object.freeze(['pr65-webgl2', 'manual-4pt', 'humanforge', 'canvas-preset', 'canvas-live2d']);

const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

/**
 * Local heuristic quality estimate from 468 MediaPipe face landmarks in pixel
 * coordinates (triples [x, y, z]). Thresholds mirror photo-fit's validation
 * gates; this is not a calibrated confidence score.
 */
export function qualityFromFace({ points, width, height, faceCount = 1, matteScore = 0 } = {}) {
  const issues = [];
  if (!Array.isArray(points) || points.length < 468 || !(width > 0) || !(height > 0)) {
    return {
      quality: {
        faceConfidence: 0, eyesScore: 0, mouthScore: 0, matteScore: 0,
        poseScore: 0, occlusionScore: 0, resolutionScore: 0,
      },
      issues: ['没有取得完整的 468 点五官定位'],
    };
  }
  const d = (a, b) => Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1]);
  const w = d(234, 454);
  const h = d(10, 152);
  const safeW = Math.max(w, 1);
  const safeH = Math.max(h, 1);
  const tilt = Math.abs(points[33][1] - points[263][1]) / safeW;
  const yawAsym = Math.abs(d(1, 234) - d(1, 454)) / safeW;
  const eyeOpen = Math.min(d(159, 145), d(386, 374)) / safeW;
  const aspect = h / safeW;
  const mouthWidth = d(61, 291);
  const mouthRatio = mouthWidth > 0 ? d(13, 14) / mouthWidth : 1;
  if (faceCount !== 1) issues.push(faceCount === 0 ? '没有检测到人脸' : '检测到多张人脸');
  if (w < 96 || h < 112) issues.push('脸部像素不足，请使用更清晰的近照');
  if (tilt > 0.16) issues.push('脸部倾斜较大，请平视镜头');
  if (yawAsym > 0.18) issues.push('脸部朝向偏侧，请使用正面照');
  if (aspect < 0.89 || aspect > 1.7) issues.push('脸部比例异常，请使用正面平视照片');
  if (eyeOpen < 0.023) issues.push('双眼闭合或遮挡，请睁眼拍摄');
  if (!(mouthWidth > 0)) issues.push('嘴角定位异常，请使用正脸清晰照片重拍');
  else if (mouthRatio > 0.2) issues.push('嘴唇张开幅度较大，请自然合拢');
  const poseScore = clamp01(1 - Math.max(tilt / 0.16, yawAsym / 0.18));
  const eyesScore = clamp01(eyeOpen / 0.023);
  const mouthScore = mouthWidth > 0 ? clamp01(1 - Math.max(0, mouthRatio - 0.2) / 0.2) : 0;
  const occlusionScore = clamp01(Math.min(eyesScore, mouthScore));
  const resolutionScore = clamp01(Math.min(w / 96, h / 112));
  const faceConfidence = faceCount === 1
    ? clamp01(0.5 + 0.2 * poseScore + 0.15 * occlusionScore + 0.15 * resolutionScore)
    : 0;
  return {
    quality: {
      faceConfidence, eyesScore, mouthScore, matteScore: clamp01(matteScore),
      poseScore, occlusionScore, resolutionScore,
    },
    issues,
  };
}

function digestPoints(points, width, height) {
  if (!Array.isArray(points) || !points.length) return 'none';
  let hash = 2166136261;
  const scale = Math.max(width || 1, height || 1);
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i] || [];
    const isArray = Array.isArray(p);
    const coords = isArray ? [p[0], p[1], p[2] || 0] : [p?.x, p?.y, p?.z || 0];
    for (const value of coords) {
      // Photo landmarks are pixels; object anchors (Live2D / manual) are normalized 0..1.
      const q = isArray ? Math.round((Number(value) || 0) / scale * 1000) : Math.round((Number(value) || 0) * 1e6);
      hash ^= (q & 0xffff);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
  }
  return 'fnv1a-' + hash.toString(16).padStart(8, '0');
}

/** Build a complete RigManifest for photo / manual-4pt / sculpt / preset / live2d sources. */
export function buildRigManifest({
  source = 'preset', canvas = {}, anchors = {}, landmarks = {}, rig = {}, textures = [],
  extra = {}, recipe = null, base = null, avatarMeta = {},
} = {}) {
  if (!AVATAR_SOURCES.includes(source)) throw new Error('invalid avatar source');
  const type = rig.type || (source === 'photo' ? 'pr65-webgl2'
    : source === 'sculpt' ? 'humanforge'
    : source === 'live2d' ? 'canvas-live2d' : 'canvas-preset');
  if (!RIG_TYPES.includes(type)) throw new Error('invalid rig type');
  const width = Number(canvas.width) || 1086;
  const height = Number(canvas.height) || 1448;
  const points = Array.isArray(landmarks.points) ? landmarks.points : [];
  const normalizedAnchors = {};
  for (const key of ['leftEye', 'rightEye', 'mouth', 'chin', 'center']) {
    const value = anchors[key] || avatarMeta.anchors?.[key];
    if (value && Number.isFinite(Number(value.x)) && Number.isFinite(Number(value.y))) {
      normalizedAnchors[key] = { x: Number(value.x), y: Number(value.y) };
    }
  }
  if (!Object.keys(normalizedAnchors).length && points.length >= 468) {
    normalizedAnchors.leftEye = { x: points[33][0], y: points[33][1] };
    normalizedAnchors.rightEye = { x: points[263][0], y: points[263][1] };
    normalizedAnchors.mouth = { x: (points[13][0] + points[14][0]) / 2, y: (points[13][1] + points[14][1]) / 2 };
    normalizedAnchors.chin = { x: points[152][0], y: points[152][1] };
  }
  const digest = digestPoints(points.length ? points : Object.values(normalizedAnchors), width, height);
  const manifest = {
    type,
    version: RIG_MANIFEST_VERSION,
    source,
    canvas: { width, height },
    anchors: normalizedAnchors,
    landmarks: {
      count: points.length,
      digest,
      width: Number(landmarks.width) || width,
      height: Number(landmarks.height) || height,
    },
    rig: {
      mesh: source === 'sculpt' ? 'humanforge-head' : source === 'preset' ? 'preset-canvas'
        : source === 'live2d' ? 'live2d-procedural' : 'face-tessellation-mantle',
      eyes: source === 'live2d' ? 'procedural-eyelids' : 'dual-iris-lids',
      mouth: source === 'live2d' ? 'procedural-mouth' : 'lip-contour',
      ...(rig || {}),
    },
    eyelids: [...EYELID_STATES],
    mouths: [...MOUTH_SHAPES],
    textures: Array.isArray(textures) && textures.length ? textures.map((t) => ({ ...t })) : [
      { role: source === 'photo' || source === 'live2d' ? 'face' : 'canvas', width, height,
        format: source === 'photo' ? 'canvas-photo' : source === 'live2d' ? 'canvas-live2d' : 'canvas-webgl2' },
    ],
    ...extra,
  };
  if (recipe) manifest.recipe = recipe;
  if (base) manifest.base = base;
  return manifest;
}

export function validateRigManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') return { ok: false, errors: ['not an object'] };
  if (manifest.version !== RIG_MANIFEST_VERSION) errors.push('version');
  if (!RIG_TYPES.includes(manifest.type)) errors.push('type');
  if (!AVATAR_SOURCES.includes(manifest.source)) errors.push('source');
  if (manifest.source === 'live2d' && manifest.type !== 'canvas-live2d') errors.push('type');
  if (!manifest.canvas || !(manifest.canvas.width > 0) || !(manifest.canvas.height > 0)) errors.push('canvas');
  if (!manifest.anchors || typeof manifest.anchors !== 'object') errors.push('anchors');
  if (manifest.source === 'live2d') {
    for (const key of ['leftEye', 'rightEye', 'mouth']) {
      const point = manifest.anchors?.[key];
      const x = Number(point?.x), y = Number(point?.y);
      if (!point || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
        errors.push('anchors.' + key);
      }
    }
  }
  if (!manifest.landmarks || typeof manifest.landmarks !== 'object' || typeof manifest.landmarks.digest !== 'string') errors.push('landmarks');
  if (!manifest.rig || typeof manifest.rig !== 'object') errors.push('rig');
  if (!Array.isArray(manifest.eyelids) || !EYELID_STATES.every((s) => manifest.eyelids.includes(s))) errors.push('eyelids');
  if (!Array.isArray(manifest.mouths) || !MOUTH_SHAPES.every((s) => manifest.mouths.includes(s))) errors.push('mouths');
  if (!Array.isArray(manifest.textures) || !manifest.textures.length) errors.push('textures');
  return { ok: errors.length === 0, errors };
}

/** A007 / spec 04 §3.2.1: subject evidence must carry the measured thresholds, not just a flag. */
export function subjectEvidenceOk(subject) {
  return !!subject && subject.ok === true
    && Number(subject.centralCoverage) >= 0.9
    && Number(subject.componentRatio) >= 0.85
    && Number(subject.minComponentCoverage) >= 0.8;
}

export function buildAvatarContract({
  avatarId, source, sourceImage = '', previewImage = '', transparentAsset = '',
  landmarks = {}, rigManifest = {}, quality = {}, detection = null,
} = {}) {
  if (!avatarId || typeof avatarId !== 'string') throw new Error('avatarId is required');
  if (!AVATAR_SOURCES.includes(source)) throw new Error('invalid avatar source');
  const normalized = {};
  for (const key of QUALITY_KEYS) normalized[key] = clamp01(quality[key]);
  const manifest = rigManifest && typeof rigManifest === 'object' && Object.keys(rigManifest).length
    ? rigManifest : buildRigManifest({ source, landmarks });
  const record = {
    avatarId,
    version: AVATAR_VERSION,
    source,
    sourceImage: typeof sourceImage === 'string' ? sourceImage : '',
    previewImage: typeof previewImage === 'string' ? previewImage : '',
    transparentAsset: typeof transparentAsset === 'string' ? transparentAsset : '',
    landmarks: landmarks && typeof landmarks === 'object' ? landmarks : {},
    rigManifest: manifest,
    quality: normalized,
  };
  if (detection && typeof detection === 'object') {
    let subject = null;
    if (detection.subject && typeof detection.subject === 'object') {
      try { subject = JSON.parse(JSON.stringify(detection.subject)); } catch (error) { subject = null; }
    }
    record.detection = {
      manual: detection.manual === true,
      checks: detection.checks && typeof detection.checks === 'object' ? { ...detection.checks } : {},
      ...(Array.isArray(detection.issues) ? { issues: detection.issues.slice(0, 20) } : {}),
      ...(subject ? { subject } : {}),
    };
  }
  return record;
}

/** Detect manual four-point remains even when flags/type were tampered with. */
export function manualPhotoEvidence(record) {
  const manifest = record?.rigManifest || {};
  return record?.manual === true
    || record?.detection?.manual === true
    || manifest.type === 'manual-4pt'
    || manifest.calibration?.method === 'four-point'
    || manifest.rig?.calibration === 'four-point';
}

/** A saved photo record is restorable only when its auto matte/rig/subject evidence passed. */
export function photoRestoreGate(record) {
  if (!record || record.source !== 'photo' || typeof record.transparentAsset !== 'string'
      || !record.transparentAsset) return { ok: false, reason: 'missing_asset' };
  if (manualPhotoEvidence(record)) {
    return { ok: false, reason: 'manual_fallback' };
  }
  const points = record.landmarks?.points;
  if (!Array.isArray(points) || points.length < 468
      || points.some((p) => !Array.isArray(p) || p.length < 2
        || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1])))) {
    return { ok: false, reason: 'missing_landmarks' };
  }
  const checks = record.detection?.checks;
  if (!checks || checks.matteEdge !== true) {
    return { ok: false, reason: 'missing_detection_checks' };
  }
  if (checks.mouthRig !== true) return { ok: false, reason: 'missing_binding' };
  if (!(Number(record.quality?.matteScore) > 0)) return { ok: false, reason: 'matte_not_verified' };
  const subject = record.detection?.subject;
  if (!subjectEvidenceOk(subject)) {
    return { ok: false, reason: (subject && subject.reason) || 'subject_not_verified' };
  }
  const manifest = record.rigManifest;
  if (!manifest || typeof manifest !== 'object' || manifest.type !== 'pr65-webgl2'
      || manifest.version !== RIG_MANIFEST_VERSION) {
    return { ok: false, reason: 'missing_binding' };
  }
  const checked = validateRigManifest(manifest);
  if (!checked.ok) return { ok: false, reason: 'missing_binding', errors: checked.errors };
  return { ok: true, reason: null };
}

/** A saved Live2D-style record is restorable when its cutout asset and 2D rig manifest are intact. */
export function live2dRestoreGate(record) {
  if (!record || record.source !== 'live2d') return { ok: false, reason: 'wrong_source' };
  const asset = record.transparentAsset;
  if (typeof asset !== 'string' || !/^data:image\/(png|webp|jpeg);base64,/.test(asset)) {
    return { ok: false, reason: 'missing_asset' };
  }
  const manifest = record.rigManifest;
  if (!manifest || typeof manifest !== 'object' || manifest.type !== 'canvas-live2d'
      || manifest.version !== RIG_MANIFEST_VERSION) {
    return { ok: false, reason: 'missing_binding' };
  }
  const checked = validateRigManifest(manifest);
  if (!checked.ok) return { ok: false, reason: 'missing_binding', errors: checked.errors };
  const anchors = record.landmarks?.anchors || manifest.anchors || record.anchors;
  if (!anchors || typeof anchors !== 'object') return { ok: false, reason: 'missing_anchors' };
  for (const key of ['leftEye', 'rightEye', 'mouth']) {
    const point = anchors[key];
    const x = Number(point?.x), y = Number(point?.y);
    if (!point || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      return { ok: false, reason: 'missing_anchors' };
    }
  }
  if (!(manifest.canvas.width > 0) || !(manifest.canvas.height > 0)) {
    return { ok: false, reason: 'invalid_canvas' };
  }
  return { ok: true, reason: null };
}

export function validateAvatarContract(record) {
  const errors = [];
  if (!record || typeof record !== 'object') return { ok: false, errors: ['not an object'] };
  if (typeof record.avatarId !== 'string' || !record.avatarId) errors.push('avatarId');
  if (record.version !== AVATAR_VERSION) errors.push('version');
  if (!AVATAR_SOURCES.includes(record.source)) errors.push('source');
  for (const key of ['sourceImage', 'previewImage', 'transparentAsset']) {
    if (typeof record[key] !== 'string') errors.push(key);
  }
  for (const key of ['landmarks', 'rigManifest', 'quality']) {
    if (!record[key] || typeof record[key] !== 'object') errors.push(key);
  }
  if (record.rigManifest && typeof record.rigManifest === 'object') {
    if (typeof record.rigManifest.type !== 'string' || !record.rigManifest.type) errors.push('rigManifest.type');
    if (record.rigManifest.version === RIG_MANIFEST_VERSION) {
      const checked = validateRigManifest(record.rigManifest);
      for (const item of checked.errors) errors.push('rigManifest.' + item);
    }
  }
  if (record.quality) {
    // New records carry all 7 keys; older 4-key records stay valid for restore.
    for (const key of QUALITY_KEYS) {
      if (record.quality[key] === undefined) continue;
      const value = record.quality[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        errors.push('quality.' + key);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function qualitySummary(quality) {
  if (!quality) return '';
  const pct = (value) => Math.round(clamp01(value) * 100) + '%';
  return '人脸 ' + pct(quality.faceConfidence) + ' · 眼睛 ' + pct(quality.eyesScore)
    + ' · 嘴部 ' + pct(quality.mouthScore) + ' · 抠图 ' + pct(quality.matteScore)
    + ' · 姿态 ' + pct(quality.poseScore) + ' · 遮挡 ' + pct(quality.occlusionScore)
    + ' · 清晰度 ' + pct(quality.resolutionScore);
}
