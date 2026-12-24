// Local, single-frame reconstruction. Only the render rig lives past generation.
import { createPortrait } from "./portrait-rig.mjs";
import { buildRigManifest, qualityFromFace } from "./v4/avatar-contract.mjs";
import { RenderError, RENDER_ERROR_CODES, normalizeRenderError, assertFrameVisible } from "./v4/avatar-errors.mjs";

const SUBJECT_CENTERS = Object.freeze([
  { key: 'leftEye', a: 33, b: 133 },
  { key: 'rightEye', a: 362, b: 263 },
  { key: 'nose', a: 1, b: 1 },
  { key: 'mouth', a: 13, b: 14 },
]);
export const SUBJECT_THRESHOLDS = Object.freeze({
  coverage: 0.9, componentCoverage: 0.8, componentRatio: 0.85,
});

export function throwIfAborted(signal) {
  if (!signal || typeof signal.aborted !== 'boolean' || !signal.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  const error = signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
  throw error;
}

function subjectReasonMessage(reason) {
  switch (reason) {
    case 'subject_landmarks_invalid':
      return '前景抠图未通过：缺少完整的脸部定位点，无法确认主体，请更换正面清晰单人照后重新自动检测。';
    case 'subject_out_of_bounds':
      return '前景抠图未通过：脸部定位超出画面，无法确认主体，请更换正面清晰单人照后重新自动检测。';
    case 'subject_face_missing':
      return '前景抠图未通过：脸部眼鼻口位置没有对应前景主体，仅背景块不能作为照片数字人。';
    case 'subject_disconnected':
      return '前景抠图未通过：脸部区域被分割成多个片段，无法确认同一前景主体。';
    case 'subject_fragmented':
      return '前景抠图未通过：主要人物不足全图前景的 85%，背景块或碎片过多。';
    default:
      return '前景抠图未通过：无法确认前景主体与脸部位置一致。';
  }
}

/**
 * Subject-consistency gate measured on the FINAL transparent canvas (spec 04 §3.2.1).
 * Four circles at the left/right eye, nose tip and mouth must each be >=90% foreground;
 * one and the same 8-connected component must cover >=80% of every circle and >=85%
 * of all foreground. `data` is RGBA pixel data; `points` are the 468 landmark points in
 * the same pixel coordinate space as the canvas.
 */
export function checkSubjectConsistency(data, width, height, points) {
  const base = {
    ok: false, reason: 'subject_landmarks_invalid',
    radius: 0, faceWidth: 0, circles: [],
    centralCoverage: 0, componentRatio: 0, minComponentCoverage: 0,
    foreground: 0, components: 0,
  };
  if (!data || !(width > 0) || !(height > 0) || !Array.isArray(points) || points.length < 468) return base;
  let faceWidth;
  try {
    const a = points[234], b = points[454];
    if (!a || !b) return base;
    const ax = Number(a[0]), ay = Number(a[1]), bx = Number(b[0]), by = Number(b[1]);
    if (![ax, ay, bx, by].every(Number.isFinite)) return base;
    faceWidth = Math.hypot(ax - bx, ay - by);
  } catch (error) {
    return base;
  }
  if (!(faceWidth > 0) || !Number.isFinite(faceWidth)) return base;
  const radius = Math.max(2, Math.round(0.03 * faceWidth));
  const centers = [];
  for (const def of SUBJECT_CENTERS) {
    const pa = points[def.a], pb = points[def.b];
    if (!pa || !pb) return { ...base, radius, faceWidth };
    const cx = (Number(pa[0]) + Number(pb[0])) / 2;
    const cy = (Number(pa[1]) + Number(pb[1])) / 2;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return { ...base, radius, faceWidth };
    centers.push({ key: def.key, cx, cy });
  }

  const totalPixels = width * height;
  const fg = new Uint8Array(totalPixels);
  let foreground = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if (data[i * 4 + 3] > 128) { fg[i] = 1; foreground += 1; }
  }
  const labels = new Int32Array(totalPixels);
  const sizes = [0];
  const stack = new Int32Array(totalPixels);
  let components = 0;
  for (let start = 0; start < totalPixels; start += 1) {
    if (!fg[start] || labels[start]) continue;
    components += 1;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = components;
    let size = 0;
    while (sp > 0) {
      const idx = stack[--sp];
      size += 1;
      const x = idx % width, y = (idx - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const n = ny * width + nx;
          if (fg[n] && !labels[n]) { labels[n] = components; stack[sp++] = n; }
        }
      }
    }
    sizes.push(size);
  }

  for (const c of centers) {
    if (c.cx - radius < 0 || c.cx + radius > width || c.cy - radius < 0 || c.cy + radius > height) {
      return { ...base, reason: 'subject_out_of_bounds', radius, faceWidth, foreground, components };
    }
  }

  const circleLabelTotals = new Map();
  const circles = centers.map((c) => {
    let raster = 0, covered = 0;
    const labelCounts = new Map();
    const x0 = Math.max(0, Math.floor(c.cx - radius));
    const x1 = Math.min(width - 1, Math.ceil(c.cx + radius));
    const y0 = Math.max(0, Math.floor(c.cy - radius));
    const y1 = Math.min(height - 1, Math.ceil(c.cy + radius));
    const r2 = radius * radius;
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const dx = x + 0.5 - c.cx, dy = y + 0.5 - c.cy;
        if (dx * dx + dy * dy > r2) continue;
        raster += 1;
        const idx = y * width + x;
        if (!fg[idx]) continue;
        covered += 1;
        const label = labels[idx];
        if (label) {
          labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
          circleLabelTotals.set(label, (circleLabelTotals.get(label) || 0) + 1);
        }
      }
    }
    return {
      key: c.key, cx: c.cx, cy: c.cy, raster, foreground: covered,
      coverage: raster ? covered / raster : 0, labelCounts,
    };
  });

  let dominantLabel = 0, dominantInCircles = 0;
  for (const [label, count] of circleLabelTotals.entries()) {
    if (count > dominantInCircles || (count === dominantInCircles && sizes[label] > sizes[dominantLabel])) {
      dominantLabel = label;
      dominantInCircles = count;
    }
  }
  if (!dominantLabel && components > 0) {
    // No foreground at the face circles: still report the connected share of the
    // existing foreground (e.g. a single background rectangle is 100% connected).
    for (let label = 1; label <= components; label += 1) {
      if (sizes[label] > (dominantLabel ? sizes[dominantLabel] : 0)) dominantLabel = label;
    }
  }
  const dominantSize = dominantLabel ? sizes[dominantLabel] : 0;
  const finalCircles = circles.map((circle) => {
    const same = dominantLabel ? (circle.labelCounts.get(dominantLabel) || 0) : 0;
    return {
      key: circle.key, cx: circle.cx, cy: circle.cy, raster: circle.raster,
      foreground: circle.foreground, coverage: circle.coverage,
      componentCoverage: circle.raster ? same / circle.raster : 0,
    };
  });
  const centralCoverage = finalCircles.length ? Math.min(...finalCircles.map((c) => c.coverage)) : 0;
  const minComponentCoverage = finalCircles.length ? Math.min(...finalCircles.map((c) => c.componentCoverage)) : 0;
  const componentRatio = foreground ? dominantSize / foreground : 0;
  const result = {
    ok: true, reason: null, radius, faceWidth, circles: finalCircles,
    centralCoverage, componentRatio, minComponentCoverage, foreground, components,
  };
  if (centralCoverage < SUBJECT_THRESHOLDS.coverage) {
    result.ok = false;
    result.reason = 'subject_face_missing';
    result.weakest = finalCircles.filter((c) => c.coverage < SUBJECT_THRESHOLDS.coverage).map((c) => c.key);
    return result;
  }
  if (minComponentCoverage < SUBJECT_THRESHOLDS.componentCoverage) {
    result.ok = false;
    result.reason = 'subject_disconnected';
    return result;
  }
  if (componentRatio < SUBJECT_THRESHOLDS.componentRatio) {
    result.ok = false;
    result.reason = 'subject_fragmented';
    return result;
  }
  return result;
}

