// V004 local asset manifest/probe: same-origin allowlist only, HEAD success is
// not GET success, missing files include real names and keep text chat usable.
import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_LOCAL_MODELS_ROOT,
  LOCAL_VISION_FILES,
  VisionModelMissingError,
  localAssetPaths,
  probeLocalAssets,
  resolveLocalAsset,
  toVisionModelMissingError,
} from "../vision/runtime/local-assets.js";
import { validateLocalVisionConfig } from "../vision/runtime/index.js";

function makeResponse({ status = 200, contentType = "application/javascript", length, chunks } = {}) {
  const headers = new Map();
  if (contentType !== undefined) headers.set("content-type", contentType);
  if (length !== undefined) headers.set("content-length", String(length));
  // 响应体按 Content-Length 给出真实字节数；显式 chunks 时逐块读出（V019 全量校验）。
  const bodyChunks = chunks !== undefined
    ? chunks
    : [length !== undefined && length > 0 ? "a".repeat(length) : "abc"];
  let index = 0;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= bodyChunks.length) return { done: true, value: undefined };
            const chunk = bodyChunks[index++];
            return { done: false, value: new TextEncoder().encode(chunk) };
          },
          async cancel() {},
        };
      },
    },
  };
}

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, redirect: init.redirect });
    return handler(url, init);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test("resolveLocalAsset only accepts allowlisted same-origin local files", () => {
  const paths = localAssetPaths();
  assert.equal(paths.modelsRoot, DEFAULT_LOCAL_MODELS_ROOT);
  assert.equal(paths.moduleUrl, "/vision/runtime/models/vendor/vision_bundle.mjs");
  assert.equal(paths.umdUrlLocal, "/vision/runtime/models/vendor/vision_bundle.js");
  assert.equal(paths.wasmRoot, "/vision/runtime/models/wasm");
  assert.equal(paths.modelUrl, "/vision/runtime/models/face_landmarker.task");
  assert.deepEqual(paths.files, LOCAL_VISION_FILES.map((rel) => `${DEFAULT_LOCAL_MODELS_ROOT}/${rel}`));
  for (const rel of LOCAL_VISION_FILES) {
    assert.equal(resolveLocalAsset(rel), `${DEFAULT_LOCAL_MODELS_ROOT}/${rel}`);
    assert.equal(resolveLocalAsset(`${DEFAULT_LOCAL_MODELS_ROOT}/${rel}`), `${DEFAULT_LOCAL_MODELS_ROOT}/${rel}`);
  }
  assert.equal(resolveLocalAsset("wasm"), "/vision/runtime/models/wasm");
  assert.equal(resolveLocalAsset("vendor"), "/vision/runtime/models/vendor");

  const rejected = [
    "https://cdn.example.net/vision_bundle.mjs",
    "http://localhost/x.js",
    "//cdn.example.net/wasm/vision_wasm_internal.wasm",
    "data:text/javascript,export default 1",
    "C:\\models\\vendor\\vision_bundle.mjs",
    "/vision/runtime/models/vendor/../../secret.js",
    "/vision/runtime/models/vendor/vision_bundle.mjs?x=1",
    "/vision/runtime/models/vendor/vision_bundle.mjs#frag",
    "/vision/runtime/models/vendor/other.js",
    "/elsewhere/vendor/vision_bundle.js",
    "",
  ];
  for (const bad of rejected) {
    assert.throws(() => resolveLocalAsset(bad), new RegExp("拒绝|不能为空|不在清单"), `should reject ${bad}`);
  }
  assert.throws(() => localAssetPaths("https://cdn.example.net/models"), /同源本地路径/);
});

