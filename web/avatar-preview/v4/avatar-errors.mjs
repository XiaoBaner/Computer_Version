// Shared render error enumeration for photo/3D avatars (A027 / P0-06).
// Every failure carries a stable code, a user-facing message that names an
// available alternative (built-in role) and an explicit fallback target.
export const RENDER_ERROR_CODES = Object.freeze({
  WEBGL2_UNAVAILABLE: 'webgl2_unavailable',
  CONTEXT_LOST: 'webgl_context_lost',
  FIRST_FRAME_TRANSPARENT: 'first_frame_transparent',
  RENDER_FAILED: 'render_failed',
  MODEL_UNAVAILABLE: 'model_unavailable',
  ASSET_UNVERIFIED: 'asset_unverified',
});

const INFO = Object.freeze({
  webgl2_unavailable: {
    message: '当前设备无法使用 WebGL2（浏览器硬件加速不可用），照片动态形象无法初始化。可切换内置角色继续使用；开启硬件加速后可重试。',
    alternative: '切换内置角色',
    retryable: true,
  },
  webgl_context_lost: {
    message: '动态形象渲染上下文已丢失（webgl_context_lost）。已停止自动重试并回退到内置角色；恢复上下文后可重新恢复该形象。',
    alternative: '回退到内置角色后重新恢复',
    retryable: true,
  },
  first_frame_transparent: {
    message: '形象首帧为空或全透明（first_frame_transparent），未替换当前形象，也未保存。可切换内置角色继续使用，或修复后重试。',
    alternative: '切换内置角色',
    retryable: true,
  },
  render_failed: {
    message: '动态形象渲染失败（render_failed）。当前形象未被替换，也没有标记为已保存；可切换内置角色或稍后重试。',
    alternative: '切换内置角色',
    retryable: true,
  },
  model_unavailable: {
    message: '本地人像模型不可用（model_unavailable），未生成照片动态形象。可切换内置角色继续使用。',
    alternative: '切换内置角色',
    retryable: true,
  },
  asset_unverified: {
    message: '本机档案的透明图或五官定位复核未通过（asset_unverified），未启用该档案；可重新生成或删除。',
    alternative: '使用内置角色',
    retryable: false,
  },
});

export function renderErrorInfo(code) {
  const info = INFO[code] || INFO.render_failed;
  return { code: INFO[code] ? code : 'render_failed', fallbackTarget: 'psyche', ...info };
}

export class RenderError extends Error {
  constructor(code, detail = '') {
    const info = renderErrorInfo(code);
    super(detail ? info.message + ' ' + detail : info.message);
    this.name = 'RenderError';
    this.code = info.code;
    this.info = info;
  }
}

export function normalizeRenderError(error, fallbackCode = RENDER_ERROR_CODES.RENDER_FAILED) {
  if (error && typeof error.code === 'string' && INFO[error.code]) {
    if (error instanceof RenderError) return error;
    return new RenderError(error.code, '');
  }
  const text = String(error?.message || error || '');
  if (/webgl2|WebGL2|硬件加速/i.test(text)) return new RenderError(RENDER_ERROR_CODES.WEBGL2_UNAVAILABLE);
  if (/上下文|context.?lost/i.test(text)) return new RenderError(RENDER_ERROR_CODES.CONTEXT_LOST);
  if (/全透明|首帧为空|transparent/i.test(text)) return new RenderError(RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT);
  return new RenderError(fallbackCode);
}

/** Read the visible alpha statistics of a rendered canvas (2D target or its copy). */
export function frameStats(canvas) {
  if (!canvas || !(canvas.width > 0) || !(canvas.height > 0)) {
    return { valid: false, width: 0, height: 0, opaqueRatio: 0, maxAlpha: 0, pixels: 0 };
  }
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { valid: false, width: canvas.width, height: canvas.height, opaqueRatio: 0, maxAlpha: 0, pixels: 0 };
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = canvas.width * canvas.height;
    let opaque = 0, maxAlpha = 0;
    for (let i = 3; i < data.length; i += 4) {
      const alpha = data[i];
      if (alpha > maxAlpha) maxAlpha = alpha;
      if (alpha > 16) opaque++;
    }
    return { valid: true, width: canvas.width, height: canvas.height, opaqueRatio: pixels ? opaque / pixels : 0, maxAlpha, pixels };
  } catch (error) {
    return { valid: false, width: canvas.width, height: canvas.height, opaqueRatio: 0, maxAlpha: 0, pixels: 0, error: String(error?.message || error) };
  }
}

/**
 * Fail closed when a freshly rendered frame is empty/transparent. An empty
 * frame must never replace a trusted avatar or be reported as applied.
 */
export function assertFrameVisible(canvas, { minRatio = 0.01, code = RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT } = {}) {
  const stats = frameStats(canvas);
  if (!stats.valid || !(stats.opaqueRatio >= minRatio) || stats.maxAlpha <= 16) {
    throw new RenderError(code, '（可见前景占比 ' + Math.round((stats.opaqueRatio || 0) * 1000) / 10 + '%）');
  }
  return stats;
}
