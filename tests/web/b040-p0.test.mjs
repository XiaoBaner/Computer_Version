// B040 P0 真实可复跑测试：A043 / A044 / A053 / A054 / A056 / A057。
// 说明：FLOW 用例使用真实产品模块 + 确定性 DOM/时钟/音频替身；不是真机、
// 真实模型或真实浏览器测量。开发验证按 SCOPE-CHANGE-2026-12-24 降轮次，
// 但保留每个用例的真实分支与关键变体。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createSculptLoader } from "../../web/avatar-preview/sculpt-loader.mjs";
import { bindSculpt } from "../../web/avatar-preview/sculpt.mjs";
import { loadResource, dropRejectedCaches, MODEL_TRANSFER_TIMEOUT_MS } from "../../web/avatar-preview/human.mjs";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import {
  parseVisemeTimeline, visemeSampleAt, createVisemeTimelineReceiver,
  TIMELINE_MAX_INTERVALS,
} from "../../web/avatar-preview/v4/viseme-timeline.mjs";
import { validateEventMessage } from "../../web/avatar-preview/v4/contract-check.mjs";
import {
  createTimingNegotiator, validateTimingMessage, TIMING_EXTENSION,
} from "../../web/avatar-preview/v4/timing-negotiation.mjs";
import {
  createTimelineSession, stepTick, makeSpeech, chunkSpeech,
  expectedSampleAt, restoreAudioGlobals,
} from "./b040-harness.mjs";

const EVENT_CONTRACT = JSON.parse(readFileSync(new URL("../../contracts/events.v1.json", import.meta.url), "utf8"));
const TIMING_CONTRACT = JSON.parse(readFileSync(new URL("../../contracts/timing-extension.v1.json", import.meta.url), "utf8"));

// ---------------------------------------------------------------- A043
function manualTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms = 0) { const id = ++nextId; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      const due = [...timers.entries()].filter(([, item]) => item.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, item] of due) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        item.fn();
      }
    },
    pending() { return timers.size; },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function makeLoaderHarness() {
  const timers = manualTimers();
  const statuses = [];
  const previews = [];
  const errors = [];
  const figure = {
    loads: [], disposed: 0, shown: 0,
    load(draft) {
      const pending = deferred();
      this.loads.push({ draft, ...pending });
      return pending.promise;
    },
    dispose() { this.disposed += 1; },
    show() { this.shown += 1; },
  };
  const loader = createSculptLoader({
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    clearTimeout: (id) => timers.clearTimeout(id),
    debounceMs: 16, noticeMs: 350,
  });
  const handlers = {
    preview: (_fig, draft) => previews.push(draft),
    status: (message, canSave) => statuses.push({ message, canSave }),
    onError: (error) => errors.push(error),
  };
  return { timers, statuses, previews, errors, figure, loader, handlers };
}

test("A043 rapid 3D outfit switches: only the last successful load can save, stale results are ignored", async () => {
  // 竞态类：3 次不同延迟/失败顺序（原 runs=20，开发验证降轮次）。
  for (let run = 0; run < 3; run += 1) {
    const { timers, loader, figure, handlers, statuses, previews, errors } = makeLoaderHarness();
    assert.equal(loader.start(figure, handlers), true);
    assert.equal(loader.canSave(), false, `run ${run}: cannot save before first load`);

    loader.update("draft-1");
    timers.advance(16);
    loader.update("draft-2");
    timers.advance(16);
    loader.update("draft-3");
    timers.advance(16);
    assert.deepEqual(figure.loads.map((item) => item.draft), ["draft-1", "draft-2", "draft-3"]);
    assert.equal(loader.canSave(), false, `run ${run}: save blocked while loading`);
    assert.equal(loader.takeForSave(), null, `run ${run}: cannot commit an unloaded model`);

    // 最后一版先完成：允许保存；旧版稍后失败/成功后都不能回写。
    figure.loads[2].resolve();
    await flushMicrotasks();
    assert.deepEqual(previews, ["draft-3"], `run ${run}: latest preview only`);
    assert.equal(loader.canSave(), true, `run ${run}: latest success enables save`);
    assert.deepEqual(statuses.at(-1), { message: "", canSave: true });
    assert.equal(timers.pending(), 0, `run ${run}: no lingering timers after success`);

    figure.loads[1].reject(new Error("network"));
    await flushMicrotasks();
    figure.loads[0].resolve();
    await flushMicrotasks();
    assert.deepEqual(previews, ["draft-3"], `run ${run}: stale load cannot repaint`);
    assert.equal(loader.canSave(), true, `run ${run}: stale failure/success cannot change save gate`);
    assert.deepEqual(statuses.at(-1), { message: "", canSave: true });
    assert.equal(errors.length, 0, `run ${run}: stale errors are ignored`);
    const taken = loader.takeForSave();
    assert.ok(taken, `run ${run}: final loaded draft may save`);
    assert.equal(taken.draft, "draft-3");
    assert.equal(taken.figure, figure);
    assert.equal(loader.canSave(), false, `run ${run}: one-shot save gate`);
    loader.close();
    assert.equal(figure.disposed, 0, `run ${run}: committed figure is not disposed by close`);
  }
});

test("A043 failed load blocks save, retry succeeds, and a newer load invalidates the previous success", async () => {
  const { timers, loader, figure, handlers, statuses, previews, errors } = makeLoaderHarness();
  loader.start(figure, handlers);

  loader.update("bad-draft");
  timers.advance(16);
  figure.loads[0].reject(new Error("素材加载失败"));
  await flushMicrotasks();
  assert.deepEqual(statuses.at(-1), { message: "此搭配加载失败，请重选或重置", canSave: false });
  assert.equal(loader.canSave(), false);
  assert.equal(loader.takeForSave(), null);
  assert.equal(errors.length, 1);
  assert.equal(figure.disposed, 0, "retry keeps the temporary model alive");

  loader.update("good-draft");
  timers.advance(16);
  timers.advance(334);
  assert.deepEqual(statuses.at(-1), { message: "正在加载搭配…", canSave: false },
    "slow load shows loading notice and keeps save disabled");
  figure.loads[1].resolve();
  await flushMicrotasks();
  assert.deepEqual(previews, ["good-draft"]);
  assert.deepEqual(statuses.at(-1), { message: "", canSave: true });
  assert.equal(loader.canSave(), true);
  assert.equal(timers.pending(), 0);

  // 开始下一次加载的同一时刻，上一版成功不再可保存。
  loader.update("pending-draft");
  assert.equal(loader.canSave(), false, "starting a new load immediately clears save");
  assert.equal(loader.takeForSave(), null);
  timers.advance(16);
  figure.loads[2].reject(new Error("bad"));
  await flushMicrotasks();
  assert.equal(loader.canSave(), false, "failed newer load does not fall back to old success");
  assert.equal(loader.takeForSave(), null);
  loader.close();
  assert.equal(figure.disposed, 1);
});

test("A043 closing during load clears timers and temporary model; late results cannot write back", async () => {
  // 取消/关闭类：2 次代表执行（原 runs=20，开发验证降轮次）。
  for (let run = 0; run < 2; run += 1) {
    const { timers, loader, figure, handlers, statuses, previews } = makeLoaderHarness();
    loader.start(figure, handlers);
    loader.update("draft-1");
    timers.advance(16);
    loader.update("draft-2");
    timers.advance(16);
    timers.advance(100);
    assert.ok(loader.pendingTimers() >= 1, `run ${run}: notice timer armed while loading`);
    const statusCount = statuses.length;

    assert.equal(loader.close(), true);
    assert.equal(figure.disposed, 1, `run ${run}: temporary model disposed exactly once on close`);
    assert.equal(loader.pendingTimers(), 0, `run ${run}: all timers cleared on close`);
    assert.equal(loader.isActive(), false);
    assert.equal(loader.canSave(), false);
    assert.equal(loader.takeForSave(), null);
    assert.equal(loader.update("after-close"), false, `run ${run}: closed editor ignores edits`);
    assert.equal(figure.loads.length, 2, `run ${run}: no new load after close`);
    assert.equal(loader.close(), false);
    assert.equal(figure.disposed, 1, `run ${run}: close is idempotent`);

    // 旧请求在关闭后完成：不重绘、不写状态、不重新启用保存。
    figure.loads[0].resolve();
    figure.loads[1].reject(new Error("late"));
    await flushMicrotasks();
    assert.equal(previews.length, 0, `run ${run}: closed editor never previews late load`);
    assert.equal(statuses.length, statusCount, `run ${run}: closed editor never writes status`);
    assert.equal(loader.canSave(), false);
    assert.equal(timers.pending(), 0);
  }
});