/**
 * Structured face inspection used by both the legacy validator and the v4
 * detection wizard. Never throws: returns per-check pass/fail plus issues.
 */
const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

const KEY_REGION_DEFS = Object.freeze([
  { key: 'leftEye', label: '左眼', points: [33, 133] },
  { key: 'rightEye', label: '右眼', points: [362, 263] },
  { key: 'nose', label: '鼻部', points: [1] },
  { key: 'mouth', label: '嘴部', points: [13, 14] },
]);

/** Four key-region circle centers/radii derived from the 468 face landmarks. */
export function subjectRegionCenters(points) {
  if (!Array.isArray(points) || points.length < 468) return null;
  const at = (index) => {
    const point = points[index];
    if (!point || !Number.isFinite(Number(point[0])) || !Number.isFinite(Number(point[1]))) return null;
    return { x: Number(point[0]), y: Number(point[1]) };
  };
  const leftCheek = at(234), rightCheek = at(454);
  if (!leftCheek || !rightCheek) return null;
  const faceWidth = Math.hypot(rightCheek.x - leftCheek.x, rightCheek.y - leftCheek.y);
  if (!(faceWidth > 0)) return null;
  const radius = Math.max(2, Math.round(0.03 * faceWidth));
  const centers = {};
  for (const def of KEY_REGION_DEFS) {
    const list = def.points.map(at);
    if (list.some((point) => !point)) return null;
    const x = list.reduce((sum, point) => sum + point.x, 0) / list.length;
    const y = list.reduce((sum, point) => sum + point.y, 0) / list.length;
    centers[def.key] = { label: def.label, center: { x, y } };
  }
  return { faceWidth, radius, regions: centers };
}

/**
 * Subject consistency on the final transparent canvas (spec 3.2.1 / A024):
 * each key-region circle must be >=90% foreground; the same largest
 * 8-connected foreground component must fill >=80% of every circle and
 * >=85% of all foreground. Empty/transparent, hollowed eyes/nose/mouth,
 * half faces, floating features and equal-area background blocks fail.
 */
