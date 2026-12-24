/**
 * 本地视觉资源清单与探测工具（主线程 / 页面适配层共用，纯 JS，可被 Node 单测）。
 *
 * 本地模式只允许从同源本地资源目录加载脚本、WASM 与权重，禁止隐式回退 CDN。
 * HEAD 成功不代表 GET 成功：真正加载时仍可能 404 / 错 MIME / 截断 / 离线，
 * 这里提供可单独测试的 HEAD+GET 探测，并把缺件整理成可展示的清单。
 */

export const DEFAULT_LOCAL_MODELS_ROOT = "/vision/runtime/models";

/** 部署包必须齐全的本地视觉文件（相对 models root）。 */
export const LOCAL_VISION_FILES = Object.freeze([
  "vendor/vision_bundle.mjs",
  "vendor/vision_bundle.js",
  "wasm/vision_wasm_internal.js",
  "wasm/vision_wasm_internal.wasm",
  "wasm/vision_wasm_nosimd_internal.js",
  "wasm/vision_wasm_nosimd_internal.wasm",
  "face_landmarker.task",
]);

const LOCAL_FILE_SET = new Set(LOCAL_VISION_FILES);
const LOCAL_DIRS = new Set(["wasm", "vendor"]);
const MIME_RULES = [
  { test: /\.(mjs|js)$/i, accept: /(?:java|ecma)script|text\/plain/i, description: "JavaScript MIME" },
  { test: /\.wasm$/i, accept: /application\/wasm|application\/octet-stream/i, description: "application/wasm MIME" },
  { test: /\.task$/i, accept: /application\/octet-stream|application\/binary|model/i, description: "二进制模型 MIME" },
];

function normalizeRoot(modelsRoot) {
  if (typeof modelsRoot !== "string" || !modelsRoot.trim()) {
    throw new Error("本地视觉资源目录不能为空");
  }
  const root = modelsRoot.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(root) || root.startsWith("//") || root.includes("\\")) {
    throw new Error(`本地视觉资源目录必须是同源本地路径：${modelsRoot}`);
  }
  if (!root.startsWith("/")) throw new Error(`本地视觉资源目录必须以 / 开头：${modelsRoot}`);
  return root.replace(/\/+$/, "");
}

/**
 * 把资源值解析成同源本地清单路径；拒绝外域 URL、协议相对地址、反斜杠与 ..。
 * 返回规范化后的同源绝对路径（默认根 /vision/runtime/models）。
 */
export function resolveLocalAsset(value, modelsRoot = DEFAULT_LOCAL_MODELS_ROOT) {
  const root = normalizeRoot(modelsRoot);
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("本地视觉资源路径不能为空");
  }
  const raw = value.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//") || raw.includes("\\") ||
      raw.includes("?") || raw.includes("#") || raw.includes("\0")) {
    throw new Error(`拒绝非本地视觉资源：${value}`);
  }
  let rel;
  if (raw === root) rel = "";
  else if (raw.startsWith(root + "/")) rel = raw.slice(root.length + 1);
  else if (!raw.startsWith("/")) rel = raw.replace(/^\.\//, "");
  else throw new Error(`拒绝不在本地视觉资源目录内的路径：${value}`);
  if (rel.includes("..") || rel.startsWith("/") || rel.includes("//")) {
    throw new Error(`拒绝越界的本地视觉资源路径：${value}`);
  }
  if (rel === "" || LOCAL_DIRS.has(rel)) return `${root}/${rel}`.replace(/\/$/, "");
  if (!LOCAL_FILE_SET.has(rel)) {
    throw new Error(`本地视觉资源不在清单内：${value}`);
  }
  return `${root}/${rel}`;
}

export function localAssetPaths(modelsRoot = DEFAULT_LOCAL_MODELS_ROOT) {
  const root = normalizeRoot(modelsRoot);
  const resolve = (rel) => resolveLocalAsset(`${root}/${rel}`, root);
  return {
    modelsRoot: root,
    moduleUrl: resolve("vendor/vision_bundle.mjs"),
    umdUrlLocal: resolve("vendor/vision_bundle.js"),
    wasmRoot: `${root}/wasm`,
    modelUrl: resolve("face_landmarker.task"),
    files: LOCAL_VISION_FILES.map((rel) => `${root}/${rel}`),
  };
}

export class VisionModelMissingError extends Error {
  constructor(missingFiles = [], detail = "") {
    const files = (Array.isArray(missingFiles) ? missingFiles : [missingFiles]).filter(Boolean);
    const list = files.length ? files.join("、") : "本地视觉资源";
    const suffix = detail ? `（${detail}）` : "";
    super(`本地视觉模型缺失或不可用：${list}${suffix}。请由部署者安装本地视觉资源包后重试；仍可继续文字对话。`);
    this.name = "VisionModelMissingError";
    this.code = "VISION_LOCAL_ASSET_MISSING";
    this.missingFiles = files;
    this.detail = detail;
  }
}