// 真实 sculpt.mjs 的 DOM 接线烟测：打开编辑器、初始化失败给出明确回退、关闭清理。
test("A043 sculpt.mjs DOM wiring: opening reports explicit fallback when 3D init fails, closing cleans up", async (t) => {
  const previous = {
    document: globalThis.document, localStorage: globalThis.localStorage,
    ResizeObserver: globalThis.ResizeObserver, location: globalThis.location,
    history: globalThis.history, warn: console.warn,
  };
  const makeElement = (tag = "div") => {
    const node = {
      tagName: tag.toUpperCase(), children: [], listeners: {}, dataset: {}, style: {},
      hidden: false, disabled: false, textContent: "", scrollTop: 0, width: 300, height: 150,
      clientWidth: 620, clientHeight: 750, open: false,
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      dispatch(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); },
      setAttribute(name, value) { this[name] = value; },
      append(...items) { this.children.push(...items); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      querySelector() { return null; }, querySelectorAll() { return []; },
      focus() {}, remove() {},
    };
    if (tag === "canvas") {
      node.getContext = () => ({
        canvas: node, clearRect() {}, drawImage() {}, save() {}, restore() {}, translate() {},
        scale() {}, fillRect() {}, createRadialGradient: () => ({ addColorStop() {} }),
        getImageData: () => ({ data: new Uint8ClampedArray(4) }),
        createImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData() {},
      });
    }
    return node;
  };
  const ids = ["stage", "sculpt-dialog", "sculpt-view", "forge-loading", "edit-mode", "outfit",
    "save-face", "compare-face", "bases", "undo-face", "reset-face", "random-face",
    "choose-sculpt", "sculpt-close", "look-status"];
  const elements = Object.fromEntries(ids.map((id) => [id, makeElement(["sculpt-view", "stage"].includes(id) ? "canvas" : "div")]));
  elements["sculpt-dialog"].querySelectorAll = (selector) => (selector.includes("save-face")
    ? [elements["save-face"], elements["undo-face"]]
    : [elements["save-face"], elements["undo-face"], elements["sculpt-close"], elements["reset-face"]]);
  elements["sculpt-dialog"].showModal = function () { this.open = true; };
  elements["sculpt-dialog"].close = function () { this.open = false; };
  elements["bases"].querySelectorAll = () => {
    const female = makeElement("button"); female.dataset.base = "female";
    const male = makeElement("button"); male.dataset.base = "male";
    return [female, male];
  };
  const storage = new Map();
  globalThis.document = { getElementById: (id) => elements[id], createElement: (tag) => makeElement(tag) };
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.location = { hash: "", pathname: "/avatar-preview/", search: "" };
  globalThis.history = { replaceState() {} };
  console.warn = () => {};
  t.after(() => {
    for (const key of ["document", "localStorage", "ResizeObserver", "location", "history"]) {
      if (previous[key] === undefined) delete globalThis[key];
      else globalThis[key] = previous[key];
    }
    console.warn = previous.warn;
  });

  const control = bindSculpt({ apply() {} });
  assert.equal(typeof control.reset, "function");
  assert.equal(typeof control.refresh, "function");

  elements["choose-sculpt"].dispatch("click");
  assert.equal(elements["sculpt-dialog"].open, true);
  assert.equal(elements["forge-loading"].hidden, false);
  await new Promise((resolve) => setTimeout(resolve, 250));

  // 本机测试环境没有可用同源 3D 资源：必须明确回退到可重试状态，不能启用保存。
  assert.match(elements["forge-loading"].textContent, /3D 加载失败/);
  assert.equal(elements["save-face"].disabled, true);

  // 关闭立即清理并禁止旧请求回写；重复 reset/refresh 安全。
  elements["sculpt-close"].dispatch("click");
  assert.equal(elements["sculpt-dialog"].open, false);
  assert.equal(elements["forge-loading"].textContent, "");
  assert.equal(elements["save-face"].disabled, true);
  control.reset();
  control.refresh();
});

// ---------------------------------------------------------------- A044
test("A044 model asset transfer: 10s limit, single transient retry, 404 no retry, explicit fallback", async () => {
  assert.equal(MODEL_TRANSFER_TIMEOUT_MS, 10000, "default transfer bound is 10 seconds");
  // 用假定时器确认默认调用确实按 10 秒上限计时（不真的等待 10 秒），且每次重试各自计时。
  {
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const delays = [];
    globalThis.setTimeout = (fn, ms, ...rest) => {
      delays.push(ms);
      return realSet(fn, ms === 10000 ? 0 : ms, ...rest);
    };
    globalThis.clearTimeout = (id) => realClear(id);
    try {
      await assert.rejects(
        loadResource("/local/default-limit", () => new Promise(() => {})),
        (error) => error.code === "MODEL_FETCH_TIMEOUT",
      );
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
    assert.deepEqual(delays, [10000, 10000], "default bound is 10s per transfer, retried once");
  }
  const seenOptions = [];
  const request = (handler) => async (url, options) => {
    seenOptions.push({ url, mode: options.mode, redirect: options.redirect, hasSignal: options.signal instanceof AbortSignal });
    return handler(url, options);
  };

  // 404：不重试。
  let calls = 0;
  await assert.rejects(
    loadResource("/local/404", request(() => { calls += 1; return new Response(null, { status: 404 }); })),
    (error) => error.code === "MODEL_FETCH_NOT_FOUND" && /模型素材加载失败/.test(error.message),
  );
  assert.equal(calls, 1, "404 is deterministic and never retried");

  // 503 连续两次：最多重试一次，随后明确失败。
  calls = 0;
  await assert.rejects(
    loadResource("/local/503", request(() => { calls += 1; return new Response(null, { status: 503 }); })),
    (error) => error.code === "MODEL_FETCH_SERVER" && /模型素材加载失败/.test(error.message),
  );
  assert.equal(calls, 2, "503 retried exactly once");

  // 503 后恢复：第二次成功。
  calls = 0;
  const recovered = await loadResource("/local/recover", request(() => {
    calls += 1;
    return calls === 2 ? new Response("ok-503") : new Response(null, { status: 503 });
  }));
  assert.equal(await recovered.text(), "ok-503");
  assert.equal(calls, 2);

  // 断连两次：重试一次后失败，不产生重试风暴。
  calls = 0;
  await assert.rejects(
    loadResource("/local/drop", request(() => { calls += 1; throw new TypeError("network down"); })),
    (error) => error.code === "MODEL_FETCH_FAILED" && /模型素材加载失败/.test(error.message),
  );
  assert.equal(calls, 2, "disconnect retried exactly once");

  // 断连一次后恢复。
  calls = 0;
  const recoveredDrop = await loadResource("/local/drop-recover", request(() => {
    calls += 1;
    if (calls === 1) throw new TypeError("network down");
    return new Response("ok-drop");
  }));
  assert.equal(await recoveredDrop.text(), "ok-drop");
  assert.equal(calls, 2);

  assert.ok(seenOptions.length > 0);
  for (const options of seenOptions) {
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.hasSignal, true);
  }
});

test("A044 response-body and header timeouts are bounded, retried once and recover", async () => {
  // 响应体超时（首个 blob 永不返回且不理会 abort）：仍须在 10 秒上限内退出并重试一次。
  let calls = 0;
  let aborted = 0;
  const started = Date.now();
  const blob = await loadResource("/local/body-timeout", async (url, options) => {
    calls += 1;
    options.signal.addEventListener("abort", () => { aborted += 1; });
    if (calls === 1) return { ok: true, blob: () => new Promise(() => {}) };
    return new Response("after-timeout");
  }, { timeoutMs: 30 });
  assert.equal(await blob.text(), "after-timeout");
  assert.equal(calls, 2, "body timeout retried once");
  assert.equal(aborted, 1, "first attempt aborted at the transfer limit");
  assert.ok(Date.now() - started < 1000, "body timeout does not wait forever");

  // 连续响应体超时：明确失败而非永久等待。
  calls = 0;
  const startedTwice = Date.now();
  await assert.rejects(
    loadResource("/local/body-timeout-twice", async () => {
      calls += 1;
      return { ok: true, blob: () => new Promise(() => {}) };
    }, { timeoutMs: 25 }),
    (error) => error.code === "MODEL_FETCH_TIMEOUT" && /超时/.test(error.message),
  );
  assert.equal(calls, 2);
  assert.ok(Date.now() - startedTwice < 1000, "two transfers stay bounded");

  // 请求头阶段永不返回：必须由上限中止并重试一次。
  calls = 0;
  await assert.rejects(
    loadResource("/local/header-hang", () => { calls += 1; return new Promise(() => {}); }, { timeoutMs: 25 }),
    (error) => error.code === "MODEL_FETCH_TIMEOUT",
  );
  assert.equal(calls, 2);

  // 首个 503 后第二个响应体超时：不再额外重试，明确失败。
  calls = 0;
  await assert.rejects(
    loadResource("/local/mixed", async () => {
      calls += 1;
      if (calls === 1) return new Response(null, { status: 503 });
      return { ok: true, blob: () => new Promise(() => {}) };
    }, { timeoutMs: 25 }),
    (error) => error.code === "MODEL_FETCH_TIMEOUT",
  );
  assert.equal(calls, 2);
});

