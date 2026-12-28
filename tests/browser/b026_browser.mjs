// B026 real-browser acceptance: production v4 page in headless Chrome via CDP.
// Real Flask app, WebSocket transport, live-session and v4 UI are used. Only the
// dialogue model, TTS and HTTP contract/readiness timing are deterministic fixtures.
// Covers U001 (runs=3), U002 (3), U003 (5), U004 (3), U005 (2), U007 (3) = 19 runs.
//
// Usage: node tests/browser/b026_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U001] [--chrome=<path>]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const root = resolve(args.root || join(here, "..", ".."));
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B026_RUNTIME || join(process.env.LOCALAPPDATA || tmpdir(), "psyche-b026-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { U001: 3, U002: 3, U003: 5, U004: 3, U005: 2, U007: 3 };
const cases = args.case ? [args.case] : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);
const REAL_REPLY = "我能听见你，慢慢说。";
const DRAFT_ERROR = "失败期间写下的草稿";
const DRAFT_PREVIEW = "我想先保留这段草稿";

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b026_server.py")), "缺少 b026_server.py");

async function waitFor(check, label, timeout = 12000, interval = 30) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error("Timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

async function openCdp(endpoint) {
  const ws = new WebSocket(endpoint);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    const callback = pending.get(packet.id);
    if (callback) callback(packet);
  });
  return {
    call(method, params = {}) {
      return new Promise((resolveCall, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("DevTools request timed out: " + method));
        }, 20000);
        pending.set(id, ({ result, error }) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(new Error(error.message));
          else resolveCall(result);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close: () => ws.close(),
  };
}

function installObserver() {
  const R = window.__b026 = {
    fetches: [], sockets: [], wsSent: [], wsMessages: [], errors: [],
    gum: [], geolocation: [], permissionQueries: [], inputEvents: [], dialogs: [],
  };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || (input && input.method) || "GET";
    const rec = { url, method, at: performance.now(), doneAt: null, status: null, error: null };
    R.fetches.push(rec);
    let result;
    try { result = origFetch.apply(this, arguments); }
    catch (error) { rec.doneAt = performance.now(); rec.error = String(error); throw error; }
    return result.then((response) => {
      rec.doneAt = performance.now(); rec.status = response.status; return response;
    }, (error) => {
      rec.doneAt = performance.now(); rec.error = String((error && error.name) || error); throw error;
    });
  };
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...wsArgs) {
      super(...wsArgs);
      const rec = { url: String(wsArgs[0]), at: performance.now(), openAt: null, closeAt: null };
      R.sockets.push(rec);
      this.addEventListener("open", () => { rec.openAt = performance.now(); });
      this.addEventListener("close", () => { rec.closeAt = performance.now(); });
    }
    send(payload) {
      try { R.wsSent.push({ at: performance.now(), m: JSON.parse(payload) }); } catch (error) { /* ignore */ }
      return super.send(payload);
    }
    addEventListener(type, listener, options) {
      if (type !== "message" || typeof listener !== "function") return super.addEventListener(type, listener, options);
      return super.addEventListener(type, (event) => {
        try { R.wsMessages.push({ at: performance.now(), m: JSON.parse(event.data) }); } catch (error) { /* ignore */ }
        return listener.call(this, event);
      }, options);
    }
  };
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (constraints) {
      R.gum.push({ at: performance.now(), constraints: JSON.parse(JSON.stringify(constraints || {})) });
      return original(constraints);
    };
  }
  if (navigator.geolocation) {
    for (const method of ["getCurrentPosition", "watchPosition"]) {
      const original = navigator.geolocation[method]?.bind(navigator.geolocation);
      if (!original) continue;
      navigator.geolocation[method] = function (...geoArgs) {
        R.geolocation.push({ at: performance.now(), method });
        return original(...geoArgs);
      };
    }
  }
  if (navigator.permissions && navigator.permissions.query) {
    const original = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = function (desc) {
      R.permissionQueries.push({ at: performance.now(), name: desc && desc.name });
      return original(desc);
    };
  }
  document.addEventListener("input", (event) => {
    const target = event.target;
    if (target && target.id === "v4-input") {
      R.inputEvents.push({ at: performance.now(), value: String(target.value || "") });
    }
  }, true);
  const origShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function (...modalArgs) {
    try { R.dialogs.push({ id: this.id || "", at: performance.now(), via: "showModal" }); } catch (error) { /* ignore */ }
    return origShowModal.apply(this, modalArgs);
  };
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { R.errors.push("rejection: " + String(event.reason)); });
}

let cdp;
let evaluate;

async function setViewport(width = 1600, height = 900) {
  await cdp.call("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
}

async function screenshot(label) {
  if (!shotsDir) return null;
  const reply = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 72 });
  const path = join(shotsDir, label + ".jpg");
  await writeFile(path, Buffer.from(reply.data, "base64"));
  return path;
}

async function evaluateValue(expression) {
  return evaluate(expression);
}

