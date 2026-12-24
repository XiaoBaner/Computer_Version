// V003 Worker lifecycle: init Promise settles once; ready, business error,
// native error, messageerror, cancel and timeout share cleanup; 5s/no-ready
// timeout terminates; manual cancel never falls back and late ready self-destroys;
// native failure falls back to main thread only when still authorized and local
// assets are complete, and the main thread has its own init timeout.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv } from "./vision_b008_harness.mjs";
import { startVision } from "../vision/runtime/index.js";
import { VisionModelMissingError } from "../vision/runtime/local-assets.js";

class ScriptedWorker extends EventTarget {
  static instances = [];
  constructor(url) {
    super();
    this.url = String(url);
    this.posted = [];
    this.log = [];
    this.closed = 0;
    this.terminated = 0;
    ScriptedWorker.instances.push(this);
    this.log.push("construct");
  }
  postMessage(data) {
    this.posted.push(data);
    this.log.push({ post: data?.type });
  }
  terminate() {
    this.terminated += 1;
    this.log.push("terminate");
  }
  emit(data) {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: data });
    this.dispatchEvent(event);
  }
  error(message = "script failed") {
    const event = new Event("error");
    Object.defineProperty(event, "message", { value: message });
    this.dispatchEvent(event);
  }
  messageerror() {
    this.dispatchEvent(new Event("messageerror"));
  }
}

function setup({ localOnly = true, extra = {} } = {}) {
  const env = installEnv();
  ScriptedWorker.instances = [];
  globalThis.Worker = ScriptedWorker;
  const video = env.fakeDocument.querySelector("#observation-video");
  video.readyState = 4;
  video.videoWidth = 320;
  video.videoHeight = 240;
  const notices = [];
  const errors = [];
  const stages = [];
  const observations = [];
  const options = {
    now: () => env.state.now,
    useWorker: true,
    localOnly,
    initTimeoutMs: 60,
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
    env, video, notices, errors, stages, observations, options,
    workers: ScriptedWorker.instances,
    cleanup() { env.restore(); },
  };
}

test("ready resolves init once, stop terminates cleanly and late ready is ignored", async () => {
  const s = setup();
  try {
    let resolves = 0;
    const promise = startVision(s.video, () => {}, s.options).then((stop) => { resolves += 1; return stop; });
    assert.equal(s.workers.length, 1, "one Worker constructed");
    assert.equal(s.workers[0].posted[0]?.type, "init", "init sent to Worker");
    assert.equal(s.workers[0].terminated, 0);
    s.workers[0].emit({ type: "ready" });
    s.workers[0].emit({ type: "ready" }); // duplicate ready must not settle again
    const stop = await promise;
    await Promise.resolve();
    assert.equal(resolves, 1, "init promise settled exactly once");
    assert.equal(typeof stop, "function");
    stop();
    stop(); // idempotent
    assert.ok(s.workers[0].terminated >= 1, "Worker terminated on stop");
    assert.ok(s.workers[0].posted.some((m) => m?.type === "close"), "close posted on stop");
    const before = s.workers[0].terminated;
    s.workers[0].emit({ type: "ready" }); // late ready after stop self-destroys
    assert.ok(s.workers[0].terminated > before, "late ready destroys Worker");
  } finally { s.cleanup(); }
});

test("no ready within initTimeoutMs rejects with VISION_INIT_TIMEOUT and terminates", async () => {
  const s = setup({ extra: { initTimeoutMs: 25 } });
  try {
    const started = Date.now();
    await assert.rejects(
      startVision(s.video, () => {}, s.options),
      (error) => error.code === "VISION_INIT_TIMEOUT" && /超时/.test(error.message),
    );
    assert.ok(Date.now() - started < 1000, "timeout honored without hanging");
    assert.equal(s.workers.length, 1);
    assert.ok(s.workers[0].terminated >= 1, "timed out Worker terminated");
    assert.deepEqual(s.notices, [], "timeout never falls back to main thread");
    assert.deepEqual(s.errors, []);
  } finally { s.cleanup(); }
});

test("manual cancel rejects AbortError, terminates, never falls back; late ready self-destroys", async () => {
  const s = setup();
  try {
    const controller = new AbortController();
    const promise = startVision(s.video, () => {}, s.options, { signal: controller.signal });
    assert.equal(s.workers.length, 1);
    controller.abort();
    await assert.rejects(promise, (error) => error.name === "AbortError" && error.code === "VISION_CANCELLED");
    assert.ok(s.workers[0].terminated >= 1, "cancelled Worker terminated");
    assert.deepEqual(s.notices, [], "manual cancel never falls back");
    const before = s.workers[0].terminated;
    s.workers[0].emit({ type: "ready" });
    assert.ok(s.workers[0].terminated > before, "late ready self-destroys");
  } finally { s.cleanup(); }
});

test("already-aborted signal rejects before constructing a Worker", async () => {
  const s = setup();
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      startVision(s.video, () => {}, s.options, { signal: controller.signal }),
      (error) => error.name === "AbortError",
    );
    assert.equal(s.workers.length, 0, "no Worker constructed for pre-aborted signal");
    assert.deepEqual(s.notices, []);
  } finally { s.cleanup(); }
});

