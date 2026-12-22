// Local photo-avatar model preflight (P0-06). Model presence alone is not
// enough: the server /ready endpoint verifies every local model's SHA-256.
// Consume that readiness (including 503 model_hash_mismatch) before opening
// the wizard; fail closed when readiness cannot be read. Never fall back to CDN.
export const PHOTO_MODEL_FILES = Object.freeze([
  "vision_bundle.mjs",
  "face_landmarker.task",
  "selfie_segmenter.tflite",
  "wasm/vision_wasm_internal.js",
  "wasm/vision_wasm_internal.wasm",
  "wasm/vision_wasm_nosimd_internal.js",
  "wasm/vision_wasm_nosimd_internal.wasm",
]);

export function photoModelFailureMessage(status) {
  const mismatched = Array.isArray(status?.mismatched) ? status.mismatched : [];
  const missing = Array.isArray(status?.missing) ? status.missing : [];
  if (status?.reason === 'model_hash_mismatch' || mismatched.length) {
    return '本地视觉模型哈希校验失败：' + (mismatched.join('、') || '文件内容损坏')
      + '。自动照片入口已禁用，请部署者运行 python tools/setup_photo_fit.py 重新安装并校验本地模型；不会走 CDN 或生成未抠图半成品。';
  }
  if (status?.reason === 'readiness_unavailable') {
    return '无法读取 /ready 的本地视觉模型就绪状态（按未就绪处理）。自动照片入口已禁用，请确认服务 /ready 可用后刷新重试。';
  }
  return '本地视觉模型缺失：' + (missing.join('、') || '未知')
    + '。自动照片入口已禁用，请部署者运行 python tools/setup_photo_fit.py 安装本地模型；不会走 CDN 或生成未抠图半成品。';
}

export async function photoModelStatus(fetchImpl = globalThis.fetch, base = new URL("../forge/models/", import.meta.url)) {
  let readiness = null;
  try {
    let readyUrl;
    try { readyUrl = new URL("/ready", base); } catch (error) { readyUrl = "/ready"; }
    const response = await fetchImpl(readyUrl, {
      method: "GET", cache: "no-store", headers: { Accept: "application/json" },
    });
    readiness = await response?.json?.();
  } catch (error) {
    readiness = null;
  }
  const component = readiness?.components?.photo_avatar;
  if (!component || typeof component !== "object") {
    return {
      ready: false, missing: ["/ready photo_avatar"], mismatched: [],
      reason: "readiness_unavailable", checked: PHOTO_MODEL_FILES.length, source: "ready",
    };
  }
  const missing = Array.isArray(component.missing) ? component.missing.slice() : [];
  const mismatched = Array.isArray(component.mismatched) ? component.mismatched.slice() : [];
  const ready = component.ready === true && mismatched.length === 0;
  const reason = ready ? null : (component.reason
    || (mismatched.length ? "model_hash_mismatch" : (missing.length ? "missing_local_models" : "not_ready")));
  return {
    ready, missing, mismatched, reason,
    checked: PHOTO_MODEL_FILES.length, source: "ready",
  };
}
