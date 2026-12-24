// V019: local-only vision loading must refuse external redirects (no external
// connection), detect missing WASM, wrong MIME and truncated model bytes with
// real file names, and keep text chat possible.  These Node checks cover the
// shared probe and the production main-thread preflight.
import test from "node:test";
import assert from "node:assert/strict";

import {
  LOCAL_VISION_FILES,
  VisionModelMissingError,
  probeLocalAssets,
} from "../vision/runtime/local-assets.js";
import { startVision } from "../vision/runtime/index.js";
import { installEnv } from "./vision_b008_harness.mjs";

const ROOT = "/vision/runtime/models";

function contentTypeFor(url) {
  if (/\.wasm$/.test(url)) return "application/wasm";
  if (/\.(mjs|js)$/.test(url)) return "text/javascript";
  return "application/octet-stream";
}

function response({ status = 200, contentType, length, chunks = ["abcd"], redirected = false } = {}) {
  const headers = new Map();
  if (contentType !== undefined) headers.set("content-type", contentType);
  if (length !== undefined) headers.set("content-length", String(length));
  let index = 0;
  return {
    status,
    ok: status >= 200 && status < 300,
    redirected,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: new TextEncoder().encode(chunks[index++]) };
          },
          async cancel() {},
        };
      },
    },
  };
}

function faultFetch(fault, target = "face_landmarker.task", when = "any") {
  const calls = [];
  const external = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, redirect: init.redirect });
    const rel = String(url).replace(ROOT + "/", "");
    if (fault === "redirect" && rel === target && (when === "any" || init.method === when)) {
      if (init.redirect !== "error") {
        external.push({ url, location: "https://external.invalid/evil/" + rel });
        throw new Error("mock followed external redirect");
      }
      throw new TypeError("Failed to fetch: redirect refused");
    }
    if (fault === "missing_wasm" && rel === "wasm/vision_wasm_internal.wasm") {
      return response({ status: 404, contentType: "text/plain", chunks: ["missing"] });
    }
    if (fault === "wrong_mime" && rel === target) {
      if (init.method === "HEAD") return response({ contentType: "application/octet-stream", length: 4 });
      return response({ contentType: "text/html", length: 4, chunks: ["<html>"] });
    }
    if (fault === "truncated" && rel === target) {
      if (init.method === "HEAD") return response({ contentType: "application/octet-stream", length: 100 });
      return response({ contentType: "application/octet-stream", length: 100, chunks: ["tiny"] });
    }
    const contentType = contentTypeFor(String(url));
    if (init.method === "HEAD") return response({ contentType, length: 4 });
    return response({ contentType, length: 4, chunks: ["data"] });
  };
  fetchImpl.calls = calls;
  fetchImpl.external = external;
  return fetchImpl;
}

test("V019 probe refuses HEAD/GET redirects before any external connection", async () => {
  const headRedirect = faultFetch("redirect", "vendor/vision_bundle.js");
  const headResult = await probeLocalAssets(headRedirect, { files: ["vendor/vision_bundle.js"] });
  assert.equal(headResult.ok, false);
  assert.deepEqual(headResult.missingFiles, ["vendor/vision_bundle.js"]);
  assert.match(headResult.details[0].reason, /请求失败:.*redirect/i);
  assert.equal(headRedirect.calls.every((c) => c.redirect === "error"), true);
  assert.equal(headRedirect.external.length, 0, "HEAD redirect never followed externally");

  const getRedirect = faultFetch("redirect", "vendor/vision_bundle.mjs", "GET");
  const getResult = await probeLocalAssets(getRedirect, { files: ["vendor/vision_bundle.mjs"] });
  assert.equal(getResult.ok, false);
  assert.deepEqual(getResult.missingFiles, ["vendor/vision_bundle.mjs"]);
  assert.deepEqual(getRedirect.calls.map((c) => `${c.method}:${c.redirect}`),
    ["HEAD:error", "GET:error"], "HEAD passes then GET redirect is refused");
  assert.equal(getRedirect.external.length, 0, "GET redirect never followed externally");

  // If a custom fetch reports a followed redirect, the probe rejects it too.
  const followed = async (url, init = {}) => response({
    status: 200, contentType: contentTypeFor(String(url)), length: 4, redirected: true,
  });
  const followedResult = await probeLocalAssets(followed, { files: ["face_landmarker.task"] });
  assert.equal(followedResult.ok, false);
  assert.match(followedResult.details[0].reason, /拒绝重定向/);
});