async function pageState() {
  return evaluateValue(`(() => {
    const text = (id) => { const el = document.getElementById(id); return el ? (el.innerText || el.textContent || "").trim() : null; };
    const input = document.getElementById('v4-input');
    const bg = document.getElementById('bg');
    const dialog = document.getElementById('scenery-choice');
    const banner = document.getElementById('preview-banner');
    const examples = document.getElementById('preview-examples');
    const cap = document.getElementById('dialogue-status');
    const capWrap = document.getElementById('capability-chip');
    const tracks = [];
    document.querySelectorAll('video,audio').forEach((m) => {
      if (m.srcObject && typeof m.srcObject.getTracks === 'function') {
        for (const track of m.srcObject.getTracks()) {
          if (track.readyState === 'live') tracks.push({ kind: track.kind, readyState: track.readyState });
        }
      }
    });
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    return {
      url: location.href,
      bodyText: document.body.innerText || "",
      brand: text('brand-status'),
      stateText: text('state-text'),
      inputValue: input ? input.value : null,
      inputPlaceholder: input ? input.placeholder : null,
      inputDisabled: input ? input.disabled : null,
      sendDisabled: document.getElementById('v4-send') ? document.getElementById('v4-send').disabled : null,
      hasAvatar: !!document.getElementById('avatar'),
      sceneStatus: text('scene-recognition'),
      sceneStatusVisible: visible(document.getElementById('scene-recognition')),
      dialogExists: !!dialog,
      dialogOpen: !!(dialog && dialog.open),
      bootErrorVisible: visible(document.getElementById('boot-error')),
      bootErrorText: text('boot-error-msg'),
      bootRetryVisible: visible(document.getElementById('boot-retry')),
      bootRetryDisabled: document.getElementById('boot-retry') ? document.getElementById('boot-retry').disabled : null,
      bootRetryText: text('boot-retry'),
      capability: cap ? (cap.innerText || cap.textContent || "").trim() : null,
      capabilityVisible: visible(capWrap),
      previewBannerVisible: visible(banner),
      previewBannerText: banner ? (banner.innerText || banner.textContent || "").trim() : null,
      previewExamplesVisible: visible(examples),
      previewExamplesText: examples ? (examples.innerText || examples.textContent || "").trim() : null,
      returnHref: document.getElementById('preview-return') ? document.getElementById('preview-return').getAttribute('href') : null,
      returnText: text('preview-return'),
      stageClasses: document.getElementById('stage') ? document.getElementById('stage').className : null,
      background: bg ? { complete: bg.complete, naturalWidth: bg.naturalWidth, src: bg.currentSrc || bg.src } : null,
      activeTracks: tracks,
      micChecked: document.getElementById('microphone') ? document.getElementById('microphone').checked : null,
      camChecked: document.getElementById('camera') ? document.getElementById('camera').checked : null,
      speakPressed: document.getElementById('v4-speak') ? document.getElementById('v4-speak').getAttribute('aria-pressed') : null,
      header: window.__psycheReadiness ? {
        dialogue: window.__psycheReadiness.components && window.__psycheReadiness.components.dialogue,
      } : null,
    };
  })()`);
}

async function observerState() {
  return evaluateValue(`(() => {
    const R = window.__b026 || {};
    const fetches = (R.fetches || []).map((f) => ({
      url: f.url, method: f.method, at: f.at, doneAt: f.doneAt, status: f.status, error: f.error,
    }));
    const sockets = (R.sockets || []).slice();
    return {
      fetches,
      sockets,
      activeSockets: sockets.filter((s) => s.openAt && !s.closeAt).length,
      wsSent: (R.wsSent || []).slice(),
      wsMessages: (R.wsMessages || []).slice(),
      errors: (R.errors || []).slice(),
      gum: (R.gum || []).slice(),
      geolocation: (R.geolocation || []).slice(),
      permissionQueries: (R.permissionQueries || []).slice(),
      inputEvents: (R.inputEvents || []).slice(),
      dialogs: (R.dialogs || []).slice(),
    };
  })()`);
}

async function fillInput(value) {
  return evaluateValue(`(() => {
    const input = document.getElementById('v4-input');
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
}

async function pressEnter() {
  await evaluateValue("document.getElementById('v4-input').focus()");
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function clickSelector(selector) {
  const info = await evaluateValue(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    if (el.disabled) return { ok: false, reason: 'disabled' };
    const style = getComputedStyle(el);
    if (el.hidden || style.display === 'none' || style.visibility === 'hidden') return { ok: false, reason: 'hidden' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'zero-rect' };
    return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: (el.innerText || el.textContent || '').trim() };
  })()`);
  assert.equal(info.ok, true, "clickable " + selector + ": " + JSON.stringify(info));
  const common = { x: info.x, y: info.y, button: "left", clickCount: 1, pointerType: "mouse" };
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
  return info;
}

async function startServer(mode, baseDir) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b026_server.py"), mode], {
    cwd: root, env: { ...process.env, PSYCHE_B026_TMP: runtimeRoot },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  let serverDataDir = null;
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); });
  const startTimer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); }, 20000);
  const port = await new Promise((resolvePort, reject) => {
    let buffer = "";
    server.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const tmpMatch = buffer.match(/^TMP (.+)$/m);
      if (tmpMatch) serverDataDir = tmpMatch[1].trim();
      const match = buffer.match(/^PORT (\d+)$/m);
      if (match) resolvePort(Number(match[1]));
    });
    server.once("exit", (code) => reject(new Error("fixture server exited " + code + "\n" + serverErr)));
  });
  clearTimeout(startTimer);
  const origin = "http://127.0.0.1:" + port;
  return {
    origin, server,
    async stop() {
      try { server.kill(); } catch (error) { /* ignore */ }
      await sleep(100);
      try { server.kill("SIGKILL"); } catch (error) { /* ignore */ }
      if (serverDataDir) await rm(serverDataDir, { recursive: true, force: true }).catch(() => {});
    },
    async stats() {
      const response = await fetch(origin + "/__test/stats");
      assert.equal(response.status, 200, "fixture stats status");
      return response.json();
    },
    async set(params) {
      const response = await fetch(origin + "/__test/set?" + new URLSearchParams(params));
      assert.equal(response.status, 200, "fixture set status");
      return response.json();
    },
  };
}

