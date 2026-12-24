// V017: a Worker that never becomes ready times out, is terminated, and falls
// back to the main thread at most once when authorization and local assets are
// valid.  A late ready from the timed-out Worker is ignored/destroyed.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv } from "./vision_b008_harness.mjs";
import { startVision } from "../vision/runtime/index.js";

class SilentWorker extends EventTarget {
  static instances = [];
  constructor(url) {
    super();
    this.url = String(url);
    this.posted = [];
    this.terminated = 0;
    this.terminateTimes = [];
    SilentWorker.instances.push(this);
  }
  postMessage(data) { this.posted.push(data); }
  terminate() { this.terminated += 1; this.terminateTimes.push(Date.now()); }
  emit(data) {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: data });
    this.dispatchEvent(event);
  }
}

function setup({ localOnly = false, initTimeoutMs = 40, extra = {} } = {}) {
  const env = installEnv();
  SilentWorker.instances = [];
  globalThis.Worker = SilentWorker;
  const video = env.fakeDocument.querySelector("#observation-video");
  video.readyState = 4;
  video.videoWidth = 320;
  video.videoHeight = 240;
  const notices = [];
  const errors = [];
  const stages = [];
  const options = {
    now: () => env.state.now,
    useWorker: true,
    localOnly,
    initTimeoutMs,
    statsIntervalMs: 100000,
    calibrateMs: 0,
    onNotice: (message) => notices.push(message),
    onError: (message) => errors.push(message),
    onStage: (name) => stages.push(name),
    ...extra,
  };
  if (!localOnly) {
    options.moduleUrl = env.createModule();
    options.wasmRoot = "fake://wasm";
    options.modelUrl = "fake://model";
    options.umdUrlLocal = "/vision/runtime/models/vendor/vision_bundle.js";
    options.umdUrlRemote = null;
  }
  return {
    env, video, notices, errors, stages, options,
    workers: SilentWorker.instances,
    cleanup() { env.restore(); },
  };
}

test("V017 timeout terminates the silent Worker and falls back to the main thread exactly once", async () => {
  const s = setup({ localOnly: false, initTimeoutMs: 40 });
  try {
    const startedAt = Date.now();
    const promise = startVision(s.video, () => {}, s.options);
    assert.equal(s.workers.length, 1);
    const lateWorker = s.workers[0];
    const stop = await promise;
    assert.equal(typeof stop, "function", "main-thread fallback resolves with its stop function");
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 30 && elapsed < 2000, `timeout honored promptly: ${elapsed}ms`);
    assert.equal(s.workers.length, 1, "fallback never constructs a second Worker");
    assert.ok(lateWorker.terminated >= 1, "timed-out Worker terminated");
    assert.deepEqual(s.notices, ["Worker 初始化超时，已回退主线程"]);
    assert.ok(s.stages.some((name) => String(name).startsWith("bundle(local)")),
      "main thread actually initialized: " + JSON.stringify(s.stages));
    assert.deepEqual(s.errors, []);

    // A late ready from the old Worker (equivalent to the 6s old ready) must
    // not create a second instance, a second fallback, or disturb main thread.
    const beforeTerminate = lateWorker.terminated;
    lateWorker.emit({ type: "ready" });
    await Promise.resolve();
    assert.ok(lateWorker.terminated > beforeTerminate, "late ready destroys the old Worker again");
    assert.equal(s.workers.length, 1, "still one Worker instance");
    assert.deepEqual(s.notices, ["Worker 初始化超时，已回退主线程"], "no repeated fallback notice");
    stop();
    stop();
    assert.deepEqual(s.errors, [], "stop after fallback shows no error");
  } finally { s.cleanup(); }
});

test("V017 timeout does not fall back when local assets are incomplete (negative control)", async () => {
  const s = setup({ localOnly: true, initTimeoutMs: 30 });
  const oldFetch = globalThis.fetch;
  try {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, redirect: init.redirect });
      if (init.method === "HEAD") {
        return { status: 200, ok: true, redirected: false,
          headers: { get: () => "application/octet-stream" }, body: null };
      }
      return { status: 404, ok: false, redirected: false,
        headers: { get: () => "text/html" }, body: null };
    };
    await assert.rejects(
      startVision(s.video, () => {}, s.options),
      (error) => error.code === "VISION_INIT_TIMEOUT" && /超时/.test(error.message),
    );
    assert.equal(s.workers.length, 1);
    assert.ok(s.workers[0].terminated >= 1, "timed-out Worker terminated");
    assert.equal(calls.some((c) => c.redirect === "error"), true, "asset probe refuses redirects");
    assert.ok(calls.some((c) => c.method === "GET"), "local assets checked with GET before fallback");
    assert.deepEqual(s.notices, [], "missing local assets block main-thread fallback");
    assert.deepEqual(s.errors, []);
  } finally {
    globalThis.fetch = oldFetch;
    s.cleanup();
  }
});

test("V017 authorization revoked while timeout fallback checks assets never starts main thread", async () => {
  const s = setup({ localOnly: true, initTimeoutMs: 20 });
  const oldFetch = globalThis.fetch;
  try {
    const controller = new AbortController();
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method });
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (init.method === "HEAD") {
        return { status: 200, ok: true, redirected: false,
          headers: { get: () => "application/octet-stream" }, body: null };
      }
      const contentType = /\.wasm$/.test(url) ? "application/wasm"
        : /\.(mjs|js)$/.test(url) ? "text/javascript" : "application/octet-stream";
      return {
        status: 200, ok: true, redirected: false,
        headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
        body: { getReader() {
          let sent = false;
          return {
            async read() {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: new Uint8Array([1, 2, 3, 4]) };
            },
            async cancel() {},
          };
        } },
      };
    };
    const promise = startVision(s.video, () => {}, s.options, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 35)); // timeout fired; fallback probe in flight
    controller.abort();
    await assert.rejects(promise, (error) => error.name === "AbortError");
    assert.ok(calls.some((c) => c.method === "HEAD"), "fallback asset check was in progress");
    assert.equal(s.workers.length, 1);
    assert.ok(s.workers[0].terminated >= 1, "timed-out Worker terminated");
    assert.deepEqual(s.notices, [], "revoked authorization suppresses fallback notice");
    assert.deepEqual(s.stages, [], "main thread never initialized");
  } finally {
    globalThis.fetch = oldFetch;
    s.cleanup();
  }
});