test("A044 external URLs are rejected before fetch; same-origin absolute URLs stay allowed; failed cache entries are dropped", async () => {
  const previousLocation = globalThis.location;
  globalThis.location = { href: "https://psyche.local/app/" };
  try {
    let called = 0;
    const request = async () => { called += 1; return new Response("ok"); };
    await assert.rejects(loadResource("https://cdn.example.com/model.bin", request),
      (error) => error.code === "MODEL_FETCH_EXTERNAL" && /模型素材加载失败/.test(error.message));
    await assert.rejects(loadResource("//cdn.example.com/model.bin", request),
      (error) => error.code === "MODEL_FETCH_EXTERNAL");
    await assert.rejects(loadResource("http://psyche.local/other-origin", request),
      (error) => error.code === "MODEL_FETCH_EXTERNAL");
    assert.equal(called, 0, "external URL never reaches fetch");
    const sameOrigin = await loadResource("https://psyche.local/forge/human/manifest.json", request);
    assert.equal(await sameOrigin.text(), "ok");
    assert.equal(called, 1);
  } finally {
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }

  // 失败的缓存任务被移除，后续选择可以重新发起请求。
  const failed = Promise.reject(new Error("503"));
  failed.catch(() => {});
  const good = Promise.resolve("good");
  const pkg = {
    proxyCache: new Map([["hair", failed], ["eyes", good]]),
    textureCache: new Map([["skin", failed]]),
  };
  dropRejectedCaches(pkg);
  await flushMicrotasks();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pkg.proxyCache.has("hair"), false, "rejected proxy task removed");
  assert.equal(pkg.textureCache.has("skin"), false, "rejected texture task removed");
  assert.equal(pkg.proxyCache.get("eyes"), good, "resolved cache entry kept");
});

// ---------------------------------------------------------------- A053
test("A053 timeline parser: adjacent syllables are left-closed right-open and bounds are exact", () => {
  const two = [
    { start: 0, end: 1600, viseme: "A" },
    { start: 1600, end: 3200, viseme: "O" },
  ];
  const parsed = parseVisemeTimeline(two);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.valid, 2);
  assert.deepEqual(parsed.intervals.map((item) => [item.start, item.end, item.viseme]),
    [[0, 1600, "A"], [1600, 3200, "O"]]);
  // 左闭右开：起点命中，终点属于下一段；末尾与越界均不命中。
  assert.equal(visemeSampleAt(parsed.intervals, 0).viseme, "A");
  assert.equal(visemeSampleAt(parsed.intervals, 1).viseme, "A");
  assert.equal(visemeSampleAt(parsed.intervals, 1599).viseme, "A");
  assert.equal(visemeSampleAt(parsed.intervals, 1600).viseme, "O");
  assert.equal(visemeSampleAt(parsed.intervals, 3199).viseme, "O");
  assert.equal(visemeSampleAt(parsed.intervals, 3200), null);
  assert.equal(visemeSampleAt(parsed.intervals, -1), null);
  assert.equal(visemeSampleAt(parsed.intervals, 999999), null);
  assert.equal(visemeSampleAt(parsed.intervals, NaN), null);
  assert.equal(visemeSampleAt(null, 0), null);

  // 相邻 gap 存在时，间隙不属于任何区间。
  const withGap = parseVisemeTimeline([
    { start: 0, end: 100, viseme: "A" },
    { start: 150, end: 250, viseme: "I" },
  ]);
  assert.equal(withGap.ok, true);
  assert.equal(visemeSampleAt(withGap.intervals, 100), null);
  assert.equal(visemeSampleAt(withGap.intervals, 149), null);
  assert.equal(visemeSampleAt(withGap.intervals, 150).viseme, "I");

  // 非数组与空序列。
  assert.equal(parseVisemeTimeline(null).ok, false);
  assert.equal(parseVisemeTimeline(null).reason, "not_array");
  const empty = parseVisemeTimeline([]);
  assert.deepEqual([empty.ok, empty.valid, empty.reason], [true, 0, "empty"]);
});

test("A053 timeline parser: ms conversion rounds once at the final source sample rate", () => {
  for (const rate of [16000, 22050, 24000]) {
    const segments = [
      { startMs: 10.5, endMs: 33.33, viseme: "A" },
      { startMs: 33.33, endMs: 61.7, viseme: "O" },
    ];
    const expected = segments.map((item) => [
      Math.round(item.startMs * rate / 1000),
      Math.round(item.endMs * rate / 1000),
    ]);
    const parsed = parseVisemeTimeline(segments, { sampleRate: rate });
    assert.equal(parsed.ok, true, `rate ${rate}`);
    assert.deepEqual(parsed.intervals.map((item) => [item.start, item.end]), expected, `rate ${rate} rounding`);
    assert.equal(visemeSampleAt(parsed.intervals, expected[1][0]).viseme, "O");
    assert.equal(visemeSampleAt(parsed.intervals, expected[1][0] - 1).viseme, "A");

    // 统一 unit=ms 的 start/end 字段也走同一换算。
    const unitMs = parseVisemeTimeline([
      { start: 0, end: 100, viseme: "A" },
      { start: 100, end: 200, viseme: "U" },
    ], { unit: "ms", sampleRate: rate });
    assert.equal(unitMs.ok, true);
    assert.equal(unitMs.intervals[1].start, Math.round(100 * rate / 1000));

    // 未知重采样映射：来源速率与最终下发不同则整批拒绝并回退音量。
    const unmapped = parseVisemeTimeline(
      [{ startMs: 0, endMs: 100, viseme: "A" }],
      { sampleRate: rate, sourceSampleRate: rate === 16000 ? 24000 : 16000 },
    );
    assert.equal(unmapped.ok, false);
    assert.equal(unmapped.reason, "resample_unmapped");
  }
  assert.equal(parseVisemeTimeline([{ startMs: 0, endMs: 10, viseme: "A" }], { sampleRate: 0 }).reason, "bad_sample_rate");
});

test("A053 timeline parser: every bad segment or overlong batch rejects the whole batch", () => {
  const good = { start: 0, end: 100, viseme: "A" };
  const cases = [
    ["negative", [{ start: -1, end: 10, viseme: "A" }], {}],
    ["negative end", [{ start: 0, end: -10, viseme: "A" }], {}],
    ["NaN", [{ start: NaN, end: 10, viseme: "A" }], {}],
    ["Infinity", [{ start: 0, end: Infinity, viseme: "A" }], {}],
    ["-Infinity", [{ start: -Infinity, end: 10, viseme: "A" }], {}],
    ["empty segment", [{ start: 5, end: 5, viseme: "A" }], {}],
    ["end before start", [{ start: 10, end: 5, viseme: "A" }], {}],
    ["out of order", [{ start: 100, end: 200, viseme: "A" }, { start: 50, end: 300, viseme: "A" }], {}],
    ["overlap", [{ start: 0, end: 100, viseme: "A" }, { start: 99, end: 150, viseme: "A" }], {}],
    ["overlap at same start", [{ start: 0, end: 100, viseme: "A" }, { start: 0, end: 100, viseme: "O" }], {}],
    ["unknown viseme", [{ start: 0, end: 100, viseme: "X" }], {}],
    ["missing field", [{ start: 0, viseme: "A" }], {}],
    ["non-integer", [{ start: 0.5, end: 10, viseme: "A" }], {}],
    ["out of bounds", [{ start: 0, end: 101, viseme: "A" }], { totalSamples: 100 }],
    ["bad segment object", [good, null], {}],
    ["mixed good+bad rejected", [good, { start: 50, end: 150, viseme: "O" }], {}],
    ["ms negative", [{ startMs: -5, endMs: 10, viseme: "A" }], { sampleRate: 16000 }],
    ["ms non-finite", [{ startMs: 0, endMs: NaN, viseme: "A" }], { sampleRate: 16000 }],
  ];
  for (const [name, input, options] of cases) {
    const result = parseVisemeTimeline(input, options);
    assert.equal(result.ok, false, name);
    assert.equal(result.valid, 0, `${name}: whole batch rejected`);
    assert.equal(result.intervals.length, 0, `${name}: no partial interval kept`);
    assert.ok(result.reason, `${name}: rejection reason`);
  }
  // 已知句长上界检查；未知长度时不拒绝尚未排期的部分。
  assert.equal(parseVisemeTimeline([{ start: 0, end: 100, viseme: "A" }], { totalSamples: 100 }).ok, true);
  assert.equal(parseVisemeTimeline([{ start: 0, end: 5000, viseme: "A" }]).ok, true);

  // 512 段边界：恰好 512 通过，513 整批拒绝且不构建部分缓存。
  const exact = Array.from({ length: TIMELINE_MAX_INTERVALS }, (_, i) => ({
    start: i * 10, end: i * 10 + 10, viseme: "A",
  }));
  assert.equal(parseVisemeTimeline(exact).valid, 512);
  const over = [...exact, { start: 5120, end: 5130, viseme: "A" }];
  const overResult = parseVisemeTimeline(over);
  assert.equal(overResult.ok, false);
  assert.equal(overResult.reason, "too_many");
  assert.equal(overResult.valid, 0);
  assert.equal(overResult.rejected, 513);
});

