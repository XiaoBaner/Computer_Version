// Versioned custom-avatar contract (PR67 §15.2 / §15.3).
// Pure data helpers shared by the v4 custom dialog, photo-fit and tests.
export const AVATAR_VERSION = 1;
export const AVATAR_SOURCES = Object.freeze(['photo', 'sculpt', 'preset']);
export const QUALITY_KEYS = Object.freeze([
  'faceConfidence', 'poseScore', 'occlusionScore', 'resolutionScore',
]);

const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

/**
 * Estimate quality from 468 MediaPipe face landmarks in pixel coordinates
 * (triples [x, y, z]). Thresholds mirror photo-fit's validation gates; these
 * are local heuristics, not a calibrated confidence score.
 */
export function qualityFromFace({ points, width, height, faceCount = 1 } = {}) {
  const issues = [];
  if (!Array.isArray(points) || points.length < 468 || !(width > 0) || !(height > 0)) {
    return {
      quality: { faceConfidence: 0, poseScore: 0, occlusionScore: 0, resolutionScore: 0 },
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
  const mouthRatio = d(13, 14) / Math.max(d(61, 291), 1);
  if (faceCount !== 1) issues.push(faceCount === 0 ? '没有检测到人脸' : '检测到多张人脸');
  if (w < 96 || h < 112) issues.push('脸部像素不足，请使用更清晰的近照');
  if (tilt > 0.16) issues.push('脸部倾斜较大，请平视镜头');
  if (yawAsym > 0.18) issues.push('脸部朝向偏侧，请使用正面照');
  if (eyeOpen < 0.023) issues.push('双眼闭合或遮挡，请睁眼拍摄');
  if (mouthRatio > 0.2) issues.push('嘴唇张开幅度较大，请自然合拢');
  const poseScore = clamp01(1 - Math.max(tilt / 0.16, yawAsym / 0.18));
  const eyeScore = clamp01(eyeOpen / 0.023);
  const mouthScore = clamp01(1 - Math.max(0, mouthRatio - 0.2) / 0.2);
  const occlusionScore = clamp01(Math.min(eyeScore, mouthScore));
  const resolutionScore = clamp01(Math.min(w / 96, h / 112));
  const faceConfidence = faceCount === 1
    ? clamp01(0.5 + 0.2 * poseScore + 0.15 * occlusionScore + 0.15 * resolutionScore)
    : 0;
  return {
    quality: { faceConfidence, poseScore, occlusionScore, resolutionScore },
    issues,
  };
}

export function buildAvatarContract({
  avatarId, source, sourceImage = '', previewImage = '', transparentAsset = '',
  landmarks = {}, rigManifest = {}, quality = {},
} = {}) {
  if (!avatarId || typeof avatarId !== 'string') throw new Error('avatarId is required');
  if (!AVATAR_SOURCES.includes(source)) throw new Error('invalid avatar source');
  const normalized = {};
  for (const key of QUALITY_KEYS) normalized[key] = clamp01(quality[key]);
  return {
    avatarId,
    version: AVATAR_VERSION,
    source,
    sourceImage: typeof sourceImage === 'string' ? sourceImage : '',
    previewImage: typeof previewImage === 'string' ? previewImage : '',
    transparentAsset: typeof transparentAsset === 'string' ? transparentAsset : '',
    landmarks: landmarks && typeof landmarks === 'object' ? landmarks : {},
    rigManifest: rigManifest && typeof rigManifest === 'object' ? rigManifest : {},
    quality: normalized,
  };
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
  if (record.quality) {
    for (const key of QUALITY_KEYS) {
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
  return '人脸 ' + pct(quality.faceConfidence) + ' · 姿态 ' + pct(quality.poseScore)
    + ' · 遮挡 ' + pct(quality.occlusionScore) + ' · 清晰度 ' + pct(quality.resolutionScore);
}