test("native error falls back to main thread once when authorized and local assets complete", async () => {
  const s = setup({ localOnly: false, extra: { initTimeoutMs: 500 } });
  try {
    const promise = startVision(s.video, () => {}, s.options);
    assert.equal(s.workers.length, 1);
    s.workers[0].error("Worker 脚本错误：boom");
    const stop = await promise;
    assert.equal(typeof stop, "function", "main thread start returned its stop function");
    assert.equal(s.workers.length, 1, "only one Worker ever constructed (main-thread fallback, no retry loop)");
    assert.ok(s.workers[0].terminated >= 1, "failed Worker terminated");
    assert.deepEqual(s.notices, ["Worker 原生加载失败，已回退主线程"]);
    assert.ok(s.stages.some((name) => String(name).startsWith("bundle(local)")),
      "main thread actually initialized: " + JSON.stringify(s.stages));
    stop();
  } finally { s.cleanup(); }
});

test("native error does not fall back when authorization is revoked during failure", async () => {
  const s = setup({ localOnly: false, extra: { initTimeoutMs: 500 } });
  try {
    const controller = new AbortController();
    const promise = startVision(s.video, () => {}, s.options, { signal: controller.signal });
    s.workers[0].error("Worker 脚本错误：boom");
    controller.abort(); // same synchronous turn: authorization gone before catch resumes
    await assert.rejects(promise, (error) => error.name === "AbortError");
    assert.deepEqual(s.notices, [], "revoked authorization never falls back");
    assert.equal(s.workers.length, 1);
    assert.ok(s.workers[0].terminated >= 1);
  } finally { s.cleanup(); }
});

test("native error does not fall back when local assets are incomplete", async () => {
  const s = setup({ localOnly: true, extra: { initTimeoutMs: 500 } });
  const oldFetch = globalThis.fetch;
  try {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, method: init.method });
      if (init.method === "HEAD") {
        return { status: 200, ok: true, headers: { get: () => "application/octet-stream" }, body: null };
      }
      return { status: 404, ok: false, headers: { get: () => "text/html" }, body: null };
    };
    const promise = startVision(s.video, () => {}, s.options);
    s.workers[0].error("Worker 脚本错误：boom");
    await assert.rejects(promise, (error) => error.code === "VISION_WORKER_NATIVE_ERROR");
    assert.ok(calls.some((c) => c.method === "GET"), "local assets probed via GET before fallback");
    assert.deepEqual(s.notices, [], "missing local assets block main-thread fallback");
    assert.equal(s.workers.length, 1);
    assert.ok(s.workers[0].terminated >= 1);
    assert.deepEqual(s.errors, []);
  } finally {
    globalThis.fetch = oldFetch;
    s.cleanup();
  }
});

test("Worker business error rejects once with cleanup and no fallback", async () => {
  const s = setup();
  try {
    const promise = startVision(s.video, () => {}, s.options);
    s.workers[0].emit({ type: "error", message: "模型初始化失败", code: "VISION_WORKER_INIT_ERROR" });
    await assert.rejects(promise, (error) => error.message === "模型初始化失败" && error.code === "VISION_WORKER_INIT_ERROR");
    assert.ok(s.workers[0].terminated >= 1);
    assert.deepEqual(s.notices, [], "business error does not fall back");
    assert.deepEqual(s.errors, []);
  } finally { s.cleanup(); }
});

test("Worker local-missing error maps to VisionModelMissingError with real names", async () => {
  const s = setup();
  try {
    const promise = startVision(s.video, () => {}, s.options);
    s.workers[0].emit({
      type: "error",
      message: "本地视觉模型缺失：GET 404",
      code: "VISION_LOCAL_ASSET_MISSING",
      missingFiles: ["vendor/vision_bundle.js"],
    });
    await assert.rejects(promise, (error) => {
      assert.ok(error instanceof VisionModelMissingError);
      assert.deepEqual(error.missingFiles, ["vendor/vision_bundle.js"]);
      assert.match(error.message, /继续文字对话/);
      return true;
    });
    assert.ok(s.workers[0].terminated >= 1);
    assert.deepEqual(s.notices, [], "missing local packages do not attempt another fallback");
  } finally { s.cleanup(); }
});

test("Worker messageerror rejects once with cleanup and no fallback", async () => {
  const s = setup();
  try {
    const promise = startVision(s.video, () => {}, s.options);
    s.workers[0].messageerror();
    await assert.rejects(promise, (error) => error.code === "VISION_WORKER_MESSAGE_ERROR");
    assert.ok(s.workers[0].terminated >= 1);
    assert.deepEqual(s.notices, []);
    assert.deepEqual(s.errors, []);
  } finally { s.cleanup(); }
});

test("main-thread init timeout uses its own initTimeoutMs and cleans up", async () => {
  const s = setup({ localOnly: false, extra: { initTimeoutMs: 25 } });
  try {
    s.options.useWorker = false;
    // A module whose FilesetResolver never resolves simulates a hung main-thread init.
    const hangingModule = "data:text/javascript;charset=utf-8," + encodeURIComponent(
      "export const FilesetResolver = { forVisionTasks: () => new Promise(() => {}) };\n"
      + "export const FaceLandmarker = { createFromOptions: async () => ({ close() {} }) };\n",
    );
    s.options.moduleUrl = hangingModule;
    await assert.rejects(
      startVision(s.video, () => {}, s.options),
      (error) => error.code === "VISION_INIT_TIMEOUT" && /主线程视觉/.test(error.message),
    );
    assert.deepEqual(s.notices, [], "main-thread timeout is not wrapped as native fallback");
  } finally { s.cleanup(); }
});