test("A053 receiver binding/expiry/fallback/memory bounds; bad batch keeps volume driving available", async (t) => {
  const binding = { connectionEpoch: 2, sessionId: "S", turnId: "T", sentenceId: "s1", mediaGeneration: 4 };
  const receiver = createVisemeTimelineReceiver();
  receiver.setScope({ connectionEpoch: 2, sessionId: "S" });
  const two = { sample_rate: 16000, segments: [
    { start_sample: 1600, end_sample: 3200, viseme: "A" }, // 故意从非 0 起始，验证不越界读
    { start_sample: 3200, end_sample: 4800, viseme: "O" },
  ] };
  const accepted = receiver.receive(binding, two);
  assert.deepEqual([accepted.accepted, accepted.valid, accepted.stored], [true, 2, true]);
  assert.equal(receiver.query(binding, 1599).mode, "volume", "before first interval falls back");
  assert.equal(receiver.query(binding, 1600).viseme, "A");
  assert.equal(receiver.query(binding, 3200).viseme, "O");
  assert.equal(receiver.query(binding, 4800).mode, "volume", "end is exclusive");

  // 能力绑定：旧连接/旧会话/旧媒体代次被拒绝并回退。
  assert.equal(receiver.query({ ...binding, connectionEpoch: 1 }, 1600).mode, "volume");
  assert.equal(receiver.query({ ...binding, mediaGeneration: 3 }, 1600).mode, "volume");
  assert.equal(receiver.receive({ ...binding, connectionEpoch: 1 }, two).reason, "stale_connection");
  assert.equal(receiver.receive({ ...binding, sessionId: "other" }, two).reason, "stale_session");

  // 坏批次：移除该句已有时间轴并回退音量，不抛出。
  const bad = receiver.receive(binding, { sample_rate: 16000, segments: [
    { start_sample: 0, end_sample: 100, viseme: "A" },
    { start_sample: 50, end_sample: 150, viseme: "O" },
  ] });
  assert.equal(bad.accepted, false);
  assert.equal(bad.reason, "overlap");
  assert.equal(receiver.query(binding, 1600).mode, "volume");
  assert.equal(receiver.intervalsOf({ turnId: "T", sentenceId: "s1" }), null);

  // 已知句长越界整批拒绝。
  const outOfBounds = receiver.receive(binding, { sample_rate: 16000, total_samples: 2000, segments: [
    { start_sample: 0, end_sample: 2500, viseme: "A" },
  ] }, { totalSamples: 2000 });
  assert.equal(outOfBounds.accepted, false);
  assert.equal(outOfBounds.reason, "out_of_bounds");

  // 迟到：过滤已过期区间，只保留尚未播放部分；全部过期则不存储。
  receiver.receive(binding, { sample_rate: 16000, segments: [
    { start_sample: 0, end_sample: 1000, viseme: "M" },
    { start_sample: 1000, end_sample: 2000, viseme: "O" },
  ] }, { currentSample: 1500 });
  assert.equal(receiver.query(binding, 1200).viseme, "O");
  assert.equal(receiver.query(binding, 500).mode, "volume", "expired interval is not replayed");
  assert.ok(receiver.stats().expired >= 1);
  const allExpired = receiver.receive(binding, { sample_rate: 16000, segments: [
    { start_sample: 0, end_sample: 100, viseme: "M" },
  ] }, { currentSample: 500 });
  assert.equal(allExpired.accepted, true);
  assert.equal(allExpired.stored, false);
  assert.equal(allExpired.valid, 0);

  // 内存上界：每句最多 512 段，只保留 2 句；逐句注入后无界增长。
  const many = Array.from({ length: 512 }, (_, i) => ({ start_sample: i * 2, end_sample: i * 2 + 2, viseme: "A" }));
  for (let index = 0; index < 8; index += 1) {
    const result = receiver.receive({ ...binding, sentenceId: "bounded-" + index, mediaGeneration: 10 + index },
      { sample_rate: 16000, segments: many });
    assert.equal(result.accepted, true);
    assert.ok(receiver.entryCount() <= 2, "at most current and next sentence retained");
    assert.ok(receiver.intervalCount() <= TIMELINE_MAX_INTERVALS * 2, "interval cache bounded");
    assert.ok(receiver.stats().evicted > 0 || index < 2);
  }
  const tooMany = receiver.receive(binding, { sample_rate: 16000, segments: [
    ...many, { start_sample: 1024, end_sample: 1026, viseme: "A" },
  ] });
  assert.equal(tooMany.accepted, false);
  assert.equal(tooMany.reason, "too_many");

  // 坏批/超限整批拒绝后，真实会话仍按音量驱动张嘴。
  let callbacks;
  let view;
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true } },
    () => true,
    {
      createPlayer(options) { callbacks = options; return { queueAudio() {}, stopTurn() {}, dispose() {} }; },
      onView(next) { view = next; },
    },
  );
  t.after(() => session.dispose());
  session.ready();
  await session.setVoice(true);
  const emit = (type, fields) => session.applyEvent({ v: 1, session_id: "S", turn_id: "T", type, ...fields });
  emit("turn.state", { state: "preparing", reason: "input" });
  emit("reply.text", { sentence_id: "s1", text: "测试。", voice_style: "neutral" });
  emit("reply.audio", { sentence_id: "s1", seq: 0, is_last: true, sample_rate: 16000, codec: "pcm_s16le", data: Buffer.alloc(8192).toString("base64") });
  callbacks.onPlayback("T", "s1", "started", 1000);
  const rejected = session.receiveTimeline({ turn_id: "T", sentence_id: "s1", sample_rate: 16000, segments: [
    { start_sample: 0, end_sample: 100, viseme: "A" }, { start_sample: 50, end_sample: 150, viseme: "O" },
  ] });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "overlap");
  const valid512 = session.receiveTimeline({ turn_id: "T", sentence_id: "s1", sample_rate: 16000, segments: many });
  assert.equal(valid512.accepted, true);
  assert.equal(valid512.valid, 512);
  const over = session.receiveTimeline({ turn_id: "T", sentence_id: "s1", sample_rate: 16000,
    segments: [...many, { start_sample: 1024, end_sample: 1026, viseme: "A" }] });
  // 512 段有效；513 段必须整批拒绝并回退音量（随后音量驱动仍能张嘴）。
  assert.equal(over.accepted, false);
  assert.equal(over.reason, "too_many");
  let time = 1016;
  for (const level of [0.65, 0.65, 0.65]) {
    callbacks.onLevel("T", "s1", level, time);
    time += 16;
  }
  assert.notEqual(view.mouth, "closed", "volume path opens mouth after rejected timelines");
  assert.ok(view.mouthLevel > 0);
  assert.equal(session.timelineStats().rejected >= 2, true);
});

// ---------------------------------------------------------------- A054
function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