export function inspectSubjectConsistency({ data, width, height, points } = {}) {
  const w = Number(width) | 0, h = Number(height) | 0;
  const base = {
    ok: false, reason: 'invalid_input', reasons: [], regions: {},
    subjectShare: 0, subjectArea: 0, foregroundArea: 0, componentCount: 0,
    faceWidth: 0, radius: 0,
  };
  if (!data || !(w > 0) || !(h > 0) || data.length < w * h * 4) return base;
  const geometry = subjectRegionCenters(points);
  if (!geometry) return { ...base, reason: 'invalid_points', reasons: ['invalid_points'] };
  const total = w * h;
  const foreground = new Uint8Array(total);
  let foregroundArea = 0;
  for (let i = 0, p = 3; i < total; i += 1, p += 4) {
    if (data[p] > 128) { foreground[i] = 1; foregroundArea += 1; }
  }
  if (!foregroundArea) {
    return {
      ...base, faceWidth: geometry.faceWidth, radius: geometry.radius,
      reason: 'empty_foreground', reasons: ['empty_foreground'],
      regions: Object.fromEntries(KEY_REGION_DEFS.map((def) => [def.key, {
        label: def.label, center: geometry.regions[def.key].center, radius: geometry.radius,
        inBounds: true, foregroundRatio: 0, componentRatio: 0, ok: false,
      }])),
    };
  }
  // 8-connected components over all foreground pixels.
  const labels = new Int32Array(total);
  const queue = new Int32Array(foregroundArea);
  let label = 0, subjectLabel = 0, subjectArea = 0;
  for (let start = 0; start < total; start += 1) {
    if (!foreground[start] || labels[start]) continue;
    label += 1;
    let head = 0, tail = 0;
    labels[start] = label;
    queue[tail++] = start;
    while (head < tail) {
      const current = queue[head++];
      const cy = (current / w) | 0, cx = current - cy * w;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const next = ny * w + nx;
          if (foreground[next] && !labels[next]) { labels[next] = label; queue[tail++] = next; }
        }
      }
    }
    if (tail > subjectArea) { subjectArea = tail; subjectLabel = label; }
  }
  const subjectShare = subjectArea / foregroundArea;
  const regions = {};
  const reasons = [];
  const failReasons = new Set();
  for (const def of KEY_REGION_DEFS) {
    const { center } = geometry.regions[def.key];
    const r = geometry.radius;
    const cx = center.x, cy = center.y;
    const inBounds = Number.isFinite(cx) && Number.isFinite(cy)
      && cx - r >= 0 && cx + r <= w - 1 && cy - r >= 0 && cy + r <= h - 1;
    let raster = 0, fgCount = 0, mainCount = 0;
    if (inBounds) {
      const x0 = Math.ceil(cx - r), x1 = Math.floor(cx + r);
      const y0 = Math.ceil(cy - r), y1 = Math.floor(cy + r);
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const dx = x - cx, dy = y - cy;
          if (dx * dx + dy * dy > r * r + 1e-9) continue;
          raster += 1;
          const index = y * w + x;
          if (foreground[index]) fgCount += 1;
          if (labels[index] === subjectLabel) mainCount += 1;
        }
      }
    }
    const foregroundRatio = raster ? fgCount / raster : 0;
    const componentRatio = raster ? mainCount / raster : 0;
    const regionOk = inBounds && foregroundRatio >= 0.9 && componentRatio >= 0.8;
    regions[def.key] = {
      label: def.label, center: { x: cx, y: cy }, radius: r, inBounds,
      raster, foregroundRatio, componentRatio, ok: regionOk,
    };
    if (!inBounds) failReasons.add('localization_incomplete');
    else if (foregroundRatio < 0.9) failReasons.add('key_region_missing');
    else if (componentRatio < 0.8) failReasons.add('subject_disconnected');
  }
  if (subjectShare < 0.85) failReasons.add('subject_share_insufficient');
  for (const key of ['localization_incomplete', 'key_region_missing', 'subject_share_insufficient', 'subject_disconnected']) {
    if (failReasons.has(key)) reasons.push(key);
  }
  const ok = reasons.length === 0;
  return {
    ok, reason: ok ? null : reasons[0], reasons, regions,
    subjectShare, subjectArea, foregroundArea, componentCount: label,
    faceWidth: geometry.faceWidth, radius: geometry.radius,
  };
}

export function subjectRejectionMessage(subject) {
  const bad = Object.entries(subject?.regions || {}).filter(([, region]) => !region.ok).map(([, region]) => region.label);
  const detail = bad.length ? '（' + bad.join('、') + '）' : '';
  switch (subject?.reason) {
    case 'localization_incomplete':
      return '关键区域定位不完整，五官超出画面。';
    case 'key_region_missing':
      return '关键区域' + detail + '前景缺失，眼睛、鼻子和嘴部必须完整保留。';
    case 'subject_share_insufficient':
      return '前景主体不唯一或占比不足（主体占全图前景 ' + Math.round((subject.subjectShare || 0) * 100) + '%），存在面积相近的其他前景块。';
    case 'subject_disconnected':
      return '关键区域' + detail + '与主前景不连通，口鼻或五官像是漂浮或残缺。';
    case 'empty_foreground':
      return '没有分离出人物前景。';
    default:
      return '主体一致性校验未通过。';
  }
}