async function waitShell() {
  await waitFor(() => evaluateValue("!!(document.getElementById('v4-input') && window.__b026)"), "page shell", 12000);
}

async function waitModule() {
  await waitShell();
  await waitFor(() => evaluateValue("!!(window.__psycheClockWeather && document.getElementById('scenery-choice'))"), "module initialized", 12000);
}

async function waitOnline(timeout = 12000) {
  await waitFor(async () => {
    const state = await evaluateValue(`(() => {
      const R = window.__b026 || {};
      const brand = (document.getElementById('brand-status')?.innerText || '').trim();
      return {
        brand,
        active: (R.sockets || []).filter((s) => s.openAt && !s.closeAt).length,
        sentReady: (R.wsSent || []).some((x) => x.m && x.m.type === 'session.ready'),
        ready: !!(window.__psycheReadiness),
      };
    })()`);
    return state.active === 1 && state.sentReady && /已连接/.test(state.brand) ? state : null;
  }, "connection online", timeout);
}

async function waitGreeting(timeout = 12000) {
  await waitFor(async () => {
    const R = await observerState();
    const text = R.wsMessages.some((x) => x.m && x.m.type === "reply.text")
      || (await evaluateValue("(document.getElementById('flow-current')?.textContent || '').trim()"));
    return !!text;
  }, "greeting reply", timeout);
}

function localPath(url) {
  try { return new URL(url, "http://local").pathname; } catch (error) { return url; }
}

function inputTexts(observer) {
  return observer.wsSent.filter((x) => x.m && x.m.type === "input.text").map((x) => ({ at: x.at, ...x.m }));
}

function assertNoDevicePermission(observer) {
  assert.deepEqual(observer.gum, [], "no getUserMedia call without user action");
  assert.deepEqual(observer.geolocation, [], "no geolocation call without user action");
  assert.deepEqual(observer.permissionQueries, [], "no permission query without user action");
}