async function createFakeSession(t, extra = {}) {
  const sent = [];
  let callbacks;
  let view;
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true }, voice: "B" },
    (message) => { sent.push(message); return true; },
    {
      streaming: true,
      createPlayer(options) {
        callbacks = options;
        return { queueAudio() {}, stopTurn() {}, dispose() {}, ...extra.player };
      },
      onView(next) { view = next; },
    },
  );
  t.after(() => session.dispose());
  session.ready();
  await session.setVoice(true);
  const emit = (turn, type, fields = {}) => session.applyEvent({
    v: 1, session_id: "S", turn_id: turn, type, ...fields,
  });
  return { session, sent, callbacks, view: () => view, emit };
}

async function playTwoSentencesFlow(t, { clientNew, serverNew, autoAccept }) {
  const h = await createFakeSession(t);
  const extensionSent = [];
  const serverDouble = {
    newVersion: serverNew, confirmed: false, timingFramesSent: 0, extensionAccepted: 0,
    receive(message) {
      if (message.ext !== TIMING_EXTENSION) return;
      if (message.type === "timing.accept" && this.newVersion) { this.extensionAccepted += 1; }
    },
    sendTiming() {
      // 未确认/未绑定连接前服务端不得发送扩展帧。
      if (!this.confirmed) return false;
      this.timingFramesSent += 1;
      return true;
    },
  };
  let negotiator = null;
  if (clientNew) {
    negotiator = createTimingNegotiator({
      contract: TIMING_CONTRACT, sessionId: "S", connectionEpoch: 1, autoAccept,
      send: (message) => { extensionSent.push(message); serverDouble.receive(message); return true; },
    });
  }
  if (serverNew) {
    const offer = {
      ext: TIMING_EXTENSION, v: 1, type: "timing.offer",
      session_id: "S", connection_epoch: 1,
      capabilities: ["syllable-timing.v1"], max_intervals: 512,
    };
    assert.equal(validateTimingMessage(offer, TIMING_CONTRACT, "server").ok, true);
    if (negotiator) negotiator.handleServerMessage(offer);
    // 旧客户端（无协商器）直接忽略 offer；服务端未收到 accept 前不会确认或发送时间轴。
  }
  const played = [];
  const audioFrames = [];
  h.emit("T", "turn.state", { state: "preparing", reason: "input" });
  for (const [sentence, text] of [["s1", "第一句。"], ["s2", "第二句。"]]) {
    h.emit("T", "reply.text", { sentence_id: sentence, text, voice_style: "neutral" });
  }
  for (const [index, sentence] of [["0", "s1"], ["1", "s2"]].map(([i, s]) => [Number(i), s])) {
    const frame = deepFreeze({
      sentence_id: sentence, seq: 0, is_last: true, sample_rate: 16000,
      codec: "pcm_s16le", data: "AAA=",
    });
    const snapshot = JSON.stringify(frame);
    const envelope = { v: 1, session_id: "S", turn_id: "T", type: "reply.audio", ...frame };
    assert.equal(validateEventMessage(envelope, EVENT_CONTRACT, "server").ok, true,
      "mock server sends only declared v1 reply.audio fields");
    h.emit("T", "reply.audio", frame);
    audioFrames.push(frame);
    assert.equal(JSON.stringify(frame), snapshot, "product must not add fields into reply.audio");
    const started = 1000 + index * 500;
    h.callbacks.onPlayback("T", sentence, "started", started);
    h.callbacks.onLevel("T", sentence, 0.8, started + 16, 0.5);
    h.callbacks.onLevel("T", sentence, 0.8, started + 32, 0.5);
    played.push({ sentence, mouth: h.view().mouth, mouthLevel: h.view().mouthLevel });
    h.callbacks.onPlayback("T", sentence, "ended", started + 100);
    assert.equal(h.view().mouth, "closed");
  }

  // 每个客户端发送的帧都必须符合 v1 契约，且不得夹带扩展字段/新事件。
  for (const message of h.sent) {
    const checked = validateEventMessage(message, EVENT_CONTRACT, "client");
    assert.equal(checked.ok, true, `v1 contract violation: ${checked.error} ${JSON.stringify(message)}`);
    assert.equal("ext" in message, false);
    assert.equal("timeline" in message, false);
    assert.equal("viseme" in message, false);
    assert.equal("segments" in message, false);
  }
  const clientExtensionFrames = h.sent.filter((message) => message.ext === TIMING_EXTENSION
    || message.type.startsWith("timing.") || message.type === "reply.timing");
  assert.equal(clientExtensionFrames.length, 0, "session sends zero extension frames");
  assert.equal(extensionSent.length, 0, "client negotiator sends zero extension frames in this combo");
  assert.equal(serverDouble.extensionAccepted, 0, "server double accepts zero extension frames");
  assert.equal(serverDouble.sendTiming(), false, "unconfirmed server refuses to emit extension frames");
  assert.equal(serverDouble.timingFramesSent, 0, "server extension frame count is zero");
  if (negotiator) {
    const stats = negotiator.stats();
    assert.equal(stats.extensionSends, 0);
    assert.equal(stats.confirmed, 0);
    if (clientNew && serverNew && !autoAccept) {
      assert.equal(stats.state, "offered", "new/new unnegotiated: offer seen but no opt-in");
      assert.equal(stats.offersSeen, 1);
    } else if (clientNew) {
      assert.equal(stats.state, "idle", "new client with old server never sees an offer");
      assert.equal(stats.offersSeen, 0);
    }
  }
  const receipts = h.sent.filter((message) => message.type === "reply.playback");
  assert.deepEqual(receipts.map((item) => [item.sentence_id, item.state]),
    [["s1", "started"], ["s1", "ended"], ["s2", "started"], ["s2", "ended"]]);
  for (const item of played) {
    assert.equal(item.mouth, "wide", "volume driving stays available for both sentences");
    assert.ok(item.mouthLevel > 0);
  }
  return { sent: h.sent, receipts, negotiator: negotiator?.stats() ?? null };
}

test("A054 old/new protocol combinations: v1 events and fields unchanged, volume driving works, extension send count is zero", async (t) => {
  const combos = [
    ["both-old", { clientNew: false, serverNew: false, autoAccept: false }],
    ["only-client-new", { clientNew: true, serverNew: false, autoAccept: true }],
    ["only-server-new", { clientNew: false, serverNew: true, autoAccept: false }],
    ["both-new-unnegotiated", { clientNew: true, serverNew: true, autoAccept: false }],
  ];
  const results = [];
  for (const [name, combo] of combos) {
    const result = await playTwoSentencesFlow(t, combo);
    results.push(name);
    assert.equal(result.receipts.length, 4, name);
  }
  assert.deepEqual(results, ["both-old", "only-client-new", "only-server-new", "both-new-unnegotiated"]);
});

test("A054 extension contract rejects undeclared fields, bad viseme, oversized batches and pre-confirm delivery", () => {
  const base = {
    ext: TIMING_EXTENSION, v: 1, session_id: "S", connection_epoch: 1,
    turn_id: "T", sentence_id: "s1", media_generation: 1, sample_rate: 16000,
    segments: [{ start_sample: 0, end_sample: 1600, viseme: "A" }],
  };
  const okFrame = { ...base, type: "reply.timing" };
  assert.deepEqual(validateTimingMessage(okFrame, TIMING_CONTRACT, "server"), { ok: true, error: "" });
  assert.equal(validateTimingMessage({ ...okFrame, text: "原文" }, TIMING_CONTRACT, "server").ok, false);
  assert.equal(validateTimingMessage({ ...okFrame, photo: "data:image/png;base64,AAAA" }, TIMING_CONTRACT, "server").ok, false);
  assert.equal(validateTimingMessage({ ...okFrame, segments: [{ start_sample: 0, end_sample: 10, viseme: "ZZ" }] },
    TIMING_CONTRACT, "server").ok, false);
  assert.equal(validateTimingMessage({ ...okFrame, segments: Array.from({ length: 513 }, (_, i) => ({
    start_sample: i * 2, end_sample: i * 2 + 2, viseme: "A",
  })) }, TIMING_CONTRACT, "server").ok, false);
  assert.equal(validateTimingMessage(okFrame, TIMING_CONTRACT, "client").ok, false, "direction enforced");
  assert.equal(validateTimingMessage({ ...okFrame, sample_rate: 44100 }, TIMING_CONTRACT, "server").ok, false);

  // 未确认前到达的 reply.timing 不得交付。
  const sent = [];
  const negotiator = createTimingNegotiator({
    contract: TIMING_CONTRACT, sessionId: "S", connectionEpoch: 1, autoAccept: false,
    send: (message) => { sent.push(message); return true; },
  });
  negotiator.handleServerMessage({
    ext: TIMING_EXTENSION, v: 1, type: "timing.offer", session_id: "S", connection_epoch: 1,
    capabilities: ["syllable-timing.v1"], max_intervals: 512,
  });
  const early = negotiator.handleServerMessage(okFrame);
  assert.equal(early.ok, false);
  assert.equal(early.deliver, false);
  assert.equal(early.reason, "unconfirmed");
  assert.equal(sent.length, 0, "no explicit opt-in means zero extension sends");
  assert.equal(negotiator.stats().unconfirmedTiming, 1);
});