test("V019 probe detects missing WASM, wrong MIME and truncated model with real names", async () => {
  const missing = await probeLocalAssets(faultFetch("missing_wasm"));
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingFiles, ["wasm/vision_wasm_internal.wasm"]);
  assert.match(missing.failedFiles[0].reason, /HEAD 404/);

  const wrongMime = await probeLocalAssets(faultFetch("wrong_mime"));
  assert.equal(wrongMime.ok, false);
  assert.deepEqual(wrongMime.missingFiles, ["face_landmarker.task"]);
  assert.match(wrongMime.failedFiles[0].reason, /错误 MIME/);

  const truncated = await probeLocalAssets(faultFetch("truncated"));
  assert.equal(truncated.ok, false);
  assert.deepEqual(truncated.missingFiles, ["face_landmarker.task"]);
  assert.match(truncated.failedFiles[0].reason, /截断.*声明 100 字节.*实际 4 字节/);
});

test("V019 probe reads multi-chunk bodies fully and accepts exact declared length", async () => {
  const chunks = ["a".repeat(40), "b".repeat(60)];
  const exact = async (url, init = {}) => init.method === "HEAD"
    ? response({ contentType: contentTypeFor(String(url)), length: 100 })
    : response({ contentType: contentTypeFor(String(url)), length: 100, chunks });
  const ok = await probeLocalAssets(exact, { files: ["face_landmarker.task"] });
  assert.equal(ok.ok, true, JSON.stringify(ok));

  const shorter = async (url, init = {}) => init.method === "HEAD"
    ? response({ contentType: contentTypeFor(String(url)), length: 100 })
    : response({ contentType: contentTypeFor(String(url)), length: 100, chunks: ["a".repeat(99)] });
  const bad = await probeLocalAssets(shorter, { files: ["face_landmarker.task"] });
  assert.equal(bad.ok, false);
  assert.match(bad.details[0].reason, /截断/);
});

test("V019 main-thread runtime preflight rejects every local fault with real missing names", async () => {
  const env = installEnv();
  const oldFetch = globalThis.fetch;
  const video = env.fakeDocument.querySelector("#observation-video");
  video.readyState = 4;
  video.videoWidth = 320;
  video.videoHeight = 240;
  const faults = [
    ["missing_wasm", "wasm/vision_wasm_internal.wasm", "wasm/vision_wasm_internal.wasm", "any"],
    ["truncated", "face_landmarker.task", "face_landmarker.task", "any"],
    ["wrong_mime", "face_landmarker.task", "face_landmarker.task", "any"],
    ["redirect", "vendor/vision_bundle.mjs", "vendor/vision_bundle.mjs", "GET"],
  ];
  try {
    for (const [fault, target, expectedMissing, when] of faults) {
      const mocked = faultFetch(fault, target, when);
      globalThis.fetch = mocked;
      await assert.rejects(
        startVision(video, () => {}, {
          useWorker: false,
          localOnly: true,
          initTimeoutMs: 200,
          now: () => env.state.now,
        }),
        (error) => {
          assert.ok(error instanceof VisionModelMissingError, `${fault}: wrong error ${error}`);
          assert.deepEqual(error.missingFiles, [expectedMissing], `${fault}: missing list`);
          assert.match(error.message, /继续文字对话/, `${fault}: manual continue path`);
          return true;
        },
      );
      assert.equal(mocked.external.length, 0, `${fault}: no external attempt`);
      assert.equal(mocked.calls.some((c) => c.redirect === "error"), true, `${fault}: redirect refused`);
    }
    // Negative control: with clean local assets the same main path proceeds past
    // preflight into the module import stage (no missing-package error).
    const clean = faultFetch("none");
    globalThis.fetch = clean;
    await assert.rejects(
      startVision(video, () => {}, {
        useWorker: false,
        localOnly: true,
        initTimeoutMs: 150,
        now: () => env.state.now,
      }),
      (error) => {
        // Node cannot import an absolute browser module path; the point is the
        // failure happens after the clean preflight (module import stage), not
        // as a probe failure.
        assert.doesNotMatch(error.message, /本地视觉资源探测失败/);
        assert.match(error.message, /Cannot find module|ERR_MODULE_NOT_FOUND|import/i);
        return true;
      },
    );
    assert.equal(clean.calls.filter((c) => c.method === "HEAD").length, LOCAL_VISION_FILES.length);
    assert.equal(clean.calls.filter((c) => c.method === "GET").length, LOCAL_VISION_FILES.length);
  } finally {
    globalThis.fetch = oldFetch;
    env.restore();
  }
});

test("V019 generated Worker bundles the shared local-assets preflight", async () => {
  const { readFileSync } = await import("node:fs");
  const { dirname, join, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const bundle = readFileSync(join(root, "vision", "runtime", "worker.classic.js"), "utf8");
  assert.match(bundle, /async function probeLocalAssets/);
  assert.match(bundle, /probeLocalAssets\(fetch/);
  assert.match(bundle, /redirect: "error"/);
});