/** Full transparent-asset verification used when restoring a saved photo. */
export function inspectTransparentAsset({ data, width, height, points } = {}) {
  const w = Number(width) | 0, h = Number(height) | 0;
  if (!data || !(w > 0) || !(h > 0) || data.length < w * h * 4) {
    return { ok: false, reason: 'invalid_asset', errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED };
  }
  let visible = 0, borderOpaque = 0, borderTotal = 0;
  const total = w * h;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const alpha = data[(y * w + x) * 4 + 3];
      if (alpha > 128) visible += 1;
      if (x === 0 || y === 0 || x === w - 1) {
        borderTotal += 1;
        if (alpha > 128) borderOpaque += 1;
      }
    }
  }
  const coverage = visible / Math.max(1, total);
  const borderRatio = borderOpaque / Math.max(1, borderTotal);
  const cornerAlpha = [0, w - 1, (h - 1) * w, h * w - 1].map((i) => data[i * 4 + 3]);
  const common = { coverage, borderRatio, cornerAlpha };
  if (coverage < 0.04) return { ok: false, reason: 'coverage_too_low', errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED, ...common };
  if (coverage > 0.94) return { ok: false, reason: 'coverage_too_high', errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED, ...common };
  if (!cornerAlpha.every((alpha) => alpha <= 16)) return { ok: false, reason: 'corners_opaque', errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED, ...common };
  if (borderRatio > 0.22) return { ok: false, reason: 'border_touching', errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED, ...common };
  const subject = inspectSubjectConsistency({ data, width: w, height: h, points });
  if (!subject.ok) {
    return {
      ok: false, reason: subject.reason, errorCode: RENDER_ERROR_CODES.ASSET_UNVERIFIED,
      subject, ...common,
    };
  }
  return { ok: true, reason: null, errorCode: null, subject, ...common };
}

/**
 * Structured face inspection used by both the legacy validator and the v4
 * detection wizard. Never throws: returns per-check pass/fail plus issues.
 */
const INSPECTION_KEYS = ['person', 'single', 'resolution', 'pose', 'eyes', 'mouth'];
const WIZARD_STEP_IDS = ['person', 'single', 'eyes', 'mouth', 'matteEdge', 'mouthRig', 'rigManifest'];