// ---------------------------------------------------------------- A056
async function timelineScenario(variant) {
  const h = createTimelineSession({ outputRate: 48000 });
  h.session.ready();
  await h.session.setVoice(true);
  h.emit("T", "turn.state", { state: "preparing", reason: "input" });
  h.emit("T", "reply.text", { sentence_id: "s1", text: "样例句子。", voice_style: "neutral" });
  const speech = makeSpeech({ rate: 16000, segments: [{ samples: 12800, amplitude: 6000 }] });
  const chunks = chunkSpeech(speech, 6400, "s1", 16000);
  // 音频先到：两块连续排期，起点 35ms，总长 0.8s。
  for (const chunk of chunks) h.emitAudio("T", "s1", chunk);

  const goodTimeline = {
    turn_id: "T", sentence_id: "s1", sample_rate: 16000,
    segments: [
      { start_sample: 0, end_sample: 3840, viseme: "M" },
      { start_sample: 3840, end_sample: 7680, viseme: "O" },
      { start_sample: 7680, end_sample: 12800, viseme: "I" },
    ],
  };
  const corruptTimeline = {
    turn_id: "T", sentence_id: "s1", sample_rate: 16000,
    segments: [
      { start_sample: 0, end_sample: 4000, viseme: "M" },
      { start_sample: 3000, end_sample: 8000, viseme: "A" },
    ],
  };
  let receiveResult = null;
  if (variant === "early") receiveResult = h.session.receiveTimeline(goodTimeline);
  if (variant === "corrupt") receiveResult = h.session.receiveTimeline(corruptTimeline);
  const history = [];
  let lateResult = null;
  for (let step = 1; step <= 120; step += 1) {
    const beforeCalls = h.levelCalls.length;
    stepTick(h.env, 16);
    if (variant === "delayed" && step === 19 && receiveResult === null) {
      // t=304ms，当前播放头样本约 4300：第一段 [0,3840) 已经过期。
      receiveResult = h.session.receiveTimeline(goodTimeline);
    }
    const snap = h.snap();
    const position = h.levelCalls.slice(beforeCalls).at(-1)?.position ?? null;
    history.push({ step, ms: h.env.now, ...snap, position });
    if (snap.playback === null && h.receipts().some((item) => item.state === "ended")) break;
  }
  // 句子结束后迟到的另一条时间轴：只记迟到丢弃，不重启嘴部、不新增回执。
  lateResult = h.session.receiveTimeline(goodTimeline);
  const receiptsBefore = h.receipts().length;
  const sourcesBefore = h.env.sources.length;
  stepTick(h.env, 16);
  return {
    variant, receiveResult, lateResult,
    sourceCount: h.env.sources.length, sourcesBefore,
    sourceStarts: h.env.sources.map((source) => Math.round(source.startAt * 1e6) / 1e6),
    receipts: h.receipts().map((item) => [item.sentence_id, item.state]),
    receiptsAfterLate: h.receipts().length, receiptsBefore,
    history,
    stats: h.session.timelineStats(),
    finalMouth: h.snap().mouth,
    finalState: h.snap().state,
  };
}

test("A056 missing/delayed/early/corrupt timeline never changes audio scheduling or playback receipts", async () => {
  // 音频/时序类：4 个变体 × 2 次代表执行（原 runs=20，开发验证降轮次）。
  const evidence = [];
  for (let run = 0; run < 2; run += 1) {
    const baseline = await timelineScenario("missing");
    const early = await timelineScenario("early");
    const delayed = await timelineScenario("delayed");
    const corrupt = await timelineScenario("corrupt");

    assert.equal(baseline.sourceCount, 2, `run ${run}: baseline schedules exactly two chunks`);
    assert.deepEqual(baseline.receipts, [["s1", "started"], ["s1", "ended"]], `run ${run}: baseline receipts`);
    assert.equal(baseline.receiveResult, null);
    assert.equal(baseline.stats.accepted, 0, "missing timeline stays volume-driven");

    for (const item of [early, delayed, corrupt]) {
      assert.deepEqual(item.sourceStarts, baseline.sourceStarts,
        `run ${run} ${item.variant}: audio schedule identical to no-timeline control`);
      assert.equal(item.sourceCount, baseline.sourceCount, `run ${run} ${item.variant}: no duplicate scheduling`);
      assert.deepEqual(item.receipts, baseline.receipts, `run ${run} ${item.variant}: no extra/missing receipts`);
      assert.equal(item.receiptsAfterLate, item.receiptsBefore, `run ${run} ${item.variant}: late timeline adds no receipt`);
      assert.equal(item.sourceCount, item.sourcesBefore, `run ${run} ${item.variant}: late timeline adds no audio`);
    }
    assert.equal(Math.abs(early.sourceStarts[0] - baseline.sourceStarts[0]), 0, "first chunk schedule diff 0");
    assert.equal(Math.abs(delayed.sourceStarts[0] - baseline.sourceStarts[0]), 0, "delayed first chunk diff 0");
    assert.equal(Math.abs(corrupt.sourceStarts[0] - baseline.sourceStarts[0]), 0, "corrupt first chunk diff 0");

    // 提前到达：播放开始前不张嘴；有效区间 M/O/I 驱动 pressed/round/slightly_open。
    assert.equal(early.receiveResult.accepted, true);
    assert.equal(early.receiveResult.valid, 3);
    assert.equal(early.receiveResult.expired, 0);
    const beforeStart = early.history.filter((item) => item.state !== "speaking");
    assert.ok(beforeStart.length >= 2);
    assert.ok(beforeStart.every((item) => item.mouth === "closed"), "no mouth motion before audible playback");
    const earlySpeaking = early.history.filter((item) => item.state === "speaking" && item.position && !item.position.underrun);
    assert.ok(earlySpeaking.some((item) => item.position.sample < 3840 && item.mouth === "pressed"), "M interval pressed");
    assert.ok(earlySpeaking.some((item) => item.position.sample >= 3840 && item.position.sample < 7680 && item.mouth === "round"), "O interval round");
    assert.ok(earlySpeaking.some((item) => item.position.sample >= 7680 && item.mouth === "slightly_open"), "I interval slightly_open");
    assert.equal(early.stats.reliableHits > 0, true);
    assert.equal(early.lateResult.accepted, false);
    assert.equal(early.finalMouth, "closed", "late timeline after completion cannot reopen mouth");

    // 迟到：到期区间被丢弃，只影响尚未播放的区间；样本前进单调、不倒带；不出现已过期的 pressed。
    assert.equal(delayed.receiveResult.accepted, true);
    assert.equal(delayed.receiveResult.expired >= 1, true, "expired interval discarded on late arrival");
    assert.equal(delayed.receiveResult.valid <= 2, true, "only unplayed intervals retained");
    assert.equal(delayed.stats.expired, delayed.receiveResult.expired);
    const delayedSpeaking = delayed.history.filter((item) => item.state === "speaking" && item.position && !item.position.underrun);
    const firstAfterArrival = delayedSpeaking.find((item) => item.ms > 304);
    assert.ok(firstAfterArrival, "speaking continues after delayed timeline arrives");
    assert.equal(firstAfterArrival.mouth, "round", "arrival affects only the unplayed O interval");
    assert.equal(delayedSpeaking.some((item) => item.ms > 304 && item.mouth === "pressed"), false,
      "expired M interval is never applied");
    const samples = delayedSpeaking.map((item) => item.position.sample);
    for (let index = 1; index < samples.length; index += 1) {
      assert.ok(samples[index] >= samples[index - 1], "sample index never rewinds");
    }
    assert.equal(delayed.lateResult.accepted, false);
    assert.equal(delayed.lateResult.reason, "late_sentence");
    assert.ok(delayed.stats.late >= 1, "late timeline counted");
    assert.equal(delayed.finalMouth, "closed");

    // 损坏：整批拒绝并回退音量；不阻塞、不重复、不倒退。
    assert.equal(corrupt.receiveResult.accepted, false);
    assert.equal(corrupt.receiveResult.reason, "overlap");
    assert.equal(corrupt.stats.rejected >= 1, true);
    assert.ok(corrupt.history.some((item) => item.state === "speaking" && item.mouth === "wide"),
      "corrupt timeline falls back to working volume drive");
    assert.equal(corrupt.history.some((item) => item.mouth === "pressed"), false,
      "rejected corrupt timeline never drives lip shape");
    assert.equal(corrupt.finalMouth, "closed");
    assert.equal(corrupt.receiptsAfterLate, corrupt.receiptsBefore);
    evidence.push({
      run, scheduleDiff: Math.abs(early.sourceStarts[0] - baseline.sourceStarts[0]),
      receipts: baseline.receipts.length, earlyValid: early.receiveResult.valid,
      delayedExpired: delayed.receiveResult.expired, lateDiscarded: delayed.stats.late,
      lateResult: delayed.lateResult.reason, corruptReason: corrupt.receiveResult.reason,
    });
  }
  console.log("B040 A056 evidence", JSON.stringify(evidence));
});

