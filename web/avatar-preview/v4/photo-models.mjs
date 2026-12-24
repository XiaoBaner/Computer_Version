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
export const PHOTO_PREFLIGHT_TIMEOUT_MS = 3000;

export function photoModelFailureMessage(status) {
  const mismatched = Array.isArray(status?.mismatched) ? status.mismatched : [];
  const missing = Array.isArray(status?.missing) ? status.missing : [];
  if (status?.reason === 'model_hash_mismatch' || mismatched.length) {
    return '本地视觉模型哈希校验失败：' + (mismatched.join('、') || '文件内容损坏')
      + '。自动照片入口暂不可用，请部署者重新安装并校验本地模型后原地重试；不会走 CDN 或生成未抠图半成品。';
  }
  if (status?.reason === 'readiness_unavailable') {
    return '无法读取 /ready 的本地视觉模型就绪状态（按未就绪处理）。自动照片入口暂不可用，请确认服务 /ready 可用后原地重试。';
  }
  if (status?.reason === 'ready_timeout') {
    return '检查本地视觉模型就绪状态超过 ' + (Number(status?.timeoutMs) > 0 ? Number(status.timeoutMs) : PHOTO_PREFLIGHT_TIMEOUT_MS)
      + ' 毫秒，已按未就绪处理。请确认服务 /ready 可用后点击照片入口原地重试；不会走 CDN。';
  }
  if (status?.reason === 'readiness_corrupt') {
    return '本地视觉模型就绪响应损坏或内容矛盾，已按未就绪处理。自动照片入口暂不可用，请确认服务 /ready 正常后原地重试。';
  }
  if (status?.reason === 'missing_local_models' || missing.length) {
    return '本地视觉模型缺失：' + (missing.join('、') || '未知')
      + '。自动照片入口暂不可用，请部署者安装本地模型后原地重试；不会走 CDN 或生成未抠图半成品。';
  }
  return '本地视觉模型未就绪（' + (status?.reason || 'not_ready')
    + '）。自动照片入口暂不可用，请确认服务 /ready 正常后原地重试；不会走 CDN 或生成未抠图半成品。';
}

function preflightResult(status, extra = {}) {
  return {
    ready: status.ready === true, missing: status.missing || [], mismatched: status.mismatched || [],
    reason: status.reason || null, checked: PHOTO_MODEL_FILES.length, source: 'ready', ...extra,
  };
}

/**
 * Single same-origin readiness preflight with a hard timeout that also covers
 * reading the JSON response body. Never throws; every failure is an explicit
 * reason code and the entry can be retried in place.
 */
export async function photoModelStatus(fetchImpl = globalThis.fetch, base = new URL("../forge/models/", import.meta.url), options = {}) {
  const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : PHOTO_PREFLIGHT_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  let settled = false;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { controller?.abort(); } catch (error) {}
      resolve({ __timeout: true });
    }, timeoutMs);
  });
  let work;
  try {
    let readyUrl;
    try { readyUrl = new URL("/ready", base); } catch (error) { readyUrl = "/ready"; }
    work = (async () => {
      const response = await fetchImpl(readyUrl, {
        method: "GET", cache: "no-store", headers: { Accept: "application/json" },
        ...(controller ? { signal: controller.signal } : {}),
      });
      let body;
      try { body = await response?.json?.(); }
      catch (error) {
        const problem = new Error('ready_body_corrupt');
        problem.code = 'body_corrupt';
        throw problem;
      }
      return { __body: body };
    })();
    work.catch(() => {});
    const winner = await Promise.race([work, timeoutPromise]);
    clearTimeout(timer);
    if (winner && winner.__timeout) {
      return preflightResult({ ready: false, missing: [], mismatched: [], reason: 'ready_timeout' },
        { timeoutMs, timedOut: true });
    }
    const readiness = winner?.__body;
    if (!readiness || typeof readiness !== 'object' || Array.isArray(readiness)) {
      return preflightResult({ ready: false, missing: [], mismatched: [], reason: 'readiness_corrupt' },
        { errorCode: 'body_not_object' });
    }
    const component = readiness?.components?.photo_avatar;
    if (!component || typeof component !== 'object') {
      return preflightResult({
        ready: false, missing: ['/ready photo_avatar'], mismatched: [],
        reason: 'readiness_unavailable',
      }, { errorCode: 'component_missing' });
    }
    const rawMissing = component.missing;
    const rawMismatched = component.mismatched;
    if ((rawMissing !== undefined && !Array.isArray(rawMissing))
      || (rawMismatched !== undefined && !Array.isArray(rawMismatched))) {
      return preflightResult({ ready: false, missing: [], mismatched: [], reason: 'readiness_corrupt' },
        { errorCode: 'component_fields_invalid' });
    }
    const missing = Array.isArray(rawMissing) ? rawMissing.slice() : [];
    const mismatched = Array.isArray(rawMismatched) ? rawMismatched.slice() : [];
    const declaredReason = typeof component.reason === 'string' && component.reason ? component.reason : null;
    const declaredReady = component.ready === true;
    // Contradictory payloads (ready plus missing/mismatch/reason) fail closed.
    const ready = declaredReady && mismatched.length === 0 && missing.length === 0 && !declaredReason;
    let reason = null;
    if (!ready) {
      if (declaredReason) reason = declaredReason;
      else if (mismatched.length) reason = 'model_hash_mismatch';
      else if (missing.length) reason = 'missing_local_models';
      else if (declaredReady) reason = 'readiness_corrupt';
      else reason = 'not_ready';
      if (mismatched.length) reason = 'model_hash_mismatch';
    }
    return preflightResult({ ready, missing, mismatched, reason });
  } catch (error) {
    clearTimeout(timer);
    if (error?.code === 'body_corrupt') {
      return preflightResult({ ready: false, missing: [], mismatched: [], reason: 'readiness_corrupt' },
        { errorCode: 'body_corrupt' });
    }
    return preflightResult({ ready: false, missing: [], mismatched: [], reason: 'readiness_unavailable' },
      { errorCode: error?.name === 'AbortError' ? 'aborted' : 'fetch_failed' });
  } finally {
    clearTimeout(timer);
  }
}