const finiteOrNull = (value) => {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const issueOf = (key, code, thresholdKey, direction, measured, limit, message) => ({
  key, code, thresholdKey, direction,
  measured: finiteOrNull(measured),
  limit: finiteOrNull(limit),
  message,
});

const wizardStep = (status, detail) => ({ status, detail });

/**
 * Structured face inspection used by both the legacy validator and the v4
 * detection wizard. Never throws: returns per-check pass/fail plus issues.
 * Checks that were not executed (for example eye/mouth after no face, two
 * faces or broken landmarks) stay `null` (untested) instead of being reported
 * as failed.
 */
export function inspectFace(faces, width, height) {
  const checks = Object.fromEntries(INSPECTION_KEYS.map((key) => [key, null]));
  const issues = [];
  const fail = (key, code, thresholdKey, direction, measured, limit, message) => {
    issues.push(issueOf(key, code, thresholdKey, direction, measured, limit, message));
  };
  if (!Array.isArray(faces) || !faces.length) {
    checks.person = false;
    checks.single = false;
    fail('person', 'face_not_found', 'faces>=1', 'below', 0, 1,
      '没看清脸部，请换一张清晰、光线均匀的正面照。');
    return { ok: false, checks, issues, points: null };
  }
  if (faces.length !== 1) {
    checks.person = true;
    checks.single = false;
    fail('single', 'multiple_faces', 'faces==1', 'above', faces.length, 1,
      '发现多张人脸，请换一张单人照。');
    return { ok: false, checks, issues, points: null };
  }
  checks.single = true;
  let p;
  try {
    const raw = faces[0];
    if (!Array.isArray(raw)) throw new Error('not_array');
    if (raw.length < 468) throw new Error('incomplete');
    p = raw.slice(0, 468).map(({ x, y, z }) => [x * width, y * height, -(Number(z) || 0) * width]);
  } catch (error) {
    checks.person = false;
    const incomplete = error?.message === 'incomplete' || error?.message === 'not_array';
    fail('person', incomplete ? 'landmarks_incomplete' : 'landmarks_invalid',
      'points==468', 'below', 0, 468, '五官定位失败，请换一张照片。');
    return { ok: false, checks, issues, points: null };
  }
  if (p.length !== 468) {
    checks.person = false;
    fail('person', 'landmarks_incomplete', 'points==468', 'below', p.length, 468,
      '五官定位失败，请换一张照片。');
    return { ok: false, checks, issues, points: null };
  }
  if (p.some((v) => !v.every(Number.isFinite))) {
    checks.person = false;
    fail('person', 'landmarks_non_finite', 'points finite', 'not_finite', null, null,
      '五官定位失败，请换一张照片。');
    return { ok: false, checks, issues, points: null };
  }
  checks.person = true;
  const d = (a, b) => Math.hypot(p[a][0] - p[b][0], p[a][1] - p[b][1]);
  const w = d(234, 454), h = d(10, 152);
  const safeW = Math.max(w, 1);
  const ratioW = w > 0 ? w : 1;

  // --- resolution / anchor bounds ---
  let resolutionOk = true;
  if (w < 96) {
    resolutionOk = false;
    fail('resolution', 'face_width_small', 'w>=96', 'below', w, 96,
      '脸部宽度不足，请靠近镜头或换用更清晰的近照。');
  }
  if (h < 112) {
    resolutionOk = false;
    fail('resolution', 'face_height_small', 'h>=112', 'below', h, 112,
      '脸部高度不足，请保留完整额头和下巴并换用更清晰的近照。');
  }
  if ([10, 152, 234, 454, 1, 33, 263, 159, 145, 386, 374, 61, 291, 13, 14]
    .some((i) => p[i][0] < 0 || p[i][0] >= width || p[i][1] < 0 || p[i][1] >= height)) {
    resolutionOk = false;
    fail('resolution', 'anchor_out_of_frame', 'anchors in frame', 'outside', null, null,
      '面部关键点超出画面，请保留完整额头、下巴和双颊后重拍。');
  }
  checks.resolution = resolutionOk;

  // --- pose geometry ---
  let poseOk = true;
  const yaw = Math.abs(d(1, 234) - d(1, 454)) / safeW;
  if (yaw > 0.18) {
    poseOk = false;
    fail('pose', 'yaw_asymmetry', 'yaw<=0.18', 'above', yaw, 0.18,
      '脸部朝向偏侧，请正面直视镜头后重拍。');
  }
  const tilt = Math.abs(p[33][1] - p[263][1]) / safeW;
  if (tilt > 0.16) {
    poseOk = false;
    fail('pose', 'eye_line_tilt', 'tilt<=0.16', 'above', tilt, 0.16,
      '双眼连线倾斜，请保持头部平视后重拍。');
  }
  const aspect = h / safeW;
  if (aspect < 0.89) {
    poseOk = false;
    fail('pose', 'face_aspect_low', 'h/w>=0.89', 'below', aspect, 0.89,
      '脸部横向偏宽或拍摄角度偏斜，请正面平视重拍。');
  }
  if (aspect > 1.7) {
    poseOk = false;
    fail('pose', 'face_aspect_high', 'h/w<=1.7', 'above', aspect, 1.7,
      '脸部纵向偏长或存在俯仰拍摄，请正面平视重拍。');
  }
  checks.pose = poseOk;

  // --- eye openness (each eye independently, never averaged) and mouth ---
  const eyeLimit = w * 0.023;
  const eyeLeft = d(159, 145), eyeRight = d(386, 374);
  let eyesOk = true;
  if (eyeLeft < eyeLimit) {
    eyesOk = false;
    fail('eyes', 'eye_left_closed', 'eyeOpen>=0.023w', 'below', eyeLeft / ratioW, 0.023,
      '左眼开度过小（疑似闭合或遮挡），请选择双眼睁开的照片，方便生成眨眼动作。');
  }
  if (eyeRight < eyeLimit) {
    eyesOk = false;
    fail('eyes', 'eye_right_closed', 'eyeOpen>=0.023w', 'below', eyeRight / ratioW, 0.023,
      '右眼开度过小（疑似闭合或遮挡），请选择双眼睁开的照片，方便生成眨眼动作。');
  }
  checks.eyes = eyesOk;

  const mouthWidth = d(61, 291);
  const lipGap = d(13, 14);
  let mouthOk = true;
  if (!(mouthWidth > 0)) {
    mouthOk = false;
    fail('mouth', 'mouth_corners_coincident', 'mouthWidth>0', 'not_above', mouthWidth, 0,
      '未能定位嘴角位置，请使用正脸清晰照片重拍。');
  } else if (lipGap > mouthWidth * 0.2) {
    mouthOk = false;
    fail('mouth', 'mouth_too_open', 'lipGap<=0.2*mouthWidth', 'above', lipGap / mouthWidth, 0.2,
      '请选择嘴唇自然合拢的照片，方便生成说话动作。');
  }
  checks.mouth = mouthOk;

  return { ok: issues.length === 0, checks, issues, points: p };
}

/** Map inspectFace checks to wizard step states without inventing failures. */
export function inspectionSteps(inspected, faceCount = 1) {
  const checks = inspected?.checks || {};
  let person;
  if (checks.person !== true) {
    const first = inspected?.issues?.[0];
    person = wizardStep('fail', first?.code === 'face_not_found' ? '未检测到人物' : '五官定位失败');
  } else if (checks.resolution === false) person = wizardStep('fail', '分辨率不足');
  else if (checks.pose === false) person = wizardStep('fail', '姿态偏斜');
  else if (checks.resolution === true && checks.pose === true) person = wizardStep('pass', '人物与画质通过');
  else person = wizardStep('untested', '未检测');
  const single = checks.single === true
    ? wizardStep('pass', '单人照')
    : wizardStep('fail', '检测到 ' + (Number(faceCount) || 0) + ' 张人脸');
  const eyes = checks.eyes === true ? wizardStep('pass', '双眼睁开')
    : checks.eyes === false ? wizardStep('fail', '眼睛闭合或遮挡')
      : wizardStep('untested', '未检测');
  const mouth = checks.mouth === true ? wizardStep('pass', '嘴唇自然合拢')
    : checks.mouth === false ? wizardStep('fail', '嘴部张开过大')
      : wizardStep('untested', '未检测');
  return {
    person, single, eyes, mouth,
    matteEdge: wizardStep('untested', '未检测'),
    mouthRig: wizardStep('untested', '未检测'),
    rigManifest: wizardStep('untested', '未检测'),
  };
}

export function validateFace(faces, width, height) {
  const result = inspectFace(faces, width, height);
  if (!result.ok) {
    const error = new Error(result.issues[0].message);
    error.detection = { checks: result.checks, issues: result.issues.map((i) => i.message), key: result.issues[0].key };
    throw error;
  }
  return result.points;
}

function matteFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function combineSubject(primary, other) {
  if (!primary) return other || null;
  if (!other) return primary;
  return {
    ...other, ...primary,
    ok: Boolean(primary.ok && other.ok),
    regions: primary.regions || other.regions,
    reasons: primary.reasons || other.reasons,
    circles: primary.circles || other.circles,
    weakest: primary.weakest || other.weakest,
    centralCoverage: primary.centralCoverage ?? other.centralCoverage,
    componentRatio: primary.componentRatio ?? other.componentRatio,
    minComponentCoverage: primary.minComponentCoverage ?? other.minComponentCoverage,
    foreground: primary.foreground ?? other.foreground,
    subjectShare: primary.subjectShare ?? other.subjectShare,
    subjectArea: primary.subjectArea ?? other.subjectArea,
    foregroundArea: primary.foregroundArea ?? other.foregroundArea,
    componentCount: primary.componentCount ?? other.componentCount,
    faceWidth: primary.faceWidth ?? other.faceWidth,
    radius: primary.radius ?? other.radius,
  };
}

export function matte(canvas, mask, options = {}) {
  const W = Number(canvas?.width), H = Number(canvas?.height);
  if (!Number.isInteger(W) || !Number.isInteger(H) || W <= 0 || H <= 0) {
    throw matteFailure('canvas_invalid', '画布尺寸无效，无法执行前景抠图。');
  }
  if (!mask || typeof mask.getAsFloat32Array !== 'function') {
    throw matteFailure('mask_missing', '缺少分割遮罩，无法执行前景抠图。');
  }
  const mw = mask.width, mh = mask.height;
  if (!Number.isInteger(mw) || !Number.isInteger(mh) || mw <= 0 || mh <= 0) {
    throw matteFailure('mask_size_invalid', '分割遮罩尺寸无效，无法执行前景抠图。');
  }
  let out;
  try { out = mask.getAsFloat32Array(); }
  catch (error) { throw matteFailure('mask_invalid', '无法读取分割遮罩数据。'); }
  if (!out || typeof out.length !== 'number' || out.length !== mw * mh) {
    throw matteFailure('mask_length_mismatch', '分割遮罩像素数与尺寸不符，无法执行前景抠图。');
  }
  for (let i = 0; i < out.length; i += 1) {
    const value = out[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw matteFailure('mask_non_finite', '分割遮罩包含非有限数值，无法执行前景抠图。');
    }
    if (value < 0 || value > 1) {
      throw matteFailure('mask_out_of_range', '分割遮罩数值超出 0–1 范围，无法执行前景抠图。');
    }
  }
  const ctx = canvas.getContext("2d");
  const frame = ctx.getImageData(0, 0, W, H);
  const { data } = frame;
  const corners = [0, W - 1, (H - 1) * W, H * W - 1];
  const flat = corners.every((i) => data[i * 4 + 3] > 250 && [0, 1, 2].every((c) => Math.abs(data[i * 4 + c] - data[c]) < 9));
  const background = data.slice(0, 3);
  let visible = 0, soft = 0;
  let borderTotal = 0, borderOpaque = 0;
  for (let i = 0; i < H; i++) {
    const row = Math.floor(i * mh / H) * mw;
    for (let j = 0; j < W; j++) {
      const alpha = 4 * (i * W + j) + 3;
      const score = out[row + Math.floor(j * mw / W)];
      if (score > .12 && score < .88) soft++;
      const t = Math.max(0, Math.min(1, (score - .26) / .51));
      let coverage = t * t * (3 - 2 * t);
      if (flat && score < .93 && coverage > 0) {
        const delta = Math.max(Math.abs(data[alpha - 3] - background[0]), Math.abs(data[alpha - 2] - background[1]), Math.abs(data[alpha - 1] - background[2]));
        coverage *= Math.max(0, Math.min(1, (delta - 5) / 13));
      }
      data[alpha] = Math.round(data[alpha] * coverage);
      if (data[alpha] > 128) visible++;
      if ((i === 0 || j === 0 || j === W - 1) && data[alpha] > 128) borderOpaque++;
      if (i === 0 || j === 0 || j === W - 1) borderTotal++;
    }
  }
  const total = W * H;
  const coverage = visible / Math.max(1, total);
  if (coverage < .04) throw matteFailure('coverage_too_low', "没有分离出人物，请更换正面清晰单人照并重试。");
  if (coverage > .94) throw matteFailure('coverage_too_high', "前景抠图未通过：背景没有被分离，请更换背景简单的正面单人照。");
  const borderRatio = borderOpaque / Math.max(1, borderTotal);
  const softRatio = soft / Math.max(1, visible);
  const cornerAlpha = corners.map((index) => data[index * 4 + 3]);
  if (!cornerAlpha.every((alpha) => alpha <= 16)) {
    throw matteFailure('corner_opaque', "前景抠图未通过：图片四角仍不透明，请更换正面清晰单人照后重新自动检测。");
  }
  if (borderRatio > .22) {
    throw matteFailure('border_overflow', "人物轮廓贴到画面边缘，请四周留出空隙并更换正面清晰单人照。");
  }
  const edgeIssues = [];
  if (borderRatio > .18) edgeIssues.push('人物轮廓贴到画面边缘，建议四周留出一点空隙');
  if (softRatio > .72) edgeIssues.push('发丝/肩部边缘偏硬或残留较多，建议换纯色背景');
  const matteScore = clamp01(0.55 + 0.25 * Math.min(1, coverage / 0.08)
    + 0.2 * (1 - clamp01(borderRatio / 0.3)) + 0.2 * (1 - clamp01(softRatio)));
  const legacyMode = !Array.isArray(options) && options && typeof options === 'object' && Array.isArray(options.points);
  const points = Array.isArray(options) ? options : options?.points;
  let subject = null;
  if (Array.isArray(points)) {
    if (legacyMode) {
      subject = checkSubjectConsistency(data, W, H, points);
      if (!subject.ok) {
        ctx.putImageData(frame, 0, 0);
        const error = new Error(subjectReasonMessage(subject.reason));
        error.code = 'subject_mismatch';
        error.reason = subject.reason;
        error.subject = subject;
        throw error;
      }
      subject = combineSubject(subject, inspectSubjectConsistency({ data, width: W, height: H, points }));
    } else {
      subject = inspectSubjectConsistency({ data, width: W, height: H, points });
      if (!subject.ok) {
        ctx.putImageData(frame, 0, 0);
        const error = new Error("前景抠图未通过：" + subjectRejectionMessage(subject) + "请更换正面清晰单人照后重新自动检测。");
        error.code = "subject_consistency";
        error.reason = subject.reason;
        error.subject = subject;
        throw error;
      }
      subject = combineSubject(subject, checkSubjectConsistency(data, W, H, points));
    }
  }
  ctx.putImageData(frame, 0, 0);
  return {
    score: matteScore, coverage, borderRatio, softRatio, cornerAlpha, edgeIssues, subject,
    mask: { width: mw, height: mh },
    checks: { size: true, length: true, finite: true, range: true, coverage: true, corners: true, border: true },
  };
}

/**
 * Render the candidate rig on an independent 2D target and fail closed when
 * the first frame is empty/transparent (A027). A rig whose first frame has no
 * visible foreground must never be reported as ready or saved.
 */
export function verifyRigFirstFrame(rig, { width = 271, height = 362, minRatio = 0.01 } = {}) {
  if (!rig || typeof rig !== 'object') throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED);
  const target = document.createElement('canvas');
  target.width = width;
  target.height = height;
  const ctx = target.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED);
  const neutral = { state: 'ready', expression: 'neutral', mouth: 'closed', eyelid: 'open', motionLevel: 'off', natural: false };
  if (typeof rig.renderPreview === 'function') rig.renderPreview(ctx, neutral);
  else if (typeof rig.draw === 'function') rig.draw(ctx, neutral, 0);
  else throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED);
  return assertFrameVisible(target, { minRatio });
}