// ---------------------------------------------------------------- A057
function msSamples(ms, rate) { return Math.round(ms * rate / 1000); }

async function runRateCombo(sourceRate, outputRate) {
  const h = createTimelineSession({ outputRate });
  h.session.ready();
  await h.session.setVoice(true);
  assert.equal(h.env.contexts[0].sampleRate, outputRate, "output context sample rate");
  h.emit("T", "turn.state", { state: "preparing", reason: "input" });
  h.emit("T", "reply.text", { sentence_id: "s1", text: "第一句。", voice_style: "neutral" });
  h.emit("T", "reply.text", { sentence_id: "s2", text: "第二句。", voice_style: "neutral" });

  // 第一句 1.4s：100ms 前置静音 + 400ms 有声 + 120ms 句中静音 + 780ms 有声。
  const s1Speech = makeSpeech({ rate: sourceRate, segments: [
    { samples: msSamples(100, sourceRate), amplitude: 0 },
    { samples: msSamples(400, sourceRate), amplitude: 6000 },
    { samples: msSamples(120, sourceRate), amplitude: 0 },
    { samples: msSamples(780, sourceRate), amplitude: 6000 },
  ] });
  const s1Chunks = [
    chunkSpeech({ pcm: s1Speech.pcm.subarray(0, msSamples(400, sourceRate)) }, msSamples(400, sourceRate), "s1", sourceRate)[0],
    chunkSpeech({ pcm: s1Speech.pcm.subarray(msSamples(400, sourceRate), msSamples(800, sourceRate)) }, msSamples(400, sourceRate), "s1", sourceRate)[0],
    chunkSpeech({ pcm: s1Speech.pcm.subarray(msSamples(800, sourceRate)) }, msSamples(600, sourceRate), "s1", sourceRate)[0],
  ];
  // 修正 n0：三段分别为 0、400ms、800ms。
  s1Chunks[0].meta = { sentence: "s1", n0: 0, N: msSamples(400, sourceRate), rate: sourceRate, seq: 0 };
  s1Chunks[1].meta = { sentence: "s1", n0: msSamples(400, sourceRate), N: msSamples(400, sourceRate), rate: sourceRate, seq: 1 };
  s1Chunks[2].meta = { sentence: "s1", n0: msSamples(800, sourceRate), N: s1Speech.samples - msSamples(800, sourceRate), rate: sourceRate, seq: 2 };
  s1Chunks.forEach((chunk, index) => { chunk.seq = index; chunk.is_last = index === 2; });

  // 第二句 0.5s：120ms 前置静音 + 380ms 有声（每句原点各自从 0 计）。
  const s2Speech = makeSpeech({ rate: sourceRate, segments: [
    { samples: msSamples(120, sourceRate), amplitude: 0 },
    { samples: msSamples(380, sourceRate), amplitude: 6000 },
  ] });
  const s2Chunk = chunkSpeech(s2Speech, s2Speech.samples, "s2", sourceRate)[0];
  s2Chunk.meta = { sentence: "s2", n0: 0, N: s2Speech.samples, rate: sourceRate, seq: 0 };

  const timeline1 = {
    connection_epoch: 1, session_id: "S", turn_id: "T", sentence_id: "s1", sample_rate: sourceRate,
    segments: [
      { start_sample: 0, end_sample: msSamples(500, sourceRate), viseme: "A" },
      { start_sample: msSamples(500, sourceRate), end_sample: msSamples(620, sourceRate), viseme: "A" },
      { start_sample: msSamples(620, sourceRate), end_sample: msSamples(800, sourceRate), viseme: "O" },
      { start_sample: msSamples(800, sourceRate), end_sample: msSamples(1000, sourceRate), viseme: "M" },
      { start_sample: msSamples(1000, sourceRate), end_sample: msSamples(1400, sourceRate), viseme: "I" },
    ],
  };
  const timeline2 = {
    connection_epoch: 1, session_id: "S", turn_id: "T", sentence_id: "s2", sample_rate: sourceRate,
    segments: [
      { start_sample: 0, end_sample: msSamples(120, sourceRate), viseme: "A" },
      { start_sample: msSamples(120, sourceRate), end_sample: msSamples(300, sourceRate), viseme: "A" },
      { start_sample: msSamples(300, sourceRate), end_sample: msSamples(500, sourceRate), viseme: "O" },
    ],
  };

  // 第一块 t=0；第二块故意晚到 t≈500ms 形成欠载空洞；第三块在第二块结束前连排。
  h.emitAudio("T", "s1", s1Chunks[0]);
  const timeline1Result = h.session.receiveTimeline(timeline1);
  assert.equal(timeline1Result.accepted, true, "s1 timeline accepted");

  let maxIndexError = 0;
  let sampleCount = 0;
  const levelSamples = [];
  const underrunTicks = [];
  let leadingOpenFrames = 0;
  let silenceFalseMotionFrames = 0;
  let midSilenceTicks = 0;
  const seen = { wide: 0, round: 0, pressed: 0, slightly_open: 0 };
  let stage = "s1";
  let s1Ended = false;
  let s2Started = false;
  let s2TimelineSent = false;
  let bStartAt = null;
  let bAudibleSample = null;

  let lastSeenCallCount = 0;
  const recordTick = () => {
    const view = h.snap();
    const fresh = h.levelCalls.slice(lastSeenCallCount);
    lastSeenCallCount = h.levelCalls.length;
    const call = fresh.at(-1);
    const position = call?.position ?? null;
    if (call && call.sentence === "s1" && position) {
      if (position.underrun) {
        underrunTicks.push({ atMs: h.env.now, mouth: view.mouth, sample: position.sample });
      } else {
        const expected = expectedSampleAt(h.env, "s1", position.time);
        assert.ok(expected, "every normal tick maps to an actually scheduled source block");
        const error = Math.abs(position.sample - expected.sample);
        maxIndexError = Math.max(maxIndexError, error);
        assert.ok(error <= 1, `source sample error ${error} at ${position.time}`);
        assert.equal(position.rate, sourceRate, "player reports source sample rate, not output rate");
        sampleCount += 1;
        levelSamples.push({ sample: position.sample, mouth: view.mouth, atMs: h.env.now });
        if (view.mouth in seen) seen[view.mouth] += 1;
        // 句中静音块：能量应为 0 且绝不能张嘴（时间窗口完全落在 500..620ms 的静音段内）。
        const chunk2 = h.env.sources.find((source) => source.buffer?.meta?.sentence === "s1"
          && source.buffer.meta.seq === 1);
        if (chunk2) {
          const meta = chunk2.buffer.meta;
          const midStartOut = chunk2.startAt + (msSamples(500, sourceRate) - meta.n0) / sourceRate;
          const midEndOut = chunk2.startAt + (msSamples(620, sourceRate) - meta.n0) / sourceRate;
          if (position.time - 0.016 >= midStartOut - 1e-9 && position.time <= midEndOut + 1e-9) {
            midSilenceTicks += 1;
            if (view.mouth !== "closed" || view.mouthLevel !== 0) silenceFalseMotionFrames += 1;
          }
        }
      }
    }
    if (call && call.sentence === "s2" && position) {
      if (position.underrun && !s2Started) {
        // 第二句尚未开始的空洞：保持闭口即可。
      } else if (!position.underrun) {
        s2Started = true;
        const expected = expectedSampleAt(h.env, "s2", position.time);
        assert.ok(expected, `s2 normal tick maps to scheduled block pos=${JSON.stringify(position)} sources=${JSON.stringify(h.env.sources.map((src) => ({ meta: src.buffer?.meta, start: src.startAt, end: src.endAt, stopped: src.stopped })))}`);
        const error = Math.abs(position.sample - expected.sample);
        maxIndexError = Math.max(maxIndexError, error);
        assert.ok(error <= 1, `s2 source sample error ${error}`);
        assert.equal(position.rate, sourceRate);
        sampleCount += 1;
        levelSamples.push({ sentence: "s2", sample: position.sample, mouth: view.mouth, atMs: h.env.now });
        if (position.sample >= msSamples(120, sourceRate) && position.sample < msSamples(300, sourceRate)
            && view.state === "speaking") {
          // 音频有声段：A 区间应有宽口形（首次 tick 能量尚在 attack，允许后续命中）。
          if (view.mouth === "wide") seen.wide += 1;
        } else if (position.sample >= msSamples(300, sourceRate) && position.sample < msSamples(500, sourceRate)
            && view.state === "speaking") {
          if (view.mouth === "round") seen.round += 1;
        }
        if (bStartAt === null && position.sample === 0) bStartAt = position.blockStart;
        if (bAudibleSample === null && position.sample >= msSamples(120, sourceRate)) bAudibleSample = position.sample;
      }
    }
    if (h.env.now < 135 && view.mouth !== "closed") leadingOpenFrames += 1; // 前置静音（0..100ms + 启动缓冲）
  };

  // 第一句：t=0 已排 chunk1；t=500ms 排 chunk2（欠载）；t=900ms 排 chunk3（连排）。
  for (let step = 1; step <= 160; step += 1) {
    stepTick(h.env, 16);
    recordTick();
    if (h.env.now === 496) h.emitAudio("T", "s1", s1Chunks[1]); // t=512ms 左右，形成欠载
    if (h.env.now === 896) h.emitAudio("T", "s1", s1Chunks[2]);
    if (!s1Ended && h.receipts().some((item) => item.sentence_id === "s1" && item.state === "ended")) {
      s1Ended = true;
      stage = "s2";
      // 第一句结束后播放第二句：前置 120ms 静音 + 380ms 有声。
      h.emitAudio("T", "s2", s2Chunk);
      const result2 = h.session.receiveTimeline(timeline2);
      assert.equal(result2.accepted, true, "s2 timeline accepted");
      s2TimelineSent = true;
    }
    if (s2Started && h.receipts().some((item) => item.sentence_id === "s2" && item.state === "ended")
        && h.view().playback === null) break;
  }
  assert.equal(s1Ended, true, "s1 completed");
  assert.equal(s2Started, true, "s2 started");
  assert.equal(s2TimelineSent, true);

  // 映射与欠载断言。
  assert.ok(sampleCount > 20, "enough mapped ticks");
  assert.ok(maxIndexError <= 1, `max source sample index error ${maxIndexError} <= 1`);
  assert.ok(underrunTicks.length >= 2, "mid underrun observed");
  assert.ok(underrunTicks.every((item) => item.sample === null), "underrun has no sample index");
  assert.ok(underrunTicks.every((item) => item.mouth === "closed"), "underrun closes mouth; no advance");
  const player = h.player();
  const s1Sources = h.env.sources.filter((source) => source.buffer?.meta?.sentence === "s1");
  const chunk1 = s1Sources.find((source) => source.buffer.meta.seq === 0);
  const chunk2 = s1Sources.find((source) => source.buffer.meta.seq === 1);
  assert.ok(chunk1 && chunk2, "both s1 chunks scheduled");
  const gapSeconds = chunk2.startAt - chunk1.endAt;
  assert.ok(gapSeconds > 0.05, "injected mid-sentence underrun gap exists");
  const beforeGapPos = player.positionAt("T", "s1", chunk1.endAt - 1e-6);
  const resumePos = player.positionAt("T", "s1", chunk2.startAt + 1 / outputRate);
  assert.equal(beforeGapPos.underrun, false);
  assert.equal(resumePos.underrun, false);
  const sampleBeforeGap = beforeGapPos.sample;
  const sampleAfterGap = resumePos.sample;
  // 欠载期间无有效块（样本号为空）；恢复后从新块 n0 继续，空洞不推进源采样号。
  assert.equal(sampleAfterGap, chunk2.buffer.meta.n0, "recovery starts at the new block's n0");
  assert.ok(Math.abs(sampleAfterGap - sampleBeforeGap) <= 2, "underrun does not advance source sample");
  assert.ok(sampleAfterGap >= sampleBeforeGap, "sample position monotonic across gap");

  // 前置静音与句中静音不张嘴；可靠区间驱动 A/O/M/I 口型。
  assert.equal(leadingOpenFrames, 0, "leading silence never opens mouth");
  assert.ok(midSilenceTicks >= 2, "mid-sentence silence ticks observed");
  assert.equal(silenceFalseMotionFrames, 0, "silence never opens mouth even under A timeline");
  assert.ok(seen.wide > 0 && seen.round > 0 && seen.pressed > 0 && seen.slightly_open > 0,
    "reliable A/O/M/I shapes visible under energy");
  assert.ok(levelSamples.some((item) => item.sentence === "s2" && item.sample >= msSamples(120, sourceRate)
    && item.mouth === "wide"), "s2 A interval opens after leading silence");

  // 每句原点与跨句不累计：第二句从 0 开始；120ms 前导静音只算一次；首句历史仍可按句键查询。
  const s2Source = h.env.sources.find((source) => source.buffer?.meta?.sentence === "s2");
  assert.ok(s2Source, "second sentence scheduled");
  const atBStart = player.positionAt("T", "s2", s2Source.startAt);
  assert.equal(atBStart.sample, 0, "s2 sentence-local sample starts at 0");
  const atB120 = player.positionAt("T", "s2", s2Source.startAt + 0.12 + 1 / outputRate);
  assert.ok(Math.abs(atB120.sample - msSamples(120, sourceRate)) <= 1,
    "s2 pre-silence counted once from sentence origin");
  const s1Source = h.env.sources.find((source) => source.buffer?.meta?.sentence === "s1");
  const historical = player.positionAt("T", "s1", s1Source.startAt + 0.05);
  assert.ok(historical && Number.isFinite(historical.sample), "first sentence blocks remain queryable by key");
  assert.ok(Math.abs(historical.sample - Math.round(0.05 * sourceRate)) <= 1, "historical mapping stays per-sentence");
  assert.ok(bStartAt !== null || s2Source !== null);

  return {
    sourceRate, outputRate, maxIndexError, sampleCount,
    underrunTicks: underrunTicks.length,
    sampleBeforeGap, sampleAfterGap,
    midSilenceTicks, silenceFalseMotionFrames, leadingOpenFrames,
    bAudibleSample, seen, stats: h.session.timelineStats(),
  };
}

