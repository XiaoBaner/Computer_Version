// Local, single-frame reconstruction. Only the render rig lives past generation.
import { createPortrait } from "./portrait-rig.mjs";
import { buildRigManifest, qualityFromFace } from "./v4/avatar-contract.mjs";

const clamp01 = (value) => Math.max(0, Math.min(1, Number.isFinite(Number(value)) ? Number(value) : 0));

/**
 * Structured face inspection used by both the legacy validator and the v4
 * detection wizard. Never throws: returns per-check pass/fail plus issues.
 */
export function inspectFace(faces, width, height) {
  const checks = {
    person: false, single: false, eyes: false, mouth: false, pose: false, resolution: false,
  };
  const issues = [];
  const fail = (key, message) => { issues.push({ key, message }); };
  if (!Array.isArray(faces) || !faces.length) {
    fail('person', "没看清脸部，请换一张清晰、光线均匀的正面照。");
    return { ok: false, checks, issues, points: null };
  }
  if (faces.length !== 1) {
    checks.person = true;
    fail('single', "发现多张人脸，请换一张单人照。");
    return { ok: false, checks, issues, points: null };
  }
  checks.person = checks.single = true;
  let p;
  try {
    p = faces[0].slice(0, 468).map(({ x, y, z }) => [x * width, y * height, -(Number(z) || 0) * width]);
  } catch (error) {
    fail('person', "五官定位失败，请换一张照片。");
    return { ok: false, checks: { ...checks, person: false }, issues, points: null };
  }
  if (p.length !== 468 || p.some((v) => !v.every(Number.isFinite))) {
    fail('person', "五官定位失败，请换一张照片。");
    return { ok: false, checks: { ...checks, person: false }, issues, points: null };
  }
  const d = (a, b) => Math.hypot(p[a][0] - p[b][0], p[a][1] - p[b][1]);
  const w = d(234, 454), h = d(10, 152);
  if (w < 96 || h < 112 || [10, 152, 234, 454].some((i) =>
    p[i][0] < 0 || p[i][0] >= width || p[i][1] < 0 || p[i][1] >= height)) {
    fail('resolution', "请用更清晰的近照，保留完整的额头和下巴。");
  } else checks.resolution = true;
  if (Math.abs(d(1, 234) - d(1, 454)) / Math.max(w, 1) > .18 || h / Math.max(w, 1) < .89
      || h / Math.max(w, 1) > 1.7 || Math.abs(p[33][1] - p[263][1]) > w * .16) {
    fail('pose', "请使用平视镜头、脸部朝前的照片。");
  } else checks.pose = true;
  if (d(159, 145) < w * .023 || d(386, 374) < w * .023 || d(13, 14) > d(61, 291) * .2) {
    if (d(159, 145) < w * .023 || d(386, 374) < w * .023) fail('eyes', "请选择双眼睁开的照片，方便生成眨眼动作。");
    if (d(13, 14) > d(61, 291) * .2) fail('mouth', "请选择嘴唇自然合拢的照片，方便生成说话动作。");
    if (!issues.some((i) => i.key === 'eyes')) checks.eyes = true;
    if (!issues.some((i) => i.key === 'mouth')) checks.mouth = true;
  } else {
    checks.eyes = true; checks.mouth = true;
  }
  return { ok: issues.length === 0, checks, issues, points: p };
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

export function matte(canvas, mask) {
  const ctx = canvas.getContext("2d");
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = frame;
  const out = mask.getAsFloat32Array();
  // Only remove colour spill if all four corners indicate a uniform backdrop.
  const corners = [0, canvas.width - 1, (canvas.height - 1) * canvas.width, canvas.height * canvas.width - 1];
  const flat = corners.every((i) => data[i * 4 + 3] > 250 && [0, 1, 2].every((c) => Math.abs(data[i * 4 + c] - data[c]) < 9));
  const background = data.slice(0, 3);
  let visible = 0, soft = 0;
  let borderTotal = 0, borderOpaque = 0;
  const W = canvas.width, H = canvas.height;
  for (let i = 0; i < H; i++) {
    const row = Math.floor(i * mask.height / H) * mask.width;
    for (let j = 0; j < W; j++) {
      const alpha = 4 * (i * W + j) + 3;
      const score = out[row + Math.floor(j * mask.width / W)];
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
  if (coverage < .04) throw Error("没有分离出人物，请更换正面清晰单人照并重试。");
  if (coverage > .94) throw Error("前景抠图未通过：背景没有被分离，请更换背景简单的正面单人照。");
  const borderRatio = borderOpaque / Math.max(1, borderTotal);
  const softRatio = soft / Math.max(1, visible);
  // P0-06 hard alpha gate: all four corners must be transparent, and a
  // rectangle of original background must not remain around the subject.
  const cornerAlpha = corners.map((index) => data[index * 4 + 3]);
  if (!cornerAlpha.every((alpha) => alpha <= 16)) {
    throw Error("前景抠图未通过：图片四角仍不透明，请更换正面清晰单人照后重新自动检测。");
  }
  if (borderRatio > .22) {
    throw Error("人物轮廓贴到画面边缘，请四周留出空隙并更换正面清晰单人照。");
  }
  const edgeIssues = [];
  if (borderRatio > .18) edgeIssues.push('人物轮廓贴到画面边缘，建议四周留出一点空隙');
  if (softRatio > .72) edgeIssues.push('发丝/肩部边缘偏硬或残留较多，建议换纯色背景');
  const matteScore = clamp01(0.55 + 0.25 * Math.min(1, coverage / 0.08)
    + 0.2 * (1 - clamp01(borderRatio / 0.3)) + 0.2 * (1 - clamp01(softRatio)));
  ctx.putImageData(frame, 0, 0);
  return { score: matteScore, coverage, borderRatio, softRatio, cornerAlpha, edgeIssues };
}

export async function analyze(canvas, signal, report, onStep) {
  const root = new URL("./forge/models/", import.meta.url);
  const step = (id, status, detail = '') => { try { onStep?.({ id, status, detail }); } catch (error) {} };
  const detection = { checks: {}, scores: {}, matte: null, failedStage: null, issues: [] };
  const fail = (error, key) => {
    detection.failedStage = key || detection.failedStage || 'error';
    if (error && typeof error === 'object') error.detection = { ...detection, issues: [...detection.issues] };
    return error;
  };
  // 渲染器需要页面级 WebGL 2；先检查，避免模型加载后才在 createPortrait 报错。
  const probe = document.createElement("canvas").getContext("webgl2");
  if (!probe) throw fail(Error("当前设备需要开启浏览器硬件加速才能显示动态数字人。"), 'webgl');
  probe.getExtension("WEBGL_lose_context")?.loseContext();
  let detector, segmenter, loading = true;
  try {
    step('person', 'running', '正在定位五官…');
    report("正在定位五官…");
    const { FilesetResolver, FaceLandmarker, ImageSegmenter } = await import("./forge/models/vision_bundle.mjs");
    const files = await FilesetResolver.forVisionTasks(new URL("wasm", root).href);
    const options = (file) => ({ baseOptions: { modelAssetPath: new URL(file, root).href, delegate: "CPU" }, runningMode: "IMAGE" });
    signal.throwIfAborted();
    detector = await FaceLandmarker.createFromOptions(files, { ...options("face_landmarker.task"), numFaces: 2 });
    signal.throwIfAborted();
    loading = false;
    const detected = detector.detect(canvas).faceLandmarks;
    detector.close();
    detector = null;
    const inspected = inspectFace(detected, canvas.width, canvas.height);
    detection.checks = { ...inspected.checks };
    detection.issues = inspected.issues.map((item) => item.message);
    const qualityBase = qualityFromFace({ points: inspected.points || [], width: canvas.width, height: canvas.height, faceCount: detected.length });
    detection.scores = { ...qualityBase.quality };
    step('person', inspected.checks.person && inspected.checks.resolution && inspected.checks.pose ? 'pass' : 'fail',
      inspected.checks.person ? (inspected.checks.resolution ? (inspected.checks.pose ? '人物与画质通过' : '姿态偏斜') : '分辨率不足') : '未检测到人物');
    step('single', inspected.checks.single ? 'pass' : 'fail', detected.length === 1 ? '单人照' : '检测到 ' + detected.length + ' 张人脸');
    step('eyes', inspected.checks.eyes ? 'pass' : 'fail', inspected.checks.eyes ? '双眼睁开' : '眼睛闭合或遮挡');
    step('mouth', inspected.checks.mouth ? 'pass' : 'fail', inspected.checks.mouth ? '嘴唇自然合拢' : '嘴部张开过大');
    if (!inspected.ok) {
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
    signal.throwIfAborted();
    loading = false;
    const result = segmenter.segment(canvas);
    let matteInfo;
    try { matteInfo = matte(canvas, result.confidenceMasks[0]); } finally { result.close(); }
    detection.matte = matteInfo;
    detection.checks.matteEdge = true;
    const quality = qualityFromFace({
      points: p, width: canvas.width, height: canvas.height,
      faceCount: detected.length, matteScore: matteInfo.score,
    });
    detection.scores = { ...quality.quality };
    step('matteEdge', 'pass', '抠图覆盖 ' + Math.round(matteInfo.coverage * 100) + '% · 边缘 ' + Math.round(matteInfo.score * 100) + '%'
      + (matteInfo.edgeIssues.length ? ' · ' + matteInfo.edgeIssues[0] : ''));
    step('mouthRig', 'running', '正在连接眼神、表情和口型…');
    report("正在连接眼神、表情和口型…");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    signal.throwIfAborted();
    const rig = createPortrait(canvas, p, FaceLandmarker);
    if (typeof rig.draw !== 'function' || typeof rig.thumbnail !== 'function') {
      detection.checks.mouthRig = false;
      throw fail(Error("口型绑定失败，请更换正面清晰单人照后重试。"), 'mouthRig');
    }
    detection.checks.mouthRig = true;
    step('mouthRig', 'pass', '眼神、表情与口型绑定完成');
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
      sourceImage: transparentAsset,
      rigManifest: manifest,
    };
    return rig;
  } catch (error) {
    signal.throwIfAborted();
    if (loading) {
      throw fail(Error("本地人像模型缺失或未能初始化。请刷新重试；如仍失败，请由部署者运行 python tools/setup_photo_fit.py 安装本地模型后刷新，当前不会改用 CDN 或生成未抠图的半成品。"), 'model');
    }
    if (error && typeof error === 'object' && !error.detection) {
      const key = detection.failedStage || (detection.checks.matteEdge === undefined ? 'matteEdge' : 'error');
      if (key === 'matteEdge') { detection.checks.matteEdge = false; step('matteEdge', 'fail', String(error.message || error)); }
      else step(key === 'error' ? 'mouthRig' : key, 'fail', String(error.message || error));
      fail(error, key);
    }
    throw error;
  } finally {
    detector?.close();
    segmenter?.close();
  }
}