// ------------------------------------------------------------------ U001
async function caseU001(run, baseDir) {
  const variants = ["normal", "slow_boot", "slow_boot+examples_hang"];
  const mode = variants[run - 1];
  const server = await startServer(mode, baseDir);
  try {
    let earlyRetained = null;
    await cdp.call("Page.navigate", { url: server.origin + "/" });
    await waitModule();
    if (run > 1) {
      await fillInput("你好");
      await pressEnter();
      await sleep(120);
      const early = await pageState();
      const earlyObs = await observerState();
      earlyRetained = {
        value: early.inputValue,
        inputTexts: inputTexts(earlyObs).length,
        url: early.url,
        preview: early.previewBannerVisible,
      };
      assert.equal(early.inputValue, "你好", "draft retained while booting");
      assert.equal(inputTexts(earlyObs).length, 0, "no send before connected");
      assert.equal(early.previewBannerVisible, false, "no silent preview mode");
    }
    await waitOnline();
    await waitGreeting();
    const first = await pageState();
    const firstObs = await observerState();
    const shot = await screenshot(`u001-run${run}-first-screen`);
    assert.equal(first.dialogOpen, false, "no automatic scenery dialog");
    assert.equal(first.dialogExists, true, "scenery entry exists for manual opening");
    assert.ok(first.sceneStatus && first.sceneStatus.includes("自动识别") && first.sceneStatus.includes("暂不可用"),
      "visible auto-recognition unavailable: " + first.sceneStatus);
    for (const forbidden of ["places365.onnx", "labels.json", "ort.wasm.min.mjs", "ort-wasm-simd-threaded.wasm"]) {
      assert.equal(first.bodyText.includes(forbidden), false, "visible text hides model file " + forbidden);
      assert.equal((first.sceneStatus || "").includes(forbidden), false, "scene status hides model file " + forbidden);
    }
    assert.equal(first.inputDisabled, false, "text input usable");
    assert.equal(first.sendDisabled, false, "send usable");
    assertNoDevicePermission(firstObs);
    assert.deepEqual(first.activeTracks, [], "no active media tracks");
    assert.equal(first.socketsCount, undefined);
    assert.equal(firstObs.dialogs.filter((d) => d.id === "scenery-choice").length, 0, "scenery dialog never auto-opened");
    if (run > 1) {
      await pressEnter();
    } else {
      await fillInput("你好");
      await clickSelector("#v4-send");
    }
    await waitFor(async () => inputTexts(await observerState()).length >= 1, "input.text sent", 8000);
    await sleep(500);
    const after = await pageState();
    const afterObs = await observerState();
    const sent = inputTexts(afterObs);
    assert.equal(sent.length, 1, "first input submitted exactly once");
    assert.equal(sent[0].text, "你好", "input text matches exactly");
    assert.equal(after.inputValue, "", "input cleared after confirmed send");
    assert.equal(afterObs.sockets.length, 1, "single WebSocket");
    assert.equal(afterObs.activeSockets, 1, "single active socket");
    assert.equal(after.dialogOpen, false, "still no scenery dialog");
    assert.deepEqual(afterObs.errors, [], "no page errors");
    return {
      variant: mode, earlyRetained, sent: sent.map((x) => ({ at: x.at, text: x.text, input_id: x.input_id })),
      permissionRequests: { getUserMedia: firstObs.gum.length, geolocation: firstObs.geolocation.length, permissionsQuery: firstObs.permissionQueries.length },
      activeTracks: first.activeTracks,
      inputEvents: firstObs.inputEvents.length,
      dialogOpen: first.dialogOpen,
      sceneStatus: first.sceneStatus,
      sockets: afterObs.sockets.length,
      activeSockets: afterObs.activeSockets,
      screenshot: shot,
      errors: afterObs.errors,
      url: after.url,
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U002
async function caseU002(run, baseDir) {
  const variants = ["normal", "scene_ready", "slow_boot"];
  const mode = variants[run - 1];
  const server = await startServer(mode, baseDir);
  try {
    await cdp.call("Browser.grantPermissions", {
      origin: server.origin, permissions: ["geolocation", "audioCapture", "videoCapture"],
    });
    await cdp.call("Storage.clearDataForOrigin", { origin: server.origin, storageTypes: "all" });
    await cdp.call("Page.navigate", { url: server.origin + "/user" });
    await waitModule();
    await waitOnline();
    await waitGreeting();
    await sleep(700);
    const state = await pageState();
    const obs = await observerState();
    const stats = await server.stats();
    const shot = await screenshot(`u002-run${run}-first-screen`);
    assert.equal(state.dialogOpen, false, "no automatic scenery dialog even after prior permission grant");
    assert.equal(obs.dialogs.filter((d) => d.id === "scenery-choice").length, 0, "scenery dialog never auto-opened");
    assertNoDevicePermission(obs);
    assert.deepEqual(state.activeTracks, [], "no active audio/video tracks");
    assert.equal(state.hasAvatar, true, "avatar present");
    assert.ok(state.background && state.background.naturalWidth > 0, "background image available: " + JSON.stringify(state.background));
    assert.ok(state.bodyText.includes("背景"), "background entry visible");
    assert.equal(state.inputDisabled, false, "text input usable");
    assert.ok(state.inputPlaceholder && !state.inputPlaceholder.includes("正在连接"), "waiting placeholder cleared after connect");
    assert.equal(state.micChecked, false, "microphone initially off");
    assert.equal(state.camChecked, false, "camera initially off");
    assert.equal(state.speakPressed, "false", "speech initially off");
    assert.ok(state.sceneStatus && state.sceneStatus.includes("自动识别"), "auto recognition status shown: " + state.sceneStatus);
    if (mode === "scene_ready") assert.ok(state.sceneStatus.includes("可用"), "ready scenario shown as available");
    else assert.ok(state.sceneStatus.includes("暂不可用"), "missing scenario shown as unavailable");
    const readyMessages = obs.wsSent.filter((x) => x.m && x.m.type === "session.ready");
    assert.ok(readyMessages.length >= 1, "session.ready sent");
    assert.equal(readyMessages[0].m.audio_output, false, "audio output starts off");
    assert.equal(obs.sockets.length, 1, "single socket");
    assert.equal(obs.activeSockets, 1, "single active socket");
    assert.deepEqual(obs.errors, [], "no page errors");
    assert.deepEqual(stats.synth, [], "no TTS synthesis on entry");
    assert.equal(stats.requests.filter((r) => r.path.startsWith("/api/voices") || (r.path.startsWith("/ws/") && r.path !== "/ws/session")).length, 0, "no voice preview or extra ws request before user action");
    return {
      variant: mode,
      permissionGrantedByFixture: ["geolocation", "audioCapture", "videoCapture"],
      permissionRequests: { getUserMedia: obs.gum.length, geolocation: obs.geolocation.length, permissionsQuery: obs.permissionQueries.length },
      activeTracks: state.activeTracks,
      dialogOpen: state.dialogOpen,
      background: state.background,
      sceneStatus: state.sceneStatus,
      micChecked: state.micChecked, camChecked: state.camChecked, speakPressed: state.speakPressed,
      audioOutputFirstReady: readyMessages[0].m.audio_output,
      synthCount: stats.synth.length,
      sockets: obs.sockets.length,
      activeSockets: obs.activeSockets,
      screenshot: shot,
      errors: obs.errors,
      url: state.url,
    };
  } finally {
    try { await cdp.call("Browser.resetPermissions"); } catch (error) { /* ignore */ }
    await server.stop();
  }
}

// ------------------------------------------------------------------ U003
async function caseU003(run, baseDir) {
  const drafts = ["这是连接前写下的草稿", "先别发出去，我会再确认", "连接中的原文一", "草稿含英文 test 123", "未确认的第一条消息"];
  const draft = drafts[run - 1];
  const edited = run % 2 === 0 ? draft + "（确认前又改了一次）" : draft;
  const server = await startServer("examples_hang+slow_connect", baseDir);
  try {
    await cdp.call("Page.navigate", { url: server.origin + "/user" });
    await waitModule();
    // Main contract may still be in flight (slow_boot) or just finished; examples hang forever.
    await waitFor(() => evaluateValue(`(() => {
      const R = window.__b026 || {};
      return (R.fetches || []).some((f) => /events\\.v1\\.json/.test(f.url));
    })()`), "main contract request seen", 6000);
    await fillInput(draft);
    const trace = [await evaluateValue("document.getElementById('v4-input').value")];
    await pressEnter();
    await sleep(120);
    const pending = await pageState();
    const pendingObs = await observerState();
    trace.push(pending.inputValue);
    assert.equal(pending.inputValue, draft, "draft editable/retained while not connected");
    assert.equal(inputTexts(pendingObs).length, 0, "early Enter does not send");
    assert.equal(pending.previewBannerVisible, false, "early Enter does not enter preview");
    assert.equal(new URL(pending.url).pathname.endsWith("index.html"), true, "form did not reload page");
    await waitOnline(14000);
    await waitGreeting(12000);
    const online = await pageState();
    const onlineObs = await observerState();
    assert.equal(online.inputValue, draft, "draft survives connection start");
    if (edited !== draft) {
      await fillInput(edited);
      trace.push(await evaluateValue("document.getElementById('v4-input').value"));
      assert.equal(await evaluateValue("document.getElementById('v4-input').disabled"), false, "input remains editable");
    }
    await pressEnter();
    await waitFor(async () => inputTexts(await observerState()).length >= 1, "confirmed input.text", 8000);
    await sleep(500);
    const after = await pageState();
    const afterObs = await observerState();
    const sent = inputTexts(afterObs);
    assert.equal(sent.length, 1, "draft sent exactly once after confirmation");
    assert.equal(sent[0].text, edited, "sent text equals confirmed draft");
    assert.equal(after.inputValue, "", "input cleared after confirmed send");
    const eventsFetch = afterObs.fetches.find((f) => /events\.v1\.json/.test(f.url));
    const bootstrapFetch = afterObs.fetches.find((f) => /\/api\/session\/bootstrap/.test(f.url));
    const examplesFetch = afterObs.fetches.find((f) => /examples\.v1\.json/.test(f.url));
    assert.ok(eventsFetch && eventsFetch.doneAt != null && eventsFetch.status === 200, "main contract succeeded");
    assert.ok(bootstrapFetch && bootstrapFetch.at != null, "bootstrap requested independently");
    assert.equal(eventsFetch.doneAt <= bootstrapFetch.at, true, "bootstrap starts after main contract passes");
    assert.equal(examplesFetch, undefined, "live mode never blocks on or requests examples");
    const stats = await server.stats();
    assert.equal(stats.contract_requests, 1, "single contract request");
    assert.equal(stats.bootstrap_requests, 1, "single bootstrap request");
    assert.equal(stats.examples_requests, 0, "examples contract not requested in live mode");
    assert.equal(afterObs.sockets.length, 1, "single WebSocket");
    assert.equal(afterObs.activeSockets, 1, "single active socket");
    assert.ok(sent[0].at >= onlineObs.sockets[0].openAt, "send happened after socket open");
    assert.deepEqual(afterObs.errors, [], "no page errors");
    return {
      variant: "examples_hang+slow_connect", draft, edited, trace,
      timeline: afterObs.fetches.map((f) => ({
        path: localPath(f.url), method: f.method, at: f.at, doneAt: f.doneAt, status: f.status, error: f.error,
      })),
      bootstrapBeforeExamples: examplesFetch === undefined,
      contractRequestSeen: pendingObs.fetches.some((f) => /events\.v1\.json/.test(f.url)),
      sent: sent.map((x) => ({ at: x.at, text: x.text, input_id: x.input_id })),
      sockets: afterObs.sockets.length,
      stats: {
        contractRequests: stats.contract_requests,
        bootstrapRequests: stats.bootstrap_requests,
        examplesRequests: stats.examples_requests,
      },
      errors: afterObs.errors,
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U004
async function caseU004(run, baseDir) {
  const variants = [
    { mode: "bad_version", keyword: "版本" },
    { mode: "bad_structure", keyword: "结构" },
    { mode: "contract_timeout", keyword: "超时" },
  ];
  const { mode, keyword } = variants[run - 1];
  const server = await startServer(mode, baseDir);
  try {
    await cdp.call("Page.navigate", { url: server.origin + "/user" });
    await waitShell();
    await fillInput(DRAFT_ERROR);
    const firstRequestAt = Date.now();
    const errorText = await waitFor(() => evaluateValue(`(() => {
      const box = document.getElementById('boot-error');
      if (!box || box.hidden) return '';
      return (document.getElementById('boot-error-msg')?.textContent || '').trim();
    })()`), "boot error visible", 9000);
    const errorAt = Date.now();
    const errState = await pageState();
    const errObs = await observerState();
    const errShot = await screenshot(`u004-run${run}-error`);
    assert.ok(errorText.includes("暂时无法连接"), "error says 暂时无法连接: " + errorText);
    assert.ok(errorText.includes(keyword), "error category " + keyword + ": " + errorText);
    assert.equal(errState.bootRetryVisible, true, "retry button visible");
    assert.equal(errState.bootRetryDisabled, false, "retry enabled");
    assert.ok((errState.bootRetryText || "").includes("重试"), "retry label");
    assert.equal(errState.previewBannerVisible, false, "failure does not silently switch to preview");
    assert.ok(!String(errState.stageClasses || "").includes("preview-mode"), "no preview mode on failure");
    assert.equal(errState.inputValue, DRAFT_ERROR, "draft retained during failure");
    assert.equal(errObs.sockets.length, 0, "no socket during contract failure");
    if (mode === "contract_timeout") {
      assert.ok(errorAt - firstRequestAt >= 4300, "timeout waits ~5s, elapsed=" + (errorAt - firstRequestAt));
      assert.ok(errorAt - firstRequestAt <= 7500, "timeout happens near 5s, elapsed=" + (errorAt - firstRequestAt));
    } else {
      assert.ok(errorAt - firstRequestAt < 4000, "validation error is immediate");
    }
    // Click retry; second valid contract must lead to exactly one connection.
    const retryClickAt = Date.now();
    await clickSelector("#boot-retry");
    await waitOnline(12000);
    await waitGreeting(12000);
    const retryAt = Date.now();
    const okState = await pageState();
    const okObs = await observerState();
    const stats = await server.stats();
    const okShot = await screenshot(`u004-run${run}-recovered`);
    assert.equal(okState.bootErrorVisible, false, "overlay hidden after retry");
    assert.equal(okState.inputValue, DRAFT_ERROR, "draft survives retry and success");
    assert.equal(stats.contract_requests, 2, "exactly two contract attempts");
    assert.equal(stats.bootstrap_requests, 1, "single bootstrap after retry");
    assert.equal(stats.examples_requests, 0, "no examples request in live mode");
    assert.equal(okObs.sockets.length, 1, "only one WebSocket after retry");
    assert.equal(okObs.activeSockets, 1, "one active socket");
    assert.equal(okObs.dialogs.length, 0, "no scenery dialog");
    assert.ok(String(okState.stageClasses || "").includes("live"), "stage is live after recovery");
    await pressEnter();
    await waitFor(async () => inputTexts(await observerState()).length >= 1, "draft sent after recovery", 8000);
    await sleep(500);
    const afterObs = await observerState();
    const sent = inputTexts(afterObs);
    assert.equal(sent.length, 1, "draft sent once after recovery");
    assert.equal(sent[0].text, DRAFT_ERROR, "sent draft exact");
    assert.equal(afterObs.sockets.length, 1, "still one socket");
    assert.equal(afterObs.activeSockets, 1, "still one active socket");
    assert.deepEqual(afterObs.errors, [], "no page errors");
    return {
      variant: mode, category: keyword,
      errorText,
      retryLabel: errState.bootRetryText,
      timing: { errorWaitMs: errorAt - firstRequestAt, retryToOnlineMs: retryAt - retryClickAt },
      draft: DRAFT_ERROR,
      contractRequests: stats.contract_requests,
      bootstrapRequests: stats.bootstrap_requests,
      examplesRequests: stats.examples_requests,
      sockets: afterObs.sockets.length,
      activeSockets: afterObs.activeSockets,
      sent: sent.map((x) => ({ at: x.at, text: x.text, input_id: x.input_id })),
      screenshots: [errShot, okShot],
      errors: afterObs.errors,
      requests: afterObs.fetches.map((f) => ({ path: localPath(f.url), method: f.method, at: f.at, doneAt: f.doneAt, status: f.status, error: f.error })),
    };
  } finally {
    await server.stop();
  }
}

function localWriteRequests(requests) {
  return requests.filter((r) => r.method !== "GET" || r.path.startsWith("/api/") || r.path.startsWith("/ws/"));
}

// ------------------------------------------------------------------ U005
async function caseU005(run, baseDir) {
  const viaError = run === 1;
  const server = await startServer(viaError ? "backend_down" : "normal", baseDir);
  try {
    if (viaError) {
      await cdp.call("Page.navigate", { url: server.origin + "/user" });
      await waitModule();
      await fillInput(DRAFT_PREVIEW);
      const errorText = await waitFor(() => evaluateValue(`(() => {
        const box = document.getElementById('boot-error');
        if (!box || box.hidden) return '';
        return (document.getElementById('boot-error-msg')?.textContent || '').trim();
      })()`), "backend unavailable error", 8000);
      assert.ok(errorText.includes("暂时无法连接"), "backend failure says 暂时无法连接: " + errorText);
      assert.equal(await evaluateValue("document.getElementById('v4-input').value"), DRAFT_PREVIEW, "draft kept on error");
      await clickSelector("#boot-demo");
    } else {
      await cdp.call("Page.navigate", { url: server.origin + "/web/avatar-preview/v4/index.html?live=0&ui=user" });
      await waitModule();
    }
    const bannerText = await waitFor(() => evaluateValue(`(() => {
      const el = document.getElementById('preview-banner');
      if (!el || el.hidden) return '';
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return '';
      return (el.innerText || el.textContent || '').trim();
    })()`), "preview banner", 6000);
    assert.ok(bannerText.includes("本地预览，不会发送消息"), "persistent preview label: " + bannerText);
    await waitFor(() => evaluateValue(`document.querySelectorAll('#preview-example-list li').length >= 3`), "preview examples", 6000);
    if (viaError) await fillInput(DRAFT_PREVIEW);
    else await fillInput("直接进入本地预览的草稿");
    const draft = await evaluateValue("document.getElementById('v4-input').value");
    const previewState = await pageState();
    const previewObs = await observerState();
    const statsBefore = await server.stats();
    const previewShot = await screenshot(`u005-run${run}-preview`);
    assert.equal(previewState.previewBannerVisible, true, "preview banner visible");
    assert.equal(previewState.previewExamplesVisible, true, "examples only in preview and visible");
    assert.ok(previewState.previewExamplesText.includes("有声开场被打断"), "examples titles rendered: " + previewState.previewExamplesText.slice(0, 200));
    assert.ok(String(previewState.stageClasses || "").includes("preview-mode"), "stage marked preview");
    assert.ok(!String(previewState.stageClasses || "").split(/\s+/).includes("live"), "not live");
    assert.equal(previewState.returnHref, "/user", "return link points to real entry");
    assert.ok((previewState.returnText || "").includes("返回真实对话"), "return label");
    const pagePath = localPath(previewState.url);
    const apiRequests = previewObs.fetches.filter((f) => /\/api\/session\/bootstrap|\/api\/voices|\/api\/session\b/.test(f.url));
    assert.deepEqual(apiRequests, [], "preview does not call bootstrap/voice APIs");
    assert.equal(previewObs.sockets.length, 0, "preview opens no WebSocket");
    const nonGet = previewObs.fetches.filter((f) => f.method !== "GET");
    assert.deepEqual(nonGet, [], "preview performs no upload/POST");
    assert.equal(statsBefore.bootstrap_requests, 0, "no bootstrap request");
    assert.equal(statsBefore.requests.filter((r) => r.path.startsWith("/api/") && r.path !== "/api/session/bootstrap").length, 0, "no backend API calls");
    if (!viaError) {
      assert.equal(statsBefore.contract_requests, 0, "explicit live=0 does not request main contract");
      assert.equal(statsBefore.examples_requests, 1, "explicit live=0 only loads examples");
    }
    // Local preview submit must not upload or clear the draft.
    await clickSelector("#v4-send");
    await sleep(350);
    const afterSubmit = await pageState();
    const afterSubmitObs = await observerState();
    assert.equal(afterSubmit.inputValue, draft, "preview submit keeps draft locally");
    assert.equal(afterSubmitObs.sockets.length, 0, "preview submit opens no socket");
    assert.equal(afterSubmitObs.fetches.filter((f) => f.method !== "GET" || /\/api\/session|\/api\/voices/.test(f.url)).length, 0, "preview submit sends nothing");
    // Return to the real entry.
    await server.set({ mode: "normal" });
    await clickSelector("#preview-return");
    await waitFor(async () => {
      const state = await pageState();
      return /live=1/.test(state.url) || /\/user$/.test(new URL(state.url).pathname);
    }, "return to live entry", 10000);
    await waitModule();
    await waitOnline(12000);
    await waitGreeting(12000);
    const liveState = await pageState();
    const liveObs = await observerState();
    const statsAfter = await server.stats();
    const liveShot = await screenshot(`u005-run${run}-returned`);
    assert.equal(liveState.previewBannerVisible, false, "preview banner hidden after return");
    assert.equal(liveState.previewExamplesVisible, false, "examples hidden in live mode");
    assert.ok(String(liveState.stageClasses || "").split(/\s+/).includes("live"), "live mode active");
    assert.ok(liveState.bodyText.includes("背景"), "real entry loaded");
    assert.equal(liveObs.sockets.length, 1, "one live socket after return");
    assert.equal(liveObs.activeSockets, 1, "one active live socket");
    assert.equal(statsAfter.contract_requests - statsBefore.contract_requests, 1, "live entry loads main contract once after returning");
    assert.equal(statsAfter.bootstrap_requests, 1, "live entry bootstraps once");
    assert.equal(statsAfter.examples_requests, statsBefore.examples_requests, "live mode does not request examples");
    assert.deepEqual(liveObs.errors, [], "no page errors");
    return {
      variant: viaError ? "backend_down->boot-demo" : "direct live=0",
      draft,
      bannerText,
      exampleTitlesVisible: previewState.previewExamplesText.split("\n").slice(0, 8),
      previewPath: pagePath,
      previewReturnHref: previewState.returnHref,
      previewRequests: previewObs.fetches.map((f) => ({ path: localPath(f.url), method: f.method, status: f.status, at: f.at, doneAt: f.doneAt })),
      previewSockets: previewObs.sockets.length,
      previewStats: {
        contractRequests: statsBefore.contract_requests,
        bootstrapRequests: statsBefore.bootstrap_requests,
        examplesRequests: statsBefore.examples_requests,
        postOrApiRequests: localWriteRequests(statsBefore.requests).length,
      },
      afterSubmitValue: afterSubmit.inputValue,
      liveUrl: liveState.url,
      liveStats: {
        contractRequests: statsAfter.contract_requests,
        bootstrapRequests: statsAfter.bootstrap_requests,
        examplesRequests: statsAfter.examples_requests,
      },
      liveSockets: liveObs.sockets.length,
      screenshots: [previewShot, liveShot],
      errors: [...previewObs.errors, ...liveObs.errors],
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U007
async function caseU007(run, baseDir) {
  const questions = ["今天有点累，想聊聊。", "最近睡得不太好。", "想说说明天的事。"];
  const question = questions[run - 1];
  const server = await startServer("dialogue_fallback", baseDir);
  try {
    await cdp.call("Page.navigate", { url: server.origin + "/user" });
    await waitModule();
    await waitOnline();
    await waitGreeting();
    const fallbackLabel = await waitFor(() => evaluateValue(`(() => {
      const el = document.getElementById('dialogue-status');
      if (!el) return '';
      const wrap = document.getElementById('capability-chip');
      if (!wrap || wrap.hidden) return '';
      return (el.innerText || el.textContent || '').trim();
    })()`), "fallback capability label", 6000);
    assert.ok(fallbackLabel.includes("当前仅能使用内置回复"), "explicit built-in reply label: " + fallbackLabel);
    const fallbackState = await pageState();
    const fallbackObs = await observerState();
    const snapshotFallback = await evaluateValue("window.__psycheDialogueStatus ? window.__psycheDialogueStatus() : null");
    assert.ok(snapshotFallback, "capability snapshot exposed");
    assert.equal(snapshotFallback.dialogueReady, false, "snapshot dialogueReady false");
    assert.ok(!fallbackState.bodyText.includes("真实对话可用"), "does not claim real dialogue available yet");
    assert.equal(fallbackObs.sockets.length, 1, "single socket in fallback state");
    const fallbackShot = await screenshot(`u007-run${run}-fallback`);
    const greetingTextCount = fallbackObs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length;
    await fillInput(question);
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length > greetingTextCount;
    }, "fallback reply", 12000);
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.some((x) => x.m && x.m.type === "turn.state" && x.m.state === "ready"
        && x.m.reason !== undefined && x.at > (obs.sockets[0]?.openAt || 0));
    }, "fallback turn ready", 12000).catch(() => null);
    await sleep(250);
    const afterQuestionObs = await observerState();
    const afterQuestion = await pageState();
    const fallbackReplyTexts = afterQuestionObs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").map((x) => x.m.text);
    const fallbackReply = fallbackReplyTexts[fallbackReplyTexts.length - 1] || "";
    assert.ok(fallbackReply.length > 0, "fallback turn produced backend text");
    assert.notEqual(fallbackReply, REAL_REPLY, "fallback turn is not the real provider reply");
    assert.ok((afterQuestion.capability || "").includes("当前仅能使用内置回复"), "still marks built-in reply after turn");
    const statsBefore = await server.stats();
    assert.equal(statsBefore.synth.length, 0, "no TTS synthesis for fallback reply");
    assert.equal(afterQuestionObs.wsSent.some((x) => x.m && x.m.type === "session.ready" && x.m.audio_output === true), false, "audio never auto-enabled");
    assert.equal(afterQuestionObs.wsSent.some((x) => x.m && x.m.type === "reply.playback" && x.m.state === "started"), false, "no fake audio playback");
    assert.equal(afterQuestionObs.sockets.length, 1, "still one socket before recovery");
    // Restore real dialogue capability on the fixture and re-check.
    await server.set({ ready: "1" });
    if (run > 1) await clickSelector("#capability-retry");
    const readyLabel = await waitFor(async () => {
      const label = await evaluateValue(`(() => {
        const el = document.getElementById('dialogue-status');
        return el ? (el.innerText || el.textContent || '').trim() : '';
      })()`);
      return label.includes("真实对话可用") ? label : null;
    }, "real dialogue capability", 6000);
    const readyState = await pageState();
    const readyObs = await observerState();
    const snapshotReady = await evaluateValue("window.__psycheDialogueStatus ? window.__psycheDialogueStatus() : null");
    assert.ok(readyLabel.includes("真实对话可用"), "ready label shown only after recovery: " + readyLabel);
    assert.equal(snapshotReady.dialogueReady, true, "snapshot dialogueReady true");
    assert.ok(snapshotReady.history.length >= 2, "capability history tracks transitions");
    assert.equal((readyState.capability || "").includes("当前仅能使用内置回复"), false, "fallback label removed after recovery");
    const readyShot = await screenshot(`u007-run${run}-ready`);
    const beforeSecond = readyObs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length;
    await fillInput("现在呢？");
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.filter((x) => x.m && x.m.type === "reply.text"
        && x.m.text === REAL_REPLY).length >= 1
        && obs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length > beforeSecond;
    }, "real provider reply after recovery", 12000);
    await sleep(250);
    const finalObs = await observerState();
    const finalState = await pageState();
    const statsAfter = await server.stats();
    const realReplyTexts = finalObs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").map((x) => x.m.text);
    assert.equal(realReplyTexts[realReplyTexts.length - 1], REAL_REPLY, "real provider source after recovery");
    assert.ok((finalState.capability || "").includes("真实对话可用"), "still real dialogue available");
    const providerReadyFlags = statsAfter.provider.map((p) => p.dialogue_ready);
    assert.ok(providerReadyFlags.includes(false), "provider saw fallback-only phase");
    assert.ok(providerReadyFlags.includes(true), "provider saw recovered phase");
    assert.equal(finalObs.sockets.length, 1, "single socket across recovery");
    assert.equal(finalObs.activeSockets, 1, "single active socket");
    assert.deepEqual(finalObs.errors, [], "no page errors");
    return {
      variant: run === 1 ? "auto-poll recovery" : "manual retry recovery",
      question,
      fallbackLabel,
      fallbackReply,
      fallbackSnapshot: snapshotFallback,
      readyLabel,
      readySnapshot: {
        dialogueReady: snapshotReady.dialogueReady,
        label: snapshotReady.label,
        history: snapshotReady.history,
        dialogue: snapshotReady.dialogue,
      },
      realReply: REAL_REPLY,
      providerCalls: statsAfter.provider,
      synthCalls: statsAfter.synth.length,
      sockets: finalObs.sockets.length,
      activeSockets: finalObs.activeSockets,
      screenshots: [fallbackShot, readyShot],
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

const RUNNERS = { U001: caseU001, U002: caseU002, U003: caseU003, U004: caseU004, U005: caseU005, U007: caseU007 };

await mkdir(runtimeRoot, { recursive: true });
const tmpBase = await mkdtemp(join(runtimeRoot, "pb-"));
const profile = await mkdtemp(join(runtimeRoot, "pbr-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-gpu", "--disable-extensions", "--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required",
  "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
try {
  const debugPort = await waitFor(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevTools", 15000);
  const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
  cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await setViewport(1600, 900);
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + installObserver + ")()" });
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  for (const name of cases) {
    const runs = PLAN[name];
    assert.ok(RUNNERS[name], "unknown case " + name);
    for (let run = 1; run <= runs; run += 1) {
      try {
        const evidence = await RUNNERS[name](run, tmpBase);
        results.push({ case: name, run, ok: true, evidence });
        console.log(`${name} run ${run}/${runs}: ok`);
      } catch (error) {
        let debug = null;
        try {
          debug = { state: await pageState(), observer: await observerState() };
        } catch (debugError) { debug = { debugError: String(debugError) }; }
        results.push({ case: name, run, ok: false, error: String((error && error.stack) || error), debug });
        console.log(`${name} run ${run}/${runs}: FAIL ${error.message}`);
      }
    }
  }
} catch (error) {
  fatal = String((error && error.stack) || error);
} finally {
  try { cdp?.close(); } catch (error) { /* ignore */ }
  try { browser.kill(); } catch (error) { /* ignore */ }
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) { /* ignore */ }
  await sleep(300);
  await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
const failed = results.filter((r) => !r.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  cases, totalPlanned, total: results.length,
  passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ total: summary.total, planned: totalPlanned, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== totalPlanned) process.exit(1);