export async function analyze(canvas, signal, report, onStep, deps = {}) {
  const root = new URL("./forge/models/", import.meta.url);
  const {
    importVision = () => import("./forge/models/vision_bundle.mjs"),
    createPortraitImpl = createPortrait,
    requestFrame = () => new Promise((resolve) => requestAnimationFrame(resolve)),
    getWebGL2 = () => document.createElement("canvas").getContext("webgl2"),
  } = deps || {};
  const abortCheck = () => throwIfAborted(signal);
  const reported = new Map();
  const step = (id, status, detail = '') => {
    reported.set(id, status);
    try { onStep?.({ id, status, detail }); } catch (error) {}
  };
  const markUntestedRemaining = () => {
    for (const id of WIZARD_STEP_IDS) {
      const state = reported.get(id);
      if (state === undefined || state === 'pending' || state === 'running') step(id, 'untested', '未检测');
    }
  };
  const detection = { checks: {}, scores: {}, matte: null, subject: null, firstFrame: null, failedStage: null, errorCode: null, issues: [] };
  const fail = (error, key) => {
    detection.failedStage = key || detection.failedStage || 'error';
    if (error && typeof error === 'object') {
      if (error.code) detection.errorCode = error.code;
      error.detection = { ...detection, issues: [...detection.issues] };
    }
    return error;
  };
  abortCheck();
  const probe = getWebGL2();
  if (!probe) {
    const error = fail(new RenderError(RENDER_ERROR_CODES.WEBGL2_UNAVAILABLE), 'webgl');
    markUntestedRemaining();
    throw error;
  }
  probe.getExtension("WEBGL_lose_context")?.loseContext();
  let detector, segmenter, loading = true;
  try {
    step('person', 'running', '正在定位五官…');
    report("正在定位五官…");
    const { FilesetResolver, FaceLandmarker, ImageSegmenter } = await importVision();
    const files = await FilesetResolver.forVisionTasks(new URL("wasm", root).href);
    const options = (file) => ({ baseOptions: { modelAssetPath: new URL(file, root).href, delegate: "CPU" }, runningMode: "IMAGE" });
    abortCheck();
    detector = await FaceLandmarker.createFromOptions(files, { ...options("face_landmarker.task"), numFaces: 2 });
    abortCheck();
    loading = false;
    const detected = detector.detect(canvas).faceLandmarks;
    detector.close();
    detector = null;
    const inspected = inspectFace(detected, canvas.width, canvas.height);
    detection.checks = { ...inspected.checks };
    detection.issues = inspected.issues.map((item) => item.message);
    const qualityBase = qualityFromFace({ points: inspected.points || [], width: canvas.width, height: canvas.height, faceCount: detected.length });
    detection.scores = { ...qualityBase.quality };
    const mapped = inspectionSteps(inspected, detected.length);
    for (const id of ['person', 'single', 'eyes', 'mouth']) step(id, mapped[id].status, mapped[id].detail);
    if (!inspected.ok) {
      markUntestedRemaining();
      const error = new Error(inspected.issues[0].message);
      detection.issues = inspected.issues.map((item) => item.message);
      throw fail(error, inspected.issues[0].key);
    }
    const p = inspected.points;
    step('matteEdge', 'running', '正在分离发丝和肩部…');
    report("正在分离发丝和肩部…");
    loading = true;
    segmenter = await ImageSegmenter.createFromOptions(files, {
      ...options("selfie_segmenter.tflite"), outputConfidenceMasks: true, outputCategoryMask: false,
    });
    abortCheck();
    loading = false;
    const result = segmenter.segment(canvas);
    let matteInfo;
    try {
      matteInfo = matte(canvas, result.confidenceMasks[0], { points: p });
    } catch (error) {
      if (error && typeof error === 'object') {
        detection.checks.matteEdge = false;
        if (error.code === 'subject_consistency' || error.code === 'subject_mismatch') detection.checks.subjectConsistency = false;
        detection.subject = error.subject || null;
        detection.failedStage = 'matteEdge';
        step('matteEdge', 'fail', String(error.message || error));
      }
      throw error;
    } finally {
      result.close();
    }
    detection.matte = matteInfo;
    detection.subject = matteInfo.subject || null;
    detection.checks.matteEdge = true;
    detection.checks.subjectConsistency = Boolean(matteInfo.subject?.ok);
    const quality = qualityFromFace({
      points: p, width: canvas.width, height: canvas.height,
      faceCount: detected.length, matteScore: matteInfo.score,
    });
    detection.scores = { ...quality.quality };
    step('matteEdge', 'pass', '抠图覆盖 ' + Math.round(matteInfo.coverage * 100) + '% · 边缘 ' + Math.round(matteInfo.score * 100) + '%'
      + (matteInfo.edgeIssues.length ? ' · ' + matteInfo.edgeIssues[0] : ''));
    step('mouthRig', 'running', '正在连接眼神、表情和口型…');
    report("正在连接眼神、表情和口型…");
    await requestFrame();
    abortCheck();
    const rig = createPortraitImpl(canvas, p, FaceLandmarker);
    if (signal?.aborted) {
      try { rig?.dispose?.(); } catch (error) {}
      abortCheck();
    }
    if (typeof rig.draw !== 'function' || typeof rig.thumbnail !== 'function') {
      detection.checks.mouthRig = false;
      throw fail(Error("口型绑定失败，请更换正面清晰单人照后重试。"), 'mouthRig');
    }
    let firstFrame;
    try {
      firstFrame = verifyRigFirstFrame(rig);
    } catch (error) {
      detection.checks.mouthRig = false;
      step('mouthRig', 'fail', String(error?.message || error));
      try { rig.dispose?.(); } catch (disposeError) {}
      throw fail(error, 'mouthRig');
    }
    detection.firstFrame = firstFrame;
    detection.checks.mouthRig = true;
    step('mouthRig', 'pass', '眼神、表情与口型绑定完成（首帧可见 ' + Math.round(firstFrame.opaqueRatio * 100) + '%）');
    const transparentAsset = canvas.toDataURL("image/png");
    const manifest = buildRigManifest({
      source: 'photo',
      canvas: { width: 1086, height: 1448 },
      landmarks: { points: p, width: canvas.width, height: canvas.height },
      rig: { type: 'pr65-webgl2', sourceCanvas: { width: canvas.width, height: canvas.height } },
      textures: [{ role: 'face', width: canvas.width, height: canvas.height, format: 'image/png' }],
      extra: { detector: 'mediapipe-face-landmarker', segmenter: 'mediapipe-selfie-segmenter' },
    });
    step('rigManifest', 'pass', 'RigManifest v' + manifest.version + ' 已生成');
    rig.avatarMeta = {
      avatarId: "local-photo-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
      landmarks: { points: p, width: canvas.width, height: canvas.height, anchors: manifest.anchors },
      anchors: manifest.anchors,
      quality: quality.quality,
      qualityIssues: [...quality.issues, ...matteInfo.edgeIssues],
      detection,
      transparentAsset,
      sourceImage: "",
      rigManifest: manifest,
    };
    return rig;
  } catch (error) {
    abortCheck();
    if (loading) {
      markUntestedRemaining();
      throw fail(Error("本地人像模型缺失或未能初始化。请刷新重试；如仍失败，请由部署者运行 python tools/setup_photo_fit.py 安装本地模型后刷新，当前不会改用 CDN 或生成未抠图的半成品。"), 'model');
    }
    if (error && typeof error === 'object' && !error.detection) {
      const key = detection.failedStage || (detection.checks.matteEdge === undefined ? 'matteEdge' : 'error');
      if (error.subject) detection.subject = error.subject;
      if (key === 'matteEdge') {
        detection.checks.matteEdge = false;
        if (error.code === 'subject_consistency' || error.code === 'subject_mismatch') detection.checks.subjectConsistency = false;
        step('matteEdge', 'fail', String(error.message || error));
      } else step(key === 'error' ? 'mouthRig' : key, 'fail', String(error.message || error));
      fail(error, key);
    }
    markUntestedRemaining();
    throw error;
  } finally {
    detector?.close();
    segmenter?.close();
  }
}