/** 把加载期异常统一包装成可展示的缺件错误（不吞掉真正的非资源错误类型）。 */
export function toVisionModelMissingError(error, fallbackFiles = []) {
  if (error instanceof VisionModelMissingError) return error;
  const files = Array.isArray(error?.missingFiles) && error.missingFiles.length
    ? error.missingFiles
    : fallbackFiles;
  return new VisionModelMissingError(files, error?.message ? String(error.message) : "");
}

function mimeAcceptable(rel, contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!mime) return true; // 某些静态服务器省略 Content-Type；交给实际解析失败兜底
  if (mime === "text/html") return false;
  const rule = MIME_RULES.find((item) => item.test.test(rel));
  return rule ? rule.accept.test(mime) : true;
}

async function readBodyLength(response) {
  try {
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) total += Number(value.byteLength ?? value.length ?? 0);
      }
      try { await reader.cancel(); } catch { /* ignore */ }
      return total;
    }
    if (typeof response.arrayBuffer === "function") {
      const buffer = await response.arrayBuffer();
      return Number(buffer?.byteLength ?? 0);
    }
  } catch {
    return -1;
  }
  return 0;
}

/**
 * 探测全部本地视觉清单文件。
 * verifyGet=true（默认）时 HEAD 成功之后还会验证 GET 的状态、MIME 与非空响应体，
 * 用来发现"HEAD 200 但 GET 404/错 MIME/截断/离线"的部署缺陷。
 */
export async function probeLocalAssets(fetchImpl, {
  modelsRoot = DEFAULT_LOCAL_MODELS_ROOT,
  files = LOCAL_VISION_FILES,
  verifyGet = true,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("probeLocalAssets 需要 fetch 函数");
  const root = normalizeRoot(modelsRoot);
  const details = [];
  const missingFiles = [];
  const failedFiles = [];

  for (const entry of files) {
    const rel = typeof entry === "string" ? entry : entry.rel;
    const localUrl = `${root}/${rel}`;
    const detail = {
      file: rel,
      url: localUrl,
      head: null,
      get: null,
      ok: false,
      reason: null,
    };
    try {
      resolveLocalAsset(localUrl, root);
    } catch (error) {
      detail.reason = String(error.message || error);
      missingFiles.push(rel);
      failedFiles.push(detail);
      details.push(detail);
      continue;
    }
    try {
      // redirect:"error"：同源本地资源一旦返回 3xx，fetch 直接失败，绝不跟随到外域。
      const head = await fetchImpl(localUrl, { method: "HEAD", cache: "no-store", redirect: "error" });
      detail.head = head.status;
      if (head.redirected) {
        detail.reason = "HEAD 拒绝重定向";
      } else if (!head.ok) {
        detail.reason = `HEAD ${head.status}`;
      } else if (verifyGet) {
        const get = await fetchImpl(localUrl, { method: "GET", cache: "no-store", redirect: "error" });
        detail.get = get.status;
        const contentType = get.headers?.get?.("content-type") || "";
        const rawLength = get.headers?.get?.("content-length");
        const declaredLength = rawLength === null || rawLength === undefined || rawLength === ""
          ? NaN
          : Number(rawLength);
        if (get.redirected) {
          detail.reason = "GET 拒绝重定向";
        } else if (!get.ok) {
          detail.reason = `GET ${get.status}`;
        } else if (!mimeAcceptable(rel, contentType)) {
          detail.reason = `GET 错误 MIME: ${contentType || "unknown"}`;
        } else if (Number.isFinite(declaredLength) && declaredLength <= 0) {
          detail.reason = "GET 内容为空/截断";
        } else {
          const bodyLength = await readBodyLength(get);
          if (bodyLength <= 0) {
            detail.reason = "GET 响应体为空/被截断";
          } else if (Number.isFinite(declaredLength) && bodyLength !== declaredLength) {
            detail.reason = `GET 响应体被截断（声明 ${declaredLength} 字节，实际 ${bodyLength} 字节）`;
          } else {
            detail.ok = true;
          }
        }
      } else {
        detail.ok = true;
      }
    } catch (error) {
      detail.reason = `请求失败: ${String(error?.message || error)}`;
    }
    if (!detail.ok) {
      if (!missingFiles.includes(rel)) missingFiles.push(rel);
      failedFiles.push(detail);
    }
    details.push(detail);
  }

  return { ok: missingFiles.length === 0, missingFiles, failedFiles, details, modelsRoot: root };
}