test("validateLocalVisionConfig locks local mode to the allowlist and rejects CDN fallback", () => {
  const good = {
    moduleUrl: "/vision/runtime/models/vendor/vision_bundle.mjs",
    umdUrlLocal: "/vision/runtime/models/vendor/vision_bundle.js",
    wasmRoot: "/vision/runtime/models/wasm",
    modelUrl: "/vision/runtime/models/face_landmarker.task",
    umdUrlRemote: null,
    localOnly: true,
  };
  assert.equal(validateLocalVisionConfig(good), good);

  assert.throws(() => validateLocalVisionConfig({ ...good, moduleUrl: "https://cdn.example.net/vision_bundle.mjs" }),
    (error) => error instanceof VisionModelMissingError && error.missingFiles.some((x) => String(x).startsWith("moduleUrl")));
  assert.throws(() => validateLocalVisionConfig({ ...good, umdUrlRemote: "https://cdn.example.net/vision_bundle.js" }),
    (error) => error instanceof VisionModelMissingError
      && /umdUrlRemote/.test(error.message) && /禁止外域或 CDN 回退/.test(error.message));
  assert.throws(() => validateLocalVisionConfig({ ...good, wasmRoot: "https://cdn.example.net/wasm" }),
    (error) => error instanceof VisionModelMissingError && /wasmRoot/.test(error.message));
  assert.throws(() => validateLocalVisionConfig({ ...good, moduleUrl: "/vision/runtime/models/vendor/other.js" }),
    VisionModelMissingError);

  // Explicit localOnly:false is the only escape hatch used by tests/debug tools.
  const debugConfig = { ...good, moduleUrl: "data:text/javascript,export default 1", localOnly: false };
  assert.equal(validateLocalVisionConfig(debugConfig), debugConfig);
});

test("probeLocalAssets verifies HEAD and GET status, MIME, length and body", async () => {
  const allGood = mockFetch((_url, init) => {
    const rel = String(init.method);
    if (rel === "HEAD") return makeResponse({ status: 200, contentType: "application/octet-stream", length: 12 });
    return makeResponse({ status: 200, contentType: _url.endsWith(".js") || _url.endsWith(".mjs")
      ? "text/javascript" : _url.endsWith(".wasm") ? "application/wasm" : "application/octet-stream", length: 12 });
  });
  const okResult = await probeLocalAssets(allGood);
  assert.equal(okResult.ok, true);
  assert.deepEqual(okResult.missingFiles, []);
  assert.equal(okResult.details.length, LOCAL_VISION_FILES.length);
  assert.equal(allGood.calls.filter((c) => c.method === "HEAD").length, LOCAL_VISION_FILES.length);
  assert.equal(allGood.calls.filter((c) => c.method === "GET").length, LOCAL_VISION_FILES.length);
  assert.ok(allGood.calls.every((c) => c.url.startsWith("/vision/runtime/models/") && !/^https?:/i.test(c.url)));
  assert.ok(allGood.calls.every((c) => c.redirect === "error"), "HEAD/GET must refuse redirects (V019)");

  // HEAD 200 is not GET success: GET 404 for a single file lists that real file.
  const get404 = mockFetch((url, init) => {
    if (url.endsWith("face_landmarker.task") && init.method === "GET") return makeResponse({ status: 404, contentType: "text/html" });
    return makeResponse({ status: 200, contentType: url.endsWith(".task") ? "application/octet-stream"
      : url.endsWith(".wasm") ? "application/wasm" : "text/javascript", length: 12 });
  });
  const missing = await probeLocalAssets(get404);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingFiles, ["face_landmarker.task"]);
  assert.match(missing.failedFiles[0].reason, /GET 404/);

  // HEAD failure itself.
  const head404 = mockFetch((url, init) => init.method === "HEAD"
    ? makeResponse({ status: 404, contentType: "text/plain" })
    : makeResponse({ status: 200, contentType: url.endsWith(".task") ? "application/octet-stream"
      : url.endsWith(".wasm") ? "application/wasm" : "text/javascript", length: 12 }));
  const missHead = await probeLocalAssets(head404);
  assert.equal(missHead.ok, false);
  assert.equal(missHead.missingFiles.length, LOCAL_VISION_FILES.length);
  assert.ok(missHead.details.every((d) => /HEAD 404/.test(d.reason)));
});