test("A057 16/22.05/24 kHz sources with 44.1/48 kHz output, pre-silence and mid underrun map within 1 sample", async () => {
  // 原 runs=10；这里覆盖 3×2=6 个采样率组合，每个组合 1 次（开发验证降轮次）。
  const evidence = [];
  for (const sourceRate of [16000, 22050, 24000]) {
    for (const outputRate of [44100, 48000]) {
      const result = await runRateCombo(sourceRate, outputRate);
      evidence.push(result);
      assert.equal(result.stats.accepted, 2, `${sourceRate}/${outputRate}: both timelines accepted`);
      assert.equal(result.stats.rejected, 0);
    }
  }
  assert.equal(evidence.length, 6);
  assert.ok(evidence.every((item) => item.maxIndexError <= 1));
  assert.ok(evidence.every((item) => item.silenceFalseMotionFrames === 0));
  assert.ok(evidence.every((item) => item.underrunTicks >= 2));
  assert.ok(evidence.every((item) => Math.abs(item.sampleAfterGap - item.sampleBeforeGap) <= 2));
  console.log("B040 A057 evidence", JSON.stringify(evidence.map((item) => ({
    sourceRate: item.sourceRate, outputRate: item.outputRate, maxIndexError: item.maxIndexError,
    mappedTicks: item.sampleCount, underrunTicks: item.underrunTicks,
    sampleBeforeGap: item.sampleBeforeGap, sampleAfterGap: item.sampleAfterGap,
    midSilenceTicks: item.midSilenceTicks, silenceFalseMotionFrames: item.silenceFalseMotionFrames,
    leadingOpenFrames: item.leadingOpenFrames, shapes: item.seen,
  }))));
});

test.after(() => { restoreAudioGlobals(); });