test("probeLocalAssets catches wrong MIME, truncated/empty body, missing length and offline errors", async () => {
  const wrongMime = mockFetch((url, init) => init.method === "HEAD"
    ? makeResponse({ status: 200, contentType: "text/plain", length: 12 })
    : makeResponse({ status: 200, contentType: "text/html", length: 12 }));
  const mime = await probeLocalAssets(wrongMime, { files: ["face_landmarker.task"] });
  assert.equal(mime.ok, false);
  assert.match(mime.details[0].reason, /错误 MIME/);

  const zeroLength = mockFetch((url, init) => init.method === "HEAD"
    ? makeResponse({ status: 200, contentType: "application/octet-stream", length: 1 })
    : makeResponse({ status: 200, contentType: "application/octet-stream", length: 0 }));
  const zero = await probeLocalAssets(zeroLength, { files: ["face_landmarker.task"] });
  assert.equal(zero.ok, false);
  assert.match(zero.details[0].reason, /为空\/截断/);

  const emptyBody = mockFetch((url, init) => init.method === "HEAD"
    ? makeResponse({ status: 200, contentType: "application/octet-stream", length: 1 })
    : makeResponse({ status: 200, contentType: "application/octet-stream", chunks: [] }));
  const empty = await probeLocalAssets(emptyBody, { files: ["face_landmarker.task"] });
  assert.equal(empty.ok, false);
  assert.match(empty.details[0].reason, /响应体为空/);

  // A static server that omits Content-Length is accepted when the body is readable.
  const noLength = mockFetch((_url, init) => init.method === "HEAD"
    ? makeResponse({ status: 200, contentType: "application/octet-stream" })
    : makeResponse({ status: 200, contentType: "application/octet-stream", chunks: ["ok"] }));
  const noLengthResult = await probeLocalAssets(noLength, { files: ["face_landmarker.task"] });
  assert.equal(noLengthResult.ok, true, JSON.stringify(noLengthResult));

  const offline = mockFetch(() => { throw new Error("offline"); });
  const off = await probeLocalAssets(offline, { files: ["face_landmarker.task"] });
  assert.equal(off.ok, false);
  assert.match(off.details[0].reason, /请求失败/);

  // HEAD-only probe intentionally ignores GET failures (used by live preflight).
  const headOnly = mockFetch((url, init) => init.method === "HEAD"
    ? makeResponse({ status: 200, contentType: "application/octet-stream", length: 1 })
    : makeResponse({ status: 404, contentType: "text/html" }));
  const headOnlyResult = await probeLocalAssets(headOnly, { files: ["face_landmarker.task"], verifyGet: false });
  assert.equal(headOnlyResult.ok, true);
  assert.equal(headOnly.calls.some((c) => c.method === "GET"), false);
});

test("VisionModelMissingError carries real missing names and a manual continue path", () => {
  const error = new VisionModelMissingError(["vendor/vision_bundle.js", "face_landmarker.task"], "GET 404");
  assert.equal(error.name, "VisionModelMissingError");
  assert.equal(error.code, "VISION_LOCAL_ASSET_MISSING");
  assert.deepEqual(error.missingFiles, ["vendor/vision_bundle.js", "face_landmarker.task"]);
  assert.match(error.message, /vendor\/vision_bundle\.js/);
  assert.match(error.message, /face_landmarker\.task/);
  assert.match(error.message, /GET 404/);
  assert.match(error.message, /继续文字对话/);
  assert.equal(toVisionModelMissingError(error), error);
  const wrapped = toVisionModelMissingError(new Error("GET 404"), ["wasm/vision_wasm_internal.wasm"]);
  assert.equal(wrapped.name, "VisionModelMissingError");
  assert.deepEqual(wrapped.missingFiles, ["wasm/vision_wasm_internal.wasm"]);
  assert.match(wrapped.message, /GET 404/);
});
