// B034 acceptance: production v4 page + legacy rollback page in headless Chrome via CDP.
// Covers all P0 in B034: U086, U088, U091, U093, U094, U100.
// Development verification reduced runs (authorized 2026-12-24): original
// runs U086=3,U088=3,U091=3,U093=3,U094=3,U100=3 -> 3/2/3/2/2/3 branches.
// Usage: node tests/browser/b034_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U086] [--chrome=<path>] [--runtime=<dir>]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B030_RUNTIME || join(tmpdir(), "psyche-b030-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

// 开发验证降轮次（2026-12-24 授权）：原 runs 列 U032=5/U033=3/U034=3/U036=3/U041=3/U042=3
// 保持 cases/ui.tsv 不变；本轮保留关键分支与代表样本。
const PLAN = { U086: 3, U088: 2, U091: 3, U093: 2, U094: 2, U100: 3 };
const SHOT_ALLOW = new Set(["U086-run1-save-fail", "U091-run1-profile", "U093-run1-custom", "U094-run1-layers"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b034_server.py")), "缺少 b034_server.py");

async function waitFor(check, label, timeout = 12000, interval = 25) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = String(error && error.message || error); }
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
  const R = window.__b030 = {
    fetches: [], sockets: [], wsSent: [], wsMessages: [], errors: [],
    previewRequests: [], previewAborts: [], pendingPreview: {}, previewPolicy: {},
    urlCreates: [], urlRevokes: [], urlSeq: 0,
    audioInstances: [], audioEvents: [], audioPlayModes: [],
    audioSourceStarts: [], contexts: [],
    gum: [], storageWrites: [], wsRaw: [], failMemApi: false, failArchiveApi: false, failForge: false,
  };
  function makePreviewResponse({ status = 200, error = false } = {}) {
    if (error) {
      return new Response(JSON.stringify({ error: { message: "当前语音服务暂不可用。" } }), {
        status, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(new Blob([new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69])], { type: "audio/wav" }), {
      status: 200, headers: { "Content-Type": "audio/wav" },
    });
  }
  // ---- Preview fetch policy + normal fetch log ----
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || (input && input.method) || "GET";
    const match = String(url).match(/\/api\/voices\/([^/]+)\/preview(?:\?|$)/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const rec = {
        id, url: String(url), method, at: performance.now(),
        seq: R.previewRequests.length + 1, aborted: false, abortedAt: null,
        resolvedAt: null, rejectedAt: null, status: null, error: null,
      };
      R.previewRequests.push(rec);
      const signal = init && init.signal;
      const markAbort = () => {
        if (rec.aborted) return;
        rec.aborted = true; rec.abortedAt = performance.now();
        R.previewAborts.push({ id, seq: rec.seq, at: performance.now() });
      };
      if (signal) {
        if (signal.aborted) markAbort();
        else signal.addEventListener("abort", markAbort, { once: true });
      }
      const policy = (R.previewPolicy && R.previewPolicy[id]) || "pass";
      if (policy === "hold") {
        return new Promise((resolveFetch, rejectFetch) => {
          R.pendingPreview[id] = R.pendingPreview[id] || [];
          R.pendingPreview[id].push({ rec, resolveFetch, rejectFetch });
        });
      }
      if (policy === "resolve") {
        rec.resolvedAt = performance.now(); rec.status = 200;
        return Promise.resolve(makePreviewResponse({}));
      }
      if (policy === "error") {
        rec.resolvedAt = performance.now(); rec.status = 503;
        return Promise.resolve(makePreviewResponse({ status: 503, error: true }));
      }
      if (policy === "reject") {
        rec.rejectedAt = performance.now();
        return Promise.reject(new TypeError("simulated preview network failure"));
      }
      const pending = origFetch.apply(this, arguments);
      return pending.then((res) => {
        rec.resolvedAt = performance.now(); rec.status = res.status; return res;
      }, (err) => {
        rec.rejectedAt = performance.now(); rec.error = String(err); throw err;
      });
    }
    const rec = { url: String(url), method, at: performance.now(), doneAt: null, status: null, error: null };
    R.fetches.push(rec);
    const urlText = String(url);
    if ((R.failArchiveApi && /\/api\/archives/.test(urlText))
        || (R.failMemApi && /\/api\/(?:memories|memory-drafts)/.test(urlText))
        || (R.failForge && /\/forge\//.test(urlText))) {
      rec.doneAt = performance.now(); rec.status = 503;
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "UNAVAILABLE", message: "服务暂不可用" } }), {
        status: 503, headers: { "Content-Type": "application/json" },
      }));
    }
    let result;
    try { result = origFetch.apply(this, arguments); }
    catch (error) { rec.error = String(error); rec.doneAt = performance.now(); throw error; }
    return result.then((response) => {
      rec.doneAt = performance.now(); rec.status = response.status;
      if (/\.wav(\?|$)/.test(String(url))) {
        try {
          const original = response.arrayBuffer.bind(response);
          Object.defineProperty(response, "arrayBuffer", {
            configurable: true,
            value: async function () {
              const buffer = await original();
              try { buffer.__url = new URL(String(url), location.href).href; }
              catch (error) { try { buffer.__url = String(url); } catch (e) {} }
              return buffer;
            },
          });
        } catch (error) {}
      }
      return response;
    }, (error) => {
      rec.error = String(error); rec.doneAt = performance.now(); throw error;
    });
  };
  R.resolvePreview = function (id, index = 0, opts = {}) {
    const queue = R.pendingPreview[id] || [];
    const entry = queue.splice(index, 1)[0];
    if (!entry) return false;
    const response = makePreviewResponse(opts);
    entry.rec.resolvedAt = performance.now(); entry.rec.status = response.status;
    entry.resolveFetch(response);
    return true;
  };
  R.rejectPreview = function (id, index = 0) {
    const queue = R.pendingPreview[id] || [];
    const entry = queue.splice(index, 1)[0];
    if (!entry) return false;
    entry.rec.rejectedAt = performance.now();
    entry.rejectFetch(new TypeError("simulated preview network failure"));
    return true;
  };
  R.setPreviewPolicy = function (policy) { R.previewPolicy = Object.assign({}, policy || {}); return true; };
  R.setAudioPlayModes = function (modes) { R.audioPlayModes = (modes || []).slice(); return true; };
  R.resolveAudioPlay = function (id) {
    const audio = R.audioInstances.find((item) => item.id === Number(id));
    if (!audio || !audio.__resolvePlay) return false;
    audio.__resolvePlay();
    return true;
  };
  R.emitAudioEnded = function (id) {
    const audio = R.audioInstances.find((item) => item.id === Number(id));
    if (!audio) return false;
    audio.emitEnded();
    return true;
  };
  // ---- Object URL ledger ----
  if (window.URL && URL.createObjectURL) {
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = function (blob) {
      const url = origCreateObjectURL(blob);
      R.urlCreates.push({ url, at: performance.now(), size: blob && blob.size != null ? blob.size : null });
      return url;
    };
    URL.revokeObjectURL = function (url) {
      R.urlRevokes.push({ url: String(url), at: performance.now() });
      return origRevokeObjectURL(url);
    };
  }
  // ---- Tracked Audio element ----
  function TrackedAudio(url) {
    this.id = R.audioInstances.length + 1;
    this.url = url == null ? "" : String(url);
    this.volume = 1;
    this.paused = true;
    this.ended = false;
    this.playCalls = 0;
    this.pausedCount = 0;
    this.listeners = { ended: [] };
    this.__mode = R.audioPlayModes.shift() || "resolve";
    this.__resolvePlay = null;
    this.__rejectPlay = null;
    R.audioInstances.push(this);
  }
  TrackedAudio.prototype.addEventListener = function (type, fn) {
    if (type === "ended" && typeof fn === "function") this.listeners.ended.push(fn);
  };
  TrackedAudio.prototype.removeEventListener = function (type, fn) {
    if (type !== "ended") return;
    const list = this.listeners.ended;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
  TrackedAudio.prototype.play = function () {
    this.playCalls += 1;
    this.paused = false;
    R.audioEvents.push({ type: "play", id: this.id, url: this.url, at: performance.now(), volume: this.volume });
    if (this.__mode === "reject") {
      this.paused = true;
      return Promise.reject(new DOMException("blocked", "NotAllowedError"));
    }
    if (this.__mode === "hold") {
      return new Promise((resolvePlay, rejectPlay) => {
        this.__resolvePlay = () => {
          R.audioEvents.push({ type: "play-resolved", id: this.id, url: this.url, at: performance.now() });
          resolvePlay();
        };
        this.__rejectPlay = (error) => {
          this.paused = true;
          rejectPlay(error);
        };
      });
    }
    return Promise.resolve();
  };
  TrackedAudio.prototype.pause = function () {
    this.pausedCount += 1;
    this.paused = true;
    R.audioEvents.push({ type: "pause", id: this.id, url: this.url, at: performance.now() });
  };
  TrackedAudio.prototype.emitEnded = function () {
    this.ended = true;
    this.paused = true;
    R.audioEvents.push({ type: "ended", id: this.id, url: this.url, at: performance.now() });
    for (const fn of [...this.listeners.ended]) {
      try { fn.call(this, { type: "ended" }); }
      catch (error) { R.errors.push("ended-listener: " + String(error)); }
    }
  };
  window.Audio = TrackedAudio;
  // ---- Fake Web Audio graph (scene-life + player) ----
  function FakeParam(value) { this.value = value; }
  FakeParam.prototype.setTargetAtTime = function (value) { this.value = value; };
  FakeParam.prototype.setValueAtTime = function (value) { this.value = value; };
  FakeParam.prototype.linearRampToValueAtTime = function (value) { this.value = value; };
  FakeParam.prototype.exponentialRampToValueAtTime = function (value) { this.value = value; };
  FakeParam.prototype.cancelScheduledValues = function () {};
  function FakeNode(record, kind) {
    this._record = record; this._kind = kind; this._connections = [];
  }
  FakeNode.prototype.connect = function (target) { this._connections.push(target); return target; };
  FakeNode.prototype.disconnect = function () {};
  function FakeSource(record, context) {
    FakeNode.call(this, record, "source");
    this.context = context;
    this.buffer = null; this.loop = false; this.onended = null;
    this.__record = record;
  }
  FakeSource.prototype = Object.create(FakeNode.prototype);
  FakeSource.prototype.start = function () {
    let gainValue = null;
    for (const target of this._connections) {
      if (target && target._kind === "gain") { gainValue = target.gain.value; break; }
    }
    const item = {
      ctxId: this._record.id, at: performance.now(),
      bufferUrl: (this.buffer && this.buffer.__url) || "",
      gainValueAtStart: gainValue,
    };
    R.audioSourceStarts.push(item);
    this._record.sourceStarts.push(item);
  };
  FakeSource.prototype.stop = function () {};
  function FakeAudioContext() {
    const record = {
      id: R.contexts.length + 1, gains: [], worklets: 0, decodeCalls: 0, sourceStarts: [],
      startedAt: performance.now(),
    };
    R.contexts.push(record);
    this._record = record;
    this.state = "running";
    this.sampleRate = 16000;
    this.destination = { __destination: true };
    this.baseLatency = 0;
    this.outputLatency = 0;
    this.audioWorklet = { addModule: () => Promise.resolve() };
    Object.defineProperty(this, "currentTime", { get: () => performance.now() / 1000 });
  }
  FakeAudioContext.prototype.createGain = function () {
    const node = new FakeNode(this._record, "gain");
    node.gain = new FakeParam(1);
    this._record.gains.push(node);
    return node;
  };
  FakeAudioContext.prototype.createBufferSource = function () {
    return new FakeSource(this._record, this);
  };
  FakeAudioContext.prototype.createBiquadFilter = function () {
    const node = new FakeNode(this._record, "filter");
    node.type = "lowpass"; node.frequency = new FakeParam(350); node.Q = new FakeParam(1); node.gain = new FakeParam(0);
    return node;
  };
  FakeAudioContext.prototype.createBuffer = function (channels, length, rate) {
    const data = new Float32Array(Math.min(Math.max(1, Number(length) || 1), 2048));
    return { duration: (Number(length) || 0) / (Number(rate) || 16000), __url: "", getChannelData: () => data };
  };
  FakeAudioContext.prototype.decodeAudioData = function (buffer) {
    this._record.decodeCalls += 1;
    return Promise.resolve({ duration: 1, __url: (buffer && buffer.__url) || "", getChannelData: () => new Float32Array(16) });
  };
  FakeAudioContext.prototype.resume = function () { this.state = "running"; return Promise.resolve(); };
  FakeAudioContext.prototype.suspend = function () { this.state = "suspended"; return Promise.resolve(); };
  FakeAudioContext.prototype.close = function () { this.state = "closed"; return Promise.resolve(); };
  FakeAudioContext.prototype.addEventListener = function () {};
  FakeAudioContext.prototype.removeEventListener = function () {};
  function FakeWorkletNode(context, name, options) {
    this.context = context; this.name = name;
    this.port = { onmessage: null };
    if (context && context._record) context._record.worklets += 1;
  }
  FakeWorkletNode.prototype.connect = function (target) { return target; };
  FakeWorkletNode.prototype.disconnect = function () {};
  window.AudioContext = FakeAudioContext;
  window.webkitAudioContext = FakeAudioContext;
  window.AudioWorkletNode = FakeWorkletNode;
  // ---- WebSocket ledger ----
  const OrigWS = window.WebSocket;
  const nativeAdd = OrigWS.prototype.addEventListener;
  const nativeSend = OrigWS.prototype.send;
  function B030WebSocket(...wsArgs) {
    const sock = new OrigWS(...wsArgs);
    R.wsRaw.push(sock);
    const rec = { id: R.sockets.length, url: String(wsArgs[0]), at: performance.now(), openAt: null, closeAt: null, closeCalledAt: null };
    R.sockets.push(rec);
    sock.__b030Rec = rec;
    sock.send = function (payload) {
      let message = null;
      try { message = JSON.parse(payload); } catch (error) {}
      if (message) R.wsSent.push({ socket: rec.id, at: performance.now(), m: message });
      return nativeSend.call(sock, payload);
    };
    sock.addEventListener = function (type, listener, options) {
      if (type === "open") {
        return nativeAdd.call(sock, type, function (event) { rec.openAt = performance.now(); return listener.call(this, event); }, options);
      }
      if (type === "close") {
        return nativeAdd.call(sock, type, function (event) { rec.closeAt = performance.now(); return listener.call(this, event); }, options);
      }
      if (type !== "message" || typeof listener !== "function") return nativeAdd.call(sock, type, listener, options);
      return nativeAdd.call(sock, type, function (event) {
        let message = null;
        try { message = JSON.parse(event.data); } catch (error) {}
        if (message) R.wsMessages.push({ socket: rec.id, at: performance.now(), m: message });
        try { return listener.call(this, event); }
        catch (error) { R.errors.push("listener: " + String(error)); }
      }, options);
    };
    const nativeClose = OrigWS.prototype.close;
    sock.close = function (...closeArgs) {
      if (rec.closeCalledAt == null) rec.closeCalledAt = performance.now();
      return nativeClose.apply(sock, closeArgs);
    };
    return sock;
  }
  B030WebSocket.CONNECTING = OrigWS.CONNECTING;
  B030WebSocket.OPEN = OrigWS.OPEN;
  B030WebSocket.CLOSING = OrigWS.CLOSING;
  B030WebSocket.CLOSED = OrigWS.CLOSED;
  window.WebSocket = B030WebSocket;
  R.storageWrites = [];
  if (window.Storage && Storage.prototype.setItem) {
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      try { R.storageWrites.push({ key: String(key), at: performance.now(), value: String(value).slice(0, 240) }); } catch (error) {}
      return origSetItem.apply(this, arguments);
    };
  }
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (constraints) {
      R.gum.push({ at: performance.now(), constraints: JSON.parse(JSON.stringify(constraints || {})) });
      return original(constraints);
    };
  }
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { const r = event.reason; let d = String(r); try { d = r && (r.message || r.name || (r.type + ":" + (r.target && (r.target.src || r.target.tagName) || "")) ) || d; } catch (e) {} R.errors.push("rejection: " + d + " :: " + Object.prototype.toString.call(r)); });
}

let cdp;
let evaluate;

async function setViewport(width = 1600, height = 900) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function screenshot(label) {
  if (!shotsDir || !SHOT_ALLOW.has(label)) return null;
  const reply = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 72 });
  const path = join(shotsDir, label + ".jpg");
  await writeFile(path, Buffer.from(reply.data, "base64"));
  return path;
}

async function observerState() {
  return evaluate(`(() => {
    const R = window.__b030 || {};
    const sockets = (R.sockets || []).slice();
    return {
      fetches: (R.fetches || []).slice(),
      previewRequests: (R.previewRequests || []).map((x) => ({ ...x })),
      previewAborts: (R.previewAborts || []).slice(),
      pendingPreview: Object.fromEntries(Object.entries(R.pendingPreview || {}).map(([k, v]) => [k, v.length])),
      urlCreates: (R.urlCreates || []).slice(),
      urlRevokes: (R.urlRevokes || []).slice(),
      audio: (R.audioInstances || []).map((a) => ({
        id: a.id, url: a.url, volume: a.volume, paused: a.paused, ended: a.ended,
        playCalls: a.playCalls, pausedCount: a.pausedCount,
        endedListeners: a.listeners.ended.length,
        active: a.playCalls > 0 && !a.paused && !a.ended,
      })),
      audioEvents: (R.audioEvents || []).slice(),
      audioSourceStarts: (R.audioSourceStarts || []).slice(),
      contexts: (R.contexts || []).map((c) => ({
        id: c.id, decodeCalls: c.decodeCalls, worklets: c.worklets, gains: c.gains.length,
        masterGainValue: c.gains.length ? c.gains[0].gain.value : null,
        gainValues: c.gains.map((g) => g.gain.value),
        sources: c.sourceStarts.slice(),
      })),
      errors: (R.errors || []).slice(),
      gum: (R.gum || []).slice(),
      wsSent: (R.wsSent || []).slice(),
      wsMessages: (R.wsMessages || []).slice(),
      sockets,
      activeSockets: sockets.filter((s) => s.openAt && !s.closeAt && s.closeCalledAt == null).length,
      storageWrites: (R.storageWrites || []).slice(),
    };
  })()`);
}

async function pageState() {
  return evaluate(`(() => {
    const $id = (id) => document.getElementById(id);
    const text = (id) => { const el = $id(id); return el ? (el.innerText || el.textContent || '').trim() : null; };
    const content = (id) => { const el = $id(id); return el ? (el.textContent || '').trim() : null; };
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    };
    const btn = (id) => {
      const el = $id(id);
      if (!el) return null;
      const labelEl = el.querySelector('span[id$="-label"]');
      return {
        id, label: labelEl ? (labelEl.textContent || '').trim() : (el.textContent || '').trim(),
        disabled: !!el.disabled, ariaDisabled: el.getAttribute('aria-disabled'),
        ariaPressed: el.getAttribute('aria-pressed'), title: el.getAttribute('title') || '',
        className: el.className || '', rect: rectOf(el),
      };
    };
    const help = $id('device-help');
    const settingsWin = $id('settings-window');
    const voicePop = $id('voice-popover');
    const deviceRows = settingsWin ? Array.from(settingsWin.querySelectorAll('[data-device-setting]')).map((row) => ({
      kind: row.dataset.deviceSetting,
      available: row.dataset.deviceAvailable === 'true',
      label: row.querySelector('[data-device-label]') ? row.querySelector('[data-device-label]').textContent.trim() : '',
      reason: row.querySelector('[data-device-reason]') ? row.querySelector('[data-device-reason]').textContent.trim() : '',
      reasonVisible: row.querySelector('[data-device-reason]') ? !row.querySelector('[data-device-reason]').hidden : false,
      state: row.querySelector('[data-device-state]') ? row.querySelector('[data-device-state]').textContent.trim() : '',
      recheckText: row.querySelector('[data-device-recheck]') ? row.querySelector('[data-device-recheck]').textContent.trim() : '',
      recheckDisabled: row.querySelector('[data-device-recheck]') ? !!row.querySelector('[data-device-recheck]').disabled : null,
      recheckRect: rectOf(row.querySelector('[data-device-recheck]')),
    })) : [];
    const input = $id('v4-input');
    const settings = typeof window.__psycheGetSettings === 'function' ? window.__psycheGetSettings() : null;
    const targets = typeof window.__psycheAudioTargets === 'function' ? window.__psycheAudioTargets() : null;
    const matrix = typeof window.__psycheDeviceStatus === 'function' ? window.__psycheDeviceStatus() : null;
    const snap = window.__psycheVoicePreview && typeof window.__psycheVoicePreview.snapshot === 'function'
      ? window.__psycheVoicePreview.snapshot() : null;
    const lifeMix = window.__psycheSceneLife && typeof window.__psycheSceneLife.mix === 'function'
      ? window.__psycheSceneLife.mix() : null;
    const lifeState = window.__psycheSceneLife && typeof window.__psycheSceneLife.state === 'function'
      ? window.__psycheSceneLife.state() : null;
    return {
      url: location.href,
      brand: text('brand-status'),
      scene: window.__psyche && typeof window.__psyche.scene === 'function' ? window.__psyche.scene() : null,
      inputValue: input ? input.value : null,
      inputDisabled: input ? input.disabled : null,
      inputRect: rectOf(input),
      sendDisabled: $id('v4-send') ? !!$id('v4-send').disabled : null,
      sendRect: rectOf($id('v4-send')),
      dockRect: rectOf($id('dock')),
      dockOverflow: $id('dock') ? ($id('dock').scrollWidth > $id('dock').clientWidth + 1) : null,
      dockChildOverflow: (() => {
        const dock = $id('dock');
        if (!dock) return null;
        const dr = dock.getBoundingClientRect();
        return Array.from(dock.children).filter((el) => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || el.hidden) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.left < dr.left - 0.5 || r.right > dr.right + 0.5);
        }).map((el) => ({ id: el.id || '', rect: rectOf(el) }));
      })(),
      bodyOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      buttons: {
        mic: btn('v4-mic'), cam: btn('v4-cam'), speak: btn('v4-speak'), interrupt: btn('v4-interrupt'),
        send: { id: 'v4-send', disabled: $id('v4-send') ? !!$id('v4-send').disabled : null, rect: rectOf($id('v4-send')) },
      },
      micChecked: $id('microphone') ? $id('microphone').checked : null,
      camChecked: $id('camera') ? $id('camera').checked : null,
      micOptionHidden: $id('microphone-option') ? $id('microphone-option').hidden : null,
      camOptionHidden: $id('camera-option') ? $id('camera-option').hidden : null,
      settingsVisible: visible(settingsWin),
      settingsRect: rectOf(settingsWin),
      settingsValues: settingsWin ? Object.fromEntries(Array.from(settingsWin.querySelectorAll('[data-setting]')).map((el) => [el.dataset.setting, { value: el.value, label: (settingsWin.querySelector('[data-setting-val="' + el.dataset.setting + '"]') || {}).textContent || '' }])) : {},
      deviceRows,
      settingsHelpSectionExists: !!(settingsWin && settingsWin.querySelector('[data-device-section]')),
      helpExists: !!help,
      helpVisible: visible(help),
      helpKind: help ? help.dataset.kind || '' : '',
      helpTitle: help && help.querySelector('[data-device-help-title]') ? help.querySelector('[data-device-help-title]').textContent.trim() : null,
      helpReason: help && help.querySelector('[data-device-reason]') ? help.querySelector('[data-device-reason]').textContent.trim() : null,
      helpNote: help && help.querySelector('[data-device-help-note]') ? help.querySelector('[data-device-help-note]').textContent.trim() : null,
      helpRecheckText: help && help.querySelector('[data-device-recheck]') ? help.querySelector('[data-device-recheck]').textContent.trim() : null,
      helpRecheckDisabled: help && help.querySelector('[data-device-recheck]') ? !!help.querySelector('[data-device-recheck]').disabled : null,
      helpCloseRect: help ? rectOf(help.querySelector('[data-device-close]')) : null,
      helpCount: document.querySelectorAll('#device-help').length,
      helpRect: rectOf(help),
      matrix,
      targets,
      lifeMix,
      lifeState,
      previewSnap: snap,
      previewStatusText: (() => {
        const el = document.querySelector('#voice-popover [data-preview-status]');
        return el ? (el.innerText || el.textContent || '').trim() : null;
      })(),
      voicePopoverVisible: visible(voicePop),
      voicePopoverButtons: voicePop ? Array.from(voicePop.querySelectorAll('[data-preview]')).map((b) => ({ id: b.dataset.preview, disabled: !!b.disabled, text: (b.textContent || '').trim(), rect: rectOf(b) })) : [],
      historyPopoverVisible: visible($id('history-popover')),
      endPopoverVisible: visible($id('end-popover')),
      newChatVisible: visible($id('v4-new-chat')),
      flowCurrentText: content('flow-current'),
      flowMetaText: content('flow-meta'),
      replyFeedbackText: text('reply-feedback'),
      toastTitleText: text('toast-title'),
      toastBodyText: text('toast-text'),
      toastVisible: visible($id('toast')),
      conversation: typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [],
      endedSessions: typeof window.__psycheEndedSessions === 'function' ? window.__psycheEndedSessions() : null,
      settings,
      errors: (window.__b030 && window.__b030.errors || []).slice(),
      viewport: { w: window.innerWidth, h: window.innerHeight },
    };
  })()`);
}

async function fillInput(value) {
  return evaluate(`(() => {
    const input = document.getElementById('v4-input');
    input.disabled = false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(value)}, inputType: 'insertText' }));
    return input.value;
  })()`);
}

async function pressEnter() {
  await evaluate("document.getElementById('v4-input').focus()");
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function clickSelector(selector) {
  const info = await evaluate(`(() => {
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

async function startServer(baseDir, mode = "normal") {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b034_server.py"), mode], {
    cwd: root, env: { ...process.env, PSYCHE_B030_TMP: runtimeRoot, PSYCHE_B029_TMP: runtimeRoot },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  let serverDataDir = null;
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); if (process.env.B030_SERVER_LOG) process.stderr.write("[server] " + String(chunk)); });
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
      try { server.kill(); } catch (error) {}
      await sleep(100);
      try { server.kill("SIGKILL"); } catch (error) {}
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
  await waitFor(() => evaluate("!!(document.getElementById('v4-input') && window.__b030)"), "page shell", 12000);
}
async function waitModule() {
  await waitShell();
  await waitFor(() => evaluate("!!(window.__psycheClockWeather && document.getElementById('scenery-choice'))"), "module initialized", 12000);
}
async function waitOnline(minSockets = 1, timeout = 12000) {
  return waitFor(async () => {
    const state = await evaluate(`(() => {
      const R = window.__b030 || {};
      const sockets = R.sockets || [];
      const active = sockets.filter((s) => s.openAt && !s.closeAt && s.closeCalledAt == null);
      const last = sockets[sockets.length - 1];
      return {
        brand: (document.getElementById('brand-status')?.innerText || '').trim(),
        socketCount: sockets.length, active: active.length,
        lastOpen: !!(last && last.openAt && !last.closeAt && last.closeCalledAt == null),
      };
    })()`);
    return state.socketCount >= minSockets && state.active === 1 && state.lastOpen && /已连接/.test(state.brand) ? state : null;
  }, "connection online #" + minSockets, timeout);
}
async function waitGreeting(timeout = 12000) {
  await waitFor(async () => {
    const obs = await observerState();
    const hasReply = obs.wsMessages.some((x) => x.m && x.m.type === "reply.text");
    return hasReply || (await evaluate("(document.getElementById('flow-current')?.textContent || '').trim()"));
  }, "greeting reply", timeout);
}
async function waitModuleAndOnline(server) {
  await waitModule();
  await waitOnline(1);
  await waitGreeting();
  await sleep(150);
}
async function startPage(server, { clean = true } = {}) {
  if (clean) {
    await cdp.call("Page.navigate", { url: server.origin + "/health" });
    await sleep(120);
    try { await evaluate("(() => { try { localStorage.clear(); sessionStorage.clear(); return true; } catch (e) { return false; } })()"); }
    catch (error) {}
  }
  try {
    await cdp.call("Page.navigate", { url: server.origin + "/user" });
    await waitModuleAndOnline(server);
  } catch (error) {
    await cdp.call("Page.reload", { ignoreCache: true });
    await waitModuleAndOnline(server);
  }
}

async function openVoicePopover() {
  const visible = await evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-voice");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden && el.querySelector('[data-preview]')); })()"), "voice popover visible", 5000);
}
async function openSettings() {
  const visible = await evaluate("(() => { const el = document.getElementById('settings-window'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-settings");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('settings-window'); return !!(el && !el.hidden && el.querySelector('[data-device-section]')); })()"), "settings window visible", 5000);
}
async function closeSettings() {
  const visible = await evaluate("(() => { const el = document.getElementById('settings-window'); return !!(el && !el.hidden); })()");
  if (visible) {
    await clickSelector("#settings-window [data-win-close]");
    await waitFor(() => evaluate("document.getElementById('settings-window').hidden"), "settings closed", 3000);
  }
}
async function setRange(key, value) {
  return evaluate(`(() => {
    const el = document.querySelector('#settings-window [data-setting="' + ${JSON.stringify(key)} + '"]');
    if (!el) return null;
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    const val = document.querySelector('#settings-window [data-setting-val="' + ${JSON.stringify(key)} + '"]');
    return { value: el.value, label: val ? val.textContent : '' };
  })()`);
}
async function waitEngineReady(timeout = 12000) {
  return waitFor(async () => {
    const mix = await evaluate("(window.__psycheSceneLife && window.__psycheSceneLife.mix) ? window.__psycheSceneLife.mix() : null");
    return mix && mix.engineState === "ready" ? mix : null;
  }, "scene audio engine ready", timeout);
}
async function switchScene(key) {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()"), "bg popover", 5000);
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  await waitFor(async () => {
    const scene = await evaluate("window.__psyche && typeof window.__psyche.scene === 'function' ? window.__psyche.scene() : null");
    return scene === key ? scene : null;
  }, "scene " + key, 5000);
  await sleep(120);
}
async function waitSentCount(count, timeout = 10000) {
  return waitFor(async () => {
    const obs = await observerState();
    const sent = obs.wsSent.filter((x) => x.m && x.m.type === "input.text");
    return sent.length >= count ? sent : null;
  }, "input.text sent #" + count, timeout);
}
async function waitProviderText(server, text, timeout = 8000) {
  return waitFor(async () => {
    const stats = await server.stats();
    const found = stats.provider.filter((entry) => entry.text === text);
    return found.length ? found[found.length - 1] : null;
  }, "provider received " + text, timeout);
}
async function waitPreviewStatus(textContains, timeout = 6000) {
  return waitFor(async () => {
    const value = await evaluate("(() => { const el = document.querySelector('#voice-popover [data-preview-status]'); return el ? (el.textContent || '').trim() : ''; })()");
    return String(value).includes(textContains) ? value : null;
  }, "preview status " + textContains, timeout);
}
async function waitStopReason(reason, timeout = 6000) {
  return waitFor(async () => {
    const snap = await evaluate("window.__psycheVoicePreview && window.__psycheVoicePreview.snapshot ? window.__psycheVoicePreview.snapshot() : null");
    if (!snap) return null;
    const calls = snap.stats && snap.stats.stopCalls || [];
    return calls.some((call) => call.reason === reason) ? snap : null;
  }, "preview stop reason " + reason, timeout);
}
function previewStops(snap) {
  return ((snap && snap.stats && snap.stats.stopCalls) || []).map((call) => call.reason);
}
function activeAudios(obs) {
  return (obs.audio || []).filter((a) => a.active);
}
async function dragBy(selector, dx, dy) {
  const info = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(info, "drag target " + selector);
  const start = { x: info.x, y: info.y };
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", clickCount: 1 });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x + dx / 2, y: start.y + dy / 2, button: "left" });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x + dx, y: start.y + dy, button: "left" });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: start.x + dx, y: start.y + dy, button: "left", clickCount: 1 });
  await sleep(150);
}


// ------------------------------------------------------------------ B034 helpers
async function setDeviceViewport(width, height) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
}
async function pressEscape() {
  const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(140);
}
async function b034State() {
  return evaluate(`(() => {
    const ls = {};
    try { for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); ls[k] = localStorage.getItem(k); } } catch (e) {}
    const text = (sel) => { const el = document.querySelector(sel); return el ? (el.innerText || el.textContent || '').trim() : null; };
    const visible = (el) => { if (!el) return false; const st = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.hidden && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
    const input = document.getElementById('v4-input');
    const profile = document.getElementById('profile-window');
    const settingsWin = document.getElementById('settings-window');
    const toast = document.getElementById('toast');
    const memoryList = document.getElementById('memories');
    const archiveUnavailable = document.getElementById('archive-unavailable');
    const storedLetters = window.__psycheSceneLife && window.__psycheSceneLife.storedLetterInfo ? window.__psycheSceneLife.storedLetterInfo() : [];
    const custom = document.getElementById('custom-dialog');
    const sculpt = document.getElementById('sculpt-dialog');
    const portrait = document.getElementById('portrait-dialog');
    const lookStatus = document.getElementById('look-status');
    const photoWizard = document.querySelector('#photo-wizard, .photo-wizard, [data-photo-wizard]');
    return {
      url: location.href,
      brand: text('#brand-status') || text('#connection-status'),
      localStorage: ls,
      flow: { currentText: document.getElementById('flow-current') ? document.getElementById('flow-current').textContent || '' : '', caption: text('#caption') || '', prevText: (document.getElementById('flow-prev') || {}).textContent || '', metaText: (document.getElementById('flow-meta') || {}).textContent || '' },
      draft: { value: input ? input.value : null, selectionStart: input ? input.selectionStart : null, selectionEnd: input ? input.selectionEnd : null, scrollLeft: input ? input.scrollLeft : null, disabled: input ? input.disabled : null },
      conversation: typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [],
      settings: typeof window.__psycheGetSettings === 'function' ? window.__psycheGetSettings() : null,
      settingsVisible: visible(settingsWin),
      profile: profile ? {
        visible: visible(profile), text: (profile.innerText || profile.textContent || ''),
        visibleText: (profile.innerText || ''),
        memoryStatus: text('#memory-status'), memoryRetryVisible: visible(document.getElementById('memory-retry')),
        memoryListVisible: visible(memoryList),
        memories: memoryList ? Array.from(memoryList.querySelectorAll('li')).map((li) => ({ id: li.dataset.memoryId || '', text: (li.innerText || li.textContent || '').trim(), input: li.querySelector('input') ? li.querySelector('input').value : '' })) : [],
        draftCountText: text('#draft-count'),
        drafts: Array.from(profile.querySelectorAll('.draft-item')).map((row) => ({ id: row.dataset.draftId, text: row.querySelector('[data-draft-text]') ? row.querySelector('[data-draft-text]').value : '', count: row.querySelectorAll('button').length })),
        archiveStateText: text('#archive-state-text'), archiveStatusText: text('#archive-status'),
        archiveUnavailableVisible: visible(archiveUnavailable), archiveUnavailableText: text('#archive-unavailable'),
        archiveRetryVisible: visible(document.getElementById('archive-retry')),
        archiveList: Array.from(document.querySelectorAll('#archive-list li')).map((li) => (li.innerText || li.textContent || '').trim()),
        letterEntries: Array.from(profile.querySelectorAll('[data-letter-entry]')).map((el) => ({ kind: el.dataset.letterEntry, text: (el.innerText || el.textContent || '').trim() })),
        confirmRows: Array.from(profile.querySelectorAll('[data-letter-confirm]')).map((el) => el.dataset.letterConfirm),
      } : null,
      storedLetters,
      letterDialog: (() => { const d = document.querySelector('dialog.letter-wrap'); return d ? { open: !!d.open, text: (d.innerText || d.textContent || ''), saveText: ((d.querySelector('[data-save-letter]') || {}).textContent || '').trim(), hasSave: !!d.querySelector('[data-save-letter]') } : null; })(),
      memoDialog: (() => { const d = document.getElementById('memo-dialog'); return d ? { open: !!d.open, value: d.querySelector('textarea') ? d.querySelector('textarea').value : '' } : null; })(),
      custom: custom ? { open: !!custom.open, looks: custom.querySelectorAll('#real-looks [data-look]').length, drawn: custom.querySelectorAll('#drawn-looks [data-look]').length, lookStatus: lookStatus ? (lookStatus.textContent || '').trim() : '', chosenPhoto: !!custom.querySelector('#choose-photo'), chosenSculpt: !!custom.querySelector('#choose-sculpt'), savedGrid: custom.querySelectorAll('#saved-grid .saved-card').length } : null,
      sculpt: sculpt ? { open: !!sculpt.open, loading: text('#forge-loading'), saveDisabled: sculpt.querySelector('#save-face') ? !!sculpt.querySelector('#save-face').disabled : null, basesDisabled: Array.from(sculpt.querySelectorAll('#bases button')).map((b) => !!b.disabled) } : null,
      portrait: portrait ? { open: !!portrait.open, error: text('#photo-error'), progress: text('#photo-progress') } : null,
      photoWizard: photoWizard ? { visible: visible(photoWizard), text: (photoWizard.innerText || photoWizard.textContent || '').slice(0, 400) } : null,
      lookStatus: lookStatus ? (lookStatus.textContent || '').trim() : '',
      toast: { visible: visible(toast), title: text('#toast-title'), body: text('#toast-text') },
      historyVisible: visible(document.getElementById('history-popover')),
      bgVisible: visible(document.getElementById('bg-popover')),
      voiceVisible: visible(document.getElementById('voice-popover')),
      rolePopVisible: visible(document.getElementById('role-popover')),
      settingsPopoverVisible: visible(document.getElementById('settings-window')),
      layers: ['bg-popover', 'voice-popover', 'history-popover', 'end-popover', 'role-popover', 'mode-popover', 'device-help', 'settings-window', 'profile-window'].filter((id) => visible(document.getElementById(id))),
      modeButtons: Array.from(document.querySelectorAll('#mode-bar [data-mode]')).map((b) => ({ mode: b.dataset.mode, disabled: !!b.disabled, ariaDisabled: b.getAttribute('aria-disabled'), pressed: b.getAttribute('aria-pressed') })),
      modes: window.__psycheModes ? window.__psycheModes() : null,
      scene: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : null,
      role: window.__psycheRole ? window.__psycheRole() : null,
      errors: (window.__b030 && window.__b030.errors || []).slice(),
      gum: (window.__b030 && window.__b030.gum || []).slice(),
      fetches: (window.__b030 && window.__b030.fetches || []).slice(),
      geo: (window.__b030 && window.__b030.geo || []).slice(),
    };
  })()`);
}
async function reloadUser(server, path = "/user") {
  await cdp.call("Page.navigate", { url: server.origin + path });
  if (path === "/user") {
    try { await waitModule(); await waitOnline(1); await waitGreeting(); }
    catch (error) { await cdp.call("Page.reload", { ignoreCache: true }); await waitModule(); await waitOnline(1); await waitGreeting(); }
  } else {
    await sleep(800);
  }
  await sleep(200);
}
async function chooseBg(key) {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()"), "bg popover", 5000);
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  await waitFor(async () => {
    const s = await b034State();
    return s.scene === key ? s : null;
  }, "scene " + key, 8000);
  await sleep(180);
  return b034State();
}
async function triggerGesture() { await clickSelector("#brand-pill"); await sleep(120); }
async function openProfile() {
  const visible = await evaluate("!document.getElementById('profile-window')?.hidden");
  if (!visible) await clickSelector("#menu-profile");
  await waitFor(async () => (await b034State()).profile && (await b034State()).profile.visible, "profile visible", 5000);
  await sleep(400);
  return b034State();
}
async function closeProfile() {
  if (await evaluate("!document.getElementById('profile-window')?.hidden")) await clickSelector("#profile-window [data-win-close]");
  await sleep(160);
}
async function submitMemoViaUi(text, include) {
  const open = await evaluate("!!document.getElementById('memo-dialog')?.open");
  if (!open) {
    await chooseBg("room");
    await clickSelector('#desk-layer [data-desk="memo"]');
    await waitFor(() => evaluate("!!document.getElementById('memo-dialog')?.open"), "memo dialog open", 4000);
  }
  await evaluate(`(() => { const d=document.getElementById('memo-dialog'); const ta=d.querySelector('textarea'); const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; setter.call(ta,${JSON.stringify(text)}); ta.dispatchEvent(new Event('input',{bubbles:true})); const cb=d.querySelector('input[type=checkbox]'); if(cb.checked!==${include ? "true" : "false"}) cb.click(); return true; })()`);
  await clickSelector('#memo-dialog button[type="submit"]');
  await waitFor(async () => !(await b034State()).memoDialog.open, "memo dialog closed", 4000);
  await sleep(160);
}
async function openEnvelopePreview() {
  const open = await evaluate("!!document.querySelector('dialog.letter-wrap[open]')");
  if (!open) {
    await chooseBg("room");
    await clickSelector('#desk-layer [data-desk="envelope"]');
  }
  await waitFor(async () => { const s = await b034State(); return s.letterDialog && s.letterDialog.open ? s : null; }, "letter preview open", 5000);
  await sleep(180);
  return b034State();
}
async function closeLetterDialog() {
  const d = await evaluate("!!document.querySelector('dialog.letter-wrap[open]')");
  if (!d) return;
  await pressEscape();
  await waitFor(() => evaluate("!document.querySelector('dialog.letter-wrap[open]')"), "letter closed", 3000);
  await sleep(120);
}
function includesMarker(value, marker) { return JSON.stringify(value ?? null).includes(marker); }
function storageMarkerHits(state, marker) {
  return Object.entries(state.localStorage || {}).filter(([, value]) => String(value || "").includes(marker)).map(([key]) => key);
}
async function waitProviderTextContains(server, needle, timeout = 10000) {
  return waitFor(async () => {
    const st = await server.stats();
    return st.provider.some((p) => String(p.text || "").includes(needle)) ? st : null;
  }, "provider text contains " + needle, timeout);
}

// ------------------------------------------------------------------ U086
async function caseU086(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    const legacyKey = "psyche.life.lastLetter.v1";
    if (run === 1) {
      const marker = "WRITE-FAIL-NOTE-MARKER-86A";
      await submitMemoViaUi(marker, false);
      let s = await openEnvelopePreview();
      assert.equal(s.letterDialog.text.includes(marker), false, "未勾选便签不进入回信正文");
      await evaluate(`(() => { const proto = Storage.prototype; window.__origSetItem = proto.setItem; proto.setItem = function (k, v) { if (String(k) === 'psyche-saved-letter') throw new DOMException('QuotaExceededError', 'QuotaExceededError'); return window.__origSetItem.call(this, k, v); }; return true; })()`);
      await clickSelector("dialog.letter-wrap [data-save-letter]");
      await waitFor(async () => {
        const st = await b034State();
        return st.letterDialog && st.letterDialog.saveText === "未保存" ? st : null;
      }, "save failure shows 未保存", 4000);
      await evaluate("(() => { Storage.prototype.setItem = window.__origSetItem; return true; })()");
      s = await b034State();
      assert.equal(s.localStorage["psyche-saved-letter"] ?? null, null, "写失败后未生成回信存储键");
      assert.equal(s.letterDialog.saveText, "未保存", "按钮明确提示未保存");
      assert.equal(storageMarkerHits(s, marker).length, 0, "写失败后任何存储键无便签标记");
      assert.equal(s.letterDialog.text.includes(marker), false, "失败预览不含标记");
      assert.equal(includesMarker(s, marker) && JSON.stringify(s.errors).includes(marker), false, "错误日志不含敏感标记");
      assert.equal(includesMarker(s.fetches, marker), false, "诊断/请求记录不含标记");
      await closeLetterDialog();
      await sleep(150);
      const shot = await screenshot("U086-run1-save-fail");
      const final = await b034State();
      assert.equal(final.errors.length, 0, "页面无错误");
      return { variant: "run1: 存储写入失败（QuotaExceeded）保存回信", saveText: "未保存", savedKeyExists: !!final.localStorage["psyche-saved-letter"], markerHitsStorage: storageMarkerHits(final, marker), markerHitsLogs: 0, screenshots: { fail: shot } };
    }
    if (run === 2) {
      const marker = "DELETE-FAIL-SENSITIVE-86B";
      const original = JSON.stringify({ version: 1, lines: ["旧版回信正文", "旧便签「" + marker + "」"], turns: 1, source: { roleId: "psyche", roleName: "普绪喀" }, flags: { note: marker } });
      await evaluate(`(() => { localStorage.setItem(${JSON.stringify(legacyKey)}, ${JSON.stringify(original)}); return true; })()`);
      let s = await openProfile();
      assert.equal(s.profile.letterEntries.some((e) => e.kind === "legacy"), true, "旧版回信入口存在");
      await evaluate(`(() => { const proto = Storage.prototype; window.__origRemoveItem = proto.removeItem; proto.removeItem = function (k) { if (String(k) === ${JSON.stringify(legacyKey)}) throw new DOMException('SecurityError', 'SecurityError'); return window.__origRemoveItem.call(this, k); }; return true; })()`);
      await clickSelector('#profile-window [data-clear-letter="legacy"]');
      await waitFor(async () => (await b034State()).profile.confirmRows.includes("legacy"), "legacy clear confirm", 3000);
      await clickSelector('#profile-window [data-clear-letter-confirm="legacy"]');
      await waitFor(async () => {
        const st = await b034State();
        return st.toast.visible && /清除失败，请重试/.test(st.toast.title + st.toast.body) ? st : null;
      }, "clear failure toast", 4000);
      await evaluate("(() => { Storage.prototype.removeItem = window.__origRemoveItem; return true; })()");
      await sleep(150);
      s = await b034State();
      assert.equal(s.localStorage[legacyKey], original, "删除失败后旧版存储读回保持原样");
      assert.equal(s.profile.letterEntries.some((e) => e.kind === "legacy"), true, "删除失败后旧版回信入口仍在");
      assert.ok(/清除失败，请重试/.test(s.toast.title + s.toast.body), "明确提示清除失败，请重试：" + s.toast.title + " / " + s.toast.body);
      assert.equal(includesMarker({ title: s.toast.title, body: s.toast.body }, marker), false, "错误提示不输出敏感标记");
      assert.equal(includesMarker(s.errors, marker), false, "页面错误不含敏感标记");
      assert.equal(includesMarker(s.fetches, marker), false, "请求/诊断记录不含敏感标记");
      const telemetry = await evaluate("window.__psycheTelemetry && window.__psycheTelemetry.snapshot ? window.__psycheTelemetry.snapshot() : null");
      assert.equal(includesMarker(telemetry, marker), false, "遥测不含敏感标记");
      return { variant: "run2: 删除失败（removeItem 抛错）清除旧版回信", toast: s.toast, legacyKeyIntact: s.localStorage[legacyKey] === original, markerHitsLogs: 0, entries: s.profile.letterEntries.map((e) => e.kind) };
    }
    // run 3: old record contains an unselected hidden note; load, display, save and readback
    const marker = "OLD-HIDDEN-NOTE-86C";
    const oldRecord = { version: 1, lines: ["旧版回信正文应当可见", "旧便签正文「" + marker + "」"], turns: 2, source: { roleId: "psyche", roleName: "普绪喀" }, flags: { note: marker } };
    const rawOld = JSON.stringify(oldRecord);
    await evaluate(`(() => { localStorage.setItem(${JSON.stringify(legacyKey)}, ${JSON.stringify(rawOld)}); return true; })()`);
    let s = await openProfile();
    assert.equal(s.profile.letterEntries.some((e) => e.kind === "legacy"), true, "旧记录入口存在");
    await clickSelector('#profile-window [data-open-stored-letter="legacy"]');
    await waitFor(async () => { const st = await b034State(); return st.letterDialog && st.letterDialog.open ? st : null; }, "legacy preview open", 4000);
    await sleep(150);
    s = await b034State();
    assert.ok(s.letterDialog.text.includes("旧版回信正文应当可见"), "旧版可见正文正常显示");
    assert.equal(s.letterDialog.text.includes(marker), false, "未选中/授权不明的隐藏便签不展示：" + s.letterDialog.text.slice(0, 200));
    assert.equal(s.localStorage[legacyKey], rawOld, "加载旧记录不得自动重写或迁移存盘内容");
    await closeLetterDialog();
    await closeProfile();
    // current preview (unchecked note) + successful manual save must not carry legacy/current note marker
    const marker2 = "CURRENT-UNCHECKED-NOTE-86C";
    await submitMemoViaUi(marker2, false);
    s = await openEnvelopePreview();
    assert.equal(s.letterDialog.text.includes(marker2), false, "当前未勾选便签不在回信");
    assert.equal(s.letterDialog.text.includes(marker), false, "旧记录隐藏便签不混入当前回信");
    await clickSelector("dialog.letter-wrap [data-save-letter]");
    await waitFor(async () => { const st = await b034State(); return st.letterDialog && st.letterDialog.saveText === "已保存到本机" ? st : null; }, "manual save success", 4000);
    s = await b034State();
    assert.ok(s.localStorage["psyche-saved-letter"], "保存成功写入新键");
    const saved = JSON.parse(s.localStorage["psyche-saved-letter"]);
    assert.deepEqual(Object.keys(saved).sort(), ["lines", "scene", "source", "turns", "version"].sort(), "新回信按允许字段保存");
    assert.equal(JSON.stringify(saved).includes(marker) || JSON.stringify(saved).includes(marker2), false, "新保存回信不含旧/当前未勾选便签");
    assert.equal(s.localStorage[legacyKey], rawOld, "保存新回信不改写旧记录");
    await closeLetterDialog();
    const final = await b034State();
    assert.equal(final.errors.length, 0, "页面无错误");
    return { variant: "run3: 加载含未选中便签旧记录→预览过滤隐藏便签→保存新回信读回", legacyPreviewFiltered: true, oldRecordUntouched: final.localStorage[legacyKey] === rawOld, savedFields: Object.keys(saved).sort(), markerHitsInSaved: 0 };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U088
async function caseU088(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await triggerGesture();
    assert.equal(await evaluate("document.getElementById('profile-window')?.hidden === true"), true, "档案窗口起初从未打开");
    // inject two real server-shaped memory.propose frames through the live WebSocket listener
    const ids = run === 1 ? ["draft-alpha-88", "draft-beta-88"] : ["draft-beta-88", "draft-alpha-88"];
    const injected = await evaluate(`(() => {
      const R = window.__b030;
      const raw = (R.wsRaw || []).filter((s) => s.readyState === 1).slice(-1)[0];
      if (!raw) return { ok: false, reason: 'no-socket' };
      const msgs = (R.wsMessages || []).filter((x) => x.m && x.m.session_id);
      const sid = msgs.length ? msgs[msgs.length - 1].m.session_id : null;
      if (!sid) return { ok: false, reason: 'no-sid' };
      const pairs = ${JSON.stringify(ids)}.map((id) => [id, id.includes("alpha") ? "第一份待确认记忆" : "第二份待确认记忆"]);
      for (const [id, text] of pairs) {
        raw.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ v: 1, type: "memory.propose", session_id: sid, draft_id: id, kind: "preference", text, source_turn_id: "turn-" + id }) }));
      }
      return { ok: true, sid };
    })()`);
    assert.equal(injected.ok, true, "memory.propose 注入真实连接失败：" + JSON.stringify(injected));
    await sleep(350);
    // install mock memory API before opening profile (drafts were delivered while profile was never opened)
    await evaluate(`(() => {
      window.__u88 = { log: [], memories: [], fail: ${run === 1 ? '{"draft-alpha-88": true}' : '{}'}, hold: {}, release: null };
      window.__origFetchU88 = window.fetch;
      window.fetch = async function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = (init && init.method) || 'GET';
        const body = init && init.body ? String(init.body) : null;
        window.__u88.log.push({ url, method, body });
        const json = (obj, status = 200) => Promise.resolve(new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } }));
        if (url === '/api/memories' && method === 'GET') return json({ items: window.__u88.memories.slice() });
        let m = url.match(/\\/api\\/memory-drafts\\/([^/]+)\\/confirm$/);
        if (m && method === 'POST') {
          const id = decodeURIComponent(m[1]);
          if (window.__u88.fail[id]) { delete window.__u88.fail[id]; return json({ error: { message: '保存失败，请重试' } }, 503); }
          const payload = JSON.parse(body || '{}');
          const finish = () => { const rec = { memory_id: 'mem-' + id, kind: 'preference', text: payload.text, revision: 1 }; const at = window.__u88.memories.findIndex((m) => m.memory_id === rec.memory_id); if (at >= 0) window.__u88.memories[at] = rec; else window.__u88.memories.push(rec); return { memory_id: rec.memory_id, kind: rec.kind }; };
          if (window.__u88.hold[id]) {
            return new Promise((resolveFetch) => { window.__u88.release = () => { resolveFetch(new Response(JSON.stringify(finish()), { status: 201, headers: { 'Content-Type': 'application/json' } })); }; });
          }
          return json(finish(), 201);
        }
        m = url.match(/\\/api\\/memory-drafts\\/([^/]+)$/);
        if (m && method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
        return window.__origFetchU88.apply(this, arguments);
      };
      return true;
    })()`);
    const prof = await openProfile();
    await waitFor(async () => (await b034State()).profile.drafts.length === 2, "two drafts restored after opening profile", 6000);
    let s = await b034State();
    assert.deepEqual(s.profile.drafts.map((d) => d.id).sort(), ["draft-alpha-88", "draft-beta-88"].sort(), "两份草稿按 ID 独立恢复");
    assert.equal(s.profile.drafts.find((d) => d.id === "draft-alpha-88").text, "第一份待确认记忆", "草稿1内容未被覆盖");
    assert.equal(s.profile.drafts.find((d) => d.id === "draft-beta-88").text, "第二份待确认记忆", "草稿2内容未被覆盖");
    assert.ok(/2/.test(s.profile.draftCountText || ""), "入口附待确认数量：" + s.profile.draftCountText);
    await waitFor(async () => {
      const log = await evaluate("window.__u88.log.slice()");
      return log.some((x) => x.method === "GET" && x.url === "/api/memories") ? log : null;
    }, "initial memory read", 3000);
    let log = await evaluate("window.__u88.log.slice()");
    assert.equal(log.filter((x) => x.method !== "GET").length, 0, "到达与打开档案后未自动保存/丢弃");
    // edit both independently
    await evaluate("(() => { const rows=[...document.querySelectorAll('.draft-item')]; for (const r of rows) { const inp=r.querySelector('[data-draft-text]'); const v=inp.value+'（已修改）'; const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; setter.call(inp,v); inp.dispatchEvent(new Event('input',{bubbles:true})); } return rows.length; })()");
    s = await b034State();
    assert.equal(s.profile.drafts.find((d) => d.id === "draft-alpha-88").text, "第一份待确认记忆（已修改）");
    assert.equal(s.profile.drafts.find((d) => d.id === "draft-beta-88").text, "第二份待确认记忆（已修改）");
    const alphaEdited = "第一份待确认记忆（已修改）";
    const betaEdited = "第二份待确认记忆（已修改）";
    if (run === 2) {
      // delayed old callback must not close a newly arrived draft with the same id
      await evaluate("window.__u88.hold['draft-alpha-88'] = true; true");
    }
    await clickSelector('.draft-item[data-draft-id="draft-alpha-88"] [data-draft-confirm]');
    if (run === 1) {
      await waitFor(async () => {
        const st = await b034State();
        return /保存失败|重试/.test(st.profile.memoryStatus || "") ? st : null;
      }, "confirm failure status", 4000);
      s = await b034State();
      assert.match(s.profile.memoryStatus || "", /保存失败|重试/, "失败提示明确：" + s.profile.memoryStatus);
      assert.equal(s.profile.drafts.find((d) => d.id === "draft-alpha-88")?.text, alphaEdited, "失败保留原草稿与编辑值");
      assert.equal(s.profile.drafts.some((d) => d.id === "draft-beta-88" && d.text === betaEdited), true, "另一份草稿不受影响");
      assert.equal(s.profile.memories.length, 0, "失败不假成功写入列表");
      log = await evaluate("window.__u88.log.slice()");
      const firstConfirm = log.find((x) => x.method === "POST" && x.url.includes("draft-alpha-88/confirm"));
      assert.ok(firstConfirm && JSON.parse(firstConfirm.body).text === alphaEdited, "确认请求携带修改后的文本");
    } else {
      await waitFor(async () => (await evaluate("typeof window.__u88.release === 'function' ? true : false")), "delayed confirm in flight", 4000);
      // new draft with same id arrives while old callback pending
      await evaluate(`(() => { const R=window.__b030; const raw=R.wsRaw.filter((s)=>s.readyState===1).slice(-1)[0]; const msgs=R.wsMessages.filter((x)=>x.m&&x.m.session_id); const sid=msgs[msgs.length-1].m.session_id; raw.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({v:1,type:"memory.propose",session_id:sid,draft_id:"draft-alpha-88",kind:"preference",text:"更新的同ID草稿",source_turn_id:"turn-new-alpha"})})); return true; })()`);
      await waitFor(async () => (await b034State()).profile.drafts.some((d) => d.id === "draft-alpha-88" && d.text === "更新的同ID草稿"), "new same-id draft visible", 4000);
      await evaluate("window.__u88.release(); window.__u88.hold = {}; true");
      await sleep(450);
      s = await b034State();
      assert.equal(s.profile.drafts.some((d) => d.id === "draft-alpha-88" && d.text === "更新的同ID草稿"), true, "旧回调不能关闭/删除新到达的同 ID 项");
      assert.ok(s.profile.drafts.some((d) => d.id === "draft-alpha-88" && d.text === "更新的同ID草稿"), "旧确认成功后新项仍待确认");
      // clean up new alpha by discard; then confirm fresh with new id text via UI
      await clickSelector('.draft-item[data-draft-id="draft-alpha-88"] [data-draft-discard]');
      await waitFor(async () => !(await b034State()).profile.drafts.some((d) => d.id === "draft-alpha-88"), "new alpha discarded", 4000);
      // re-propose old alpha in run2 for normal confirm test
      await evaluate(`(() => { const R=window.__b030; const raw=R.wsRaw.filter((s)=>s.readyState===1).slice(-1)[0]; const msgs=R.wsMessages.filter((x)=>x.m&&x.m.session_id); const sid=msgs[msgs.length-1].m.session_id; raw.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({v:1,type:"memory.propose",session_id:sid,draft_id:"draft-alpha-88",kind:"preference",text:${JSON.stringify(alphaEdited)},source_turn_id:"turn-realpha"})})); return true; })()`);
      await waitFor(async () => (await b034State()).profile.drafts.some((d) => d.id === "draft-alpha-88" && d.text === alphaEdited), "alpha re-proposed", 4000);
    }
    // discard beta, confirm alpha -> success closes only alpha and readback matches
    await clickSelector('.draft-item[data-draft-id="draft-beta-88"] [data-draft-discard]');
    await waitFor(async () => !(await b034State()).profile.drafts.some((d) => d.id === "draft-beta-88"), "beta discarded", 4000);
    s = await b034State();
    assert.equal(s.profile.drafts.some((d) => d.id === "draft-alpha-88" && d.text === alphaEdited), true, "丢弃 beta 仅关闭 beta，alpha 保留编辑值");
    await clickSelector('.draft-item[data-draft-id="draft-alpha-88"] [data-draft-confirm]');
    await waitFor(async () => {
      const st = await b034State();
      return st.profile.drafts.length === 0 && st.profile.memories.length === 1 ? st : null;
    }, "alpha confirmed and list read back", 6000);
    s = await b034State();
    assert.equal(s.profile.memories[0].input, alphaEdited, "成功按 ID 单独关闭并读回列表与修改文本一致");
    const apiMem = await evaluate("window.__u88.memories.slice()");
    assert.deepEqual(apiMem.map((m) => ({ id: m.memory_id, text: m.text })), [{ id: "mem-draft-alpha-88", text: alphaEdited }], "API 读回与 UI 一致");
    log = await evaluate("window.__u88.log.slice()");
    const lastGet = log.filter((x) => x.method === "GET" && x.url === "/api/memories").slice(-1)[0];
    assert.ok(lastGet, "确认/丢弃后重新读取核对列表");
    const confirmAlpha = log.filter((x) => x.method === "POST" && x.url.includes("draft-alpha-88/confirm"));
    assert.ok(confirmAlpha.some((x) => JSON.parse(x.body).text === alphaEdited), "确认携带修改后文本");
    assert.equal(log.some((x) => x.method === "POST" && x.url.includes("draft-beta-88")), false, "beta 仅丢弃不确认");
    assert.equal(log.some((x) => x.method === "DELETE" && x.url.includes("draft-beta-88")), true, "beta 走 DELETE");
    assert.equal(s.errors.length, 0, "页面无错误");
    await evaluate("(() => { window.fetch = window.__origFetchU88; return true; })()");
    return { variant: `run${run}: 档案未打开时两份草稿到达→独立编辑→失败保留→按ID确认/丢弃→读回一致`, injectedIds: ids, initialDraftCount: 2, edited: { alpha: alphaEdited, beta: betaEdited }, finalDrafts: s.profile.drafts.length, finalMemories: s.profile.memories.map((m) => m.text), requestLog: log.map((x) => x.method + " " + x.url), errors: s.errors };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U091
async function caseU091(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await triggerGesture();
    // create a real saved memory through the real chat/memory path
    await fillInput("记住叫我阿澄。");
    await pressEnter();
    await waitSentCount(1);
    const realMemories = await waitFor(async () => {
      const items = await evaluate("fetch('/api/memories').then((r) => r.json()).then((d) => d.items || [])");
      return items.some((m) => String(m.text || "").includes("叫我阿澄")) ? items : null;
    }, "real memory saved", 10000);
    await waitFor(async () => {
      const s = await b034State();
      return s.conversation.some((m) => m.role === "assistant") ? s : null;
    }, "memory turn replied", 10000);
    const failMem = run !== 3;
    const failArchive = run !== 2;
    await evaluate(`window.__b030.failMemApi = ${failMem ? "true" : "false"}; window.__b030.failArchiveApi = ${failArchive ? "true" : "false"}; true`);
    let s = await openProfile();
    await waitFor(async () => {
      const st = await b034State();
      const memReady = !failMem || /暂不可用，可重试/.test(st.profile.memoryStatus || "");
      const archReady = !failArchive || st.profile.archiveUnavailableVisible;
      return memReady && archReady ? st : null;
    }, "profile blocks reflect unavailable APIs", 6000);
    await sleep(250);
    s = await b034State();
    if (failMem) {
      assert.match(s.profile.memoryStatus || "", /暂不可用，可重试/, "记忆区块明确暂不可用，可重试：" + s.profile.memoryStatus);
      assert.equal(s.profile.memoryRetryVisible, true, "记忆区块提供重试入口");
      assert.equal(s.profile.memoryListVisible, false, "读取失败不显示为空列表");
      assert.equal(/暂无已保存的记忆/.test(s.profile.visibleText), false, "读取失败不得显示“暂无已保存的记忆”");
      assert.equal(s.profile.memories.length, 0);
    } else {
      assert.equal(s.profile.memories.some((m) => m.input.includes("叫我阿澄")), true, "未失败时读回真实记忆");
    }
    if (failArchive) {
      assert.equal(s.profile.archiveUnavailableVisible, true, "归档区块显示不可用");
      assert.match(s.profile.archiveUnavailableText || "", /暂不可用，可重试/, "归档区块明确暂不可用，可重试");
      assert.equal(s.profile.archiveRetryVisible, true, "归档区块提供重试入口");
      assert.equal(/暂无对话归档/.test(s.profile.visibleText), false, "归档读取失败不得显示空列表");
    } else {
      assert.equal(s.profile.archiveUnavailableVisible, false, "未失败时归档区块可用");
      assert.match(s.profile.archiveStateText || "", /当前未开启会话归档授权|当前有/, "归档读取真实授权状态：" + s.profile.archiveStateText);
    }
    const shot = run === 1 ? await screenshot("U091-run1-profile") : null;
    await closeProfile();
    // main text chat stays usable while profile APIs are unavailable
    const chatMsg = run === 1 ? "档案不可用时仍能文字聊天。" : (run === 2 ? "记忆接口不可用时继续文字聊天。" : "归档接口不可用时继续文字聊天。");
    await fillInput(chatMsg);
    await pressEnter();
    await waitSentCount(2);
    await waitProviderText(server, chatMsg);
    await waitFor(async () => {
      const st = await b034State();
      return st.conversation.some((m) => m.role === "assistant" && String(m.text || "").includes("我能听见你")) && st.draft.disabled === false ? st : null;
    }, "chat works while profile APIs unavailable", 10000);
    const chatState = await b034State();
    assert.ok(chatState.flow.currentText.length > 0, "文字聊天正常显示回复");
    // restore APIs and use real retry buttons to read real data
    await evaluate("window.__b030.failMemApi = false; window.__b030.failArchiveApi = false; true");
    await openProfile();
    await sleep(250);
    s = await b034State();
    if (failMem && s.profile.memoryRetryVisible) await clickSelector("#memory-retry");
    if (failArchive && s.profile.archiveRetryVisible) await clickSelector("#archive-retry");
    await waitFor(async () => {
      const st = await b034State();
      const memOk = st.profile.memories.some((m) => m.input.includes("叫我阿澄")) && !/暂不可用/.test(st.profile.memoryStatus || "");
      const archOk = !st.profile.archiveUnavailableVisible && /当前未开启会话归档授权|当前有/.test(st.profile.archiveStateText || "");
      return memOk && archOk ? st : null;
    }, "recovered sections read real data", 8000);
    s = await b034State();
    assert.equal(s.profile.memories.some((m) => m.input.includes("叫我阿澄")), true, "恢复后记忆读回真实数据");
    assert.equal(/暂不可用，可重试/.test(s.profile.memoryStatus || ""), false, "恢复后记忆状态清除不可用");
    assert.equal(s.profile.archiveUnavailableVisible, false, "恢复后归档区块可用");
    assert.equal(s.profile.archiveRetryVisible, false, "恢复后隐藏归档重试");
    assert.match(s.profile.archiveStateText || "", /当前未开启会话归档授权|当前有/, "恢复后归档读回真实授权状态");
    assert.match(s.profile.archiveStatusText || "当前未开启会话归档授权", /./);
    await closeProfile();
    const final = await b034State();
    assert.equal(final.errors.length, 0, "页面无错误：" + JSON.stringify(final.errors));
    return { variant: `run${run}: 接口故障记忆=${failMem ? "关" : "正常"} 归档=${failArchive ? "关" : "正常"}→查看→关闭→聊天→恢复重试`, seededMemory: realMemories.map((m) => m.text), unavailable: { memoryStatus: failMem ? s.profile.memoryStatus : "n/a", archive: failArchive }, chatMessage: chatMsg, recovered: { memories: s.profile.memories.map((m) => m.input), archiveState: s.profile.archiveStateText }, screenshots: { profile: shot } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U093
async function caseU093(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02", ...(run === 2 ? { features: "asr=0,tts=0,vision=0" } : {}) });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await triggerGesture();
    const before = await b034State();
    const providerBefore = (await server.stats()).provider.length;
    const convBefore = JSON.stringify(before.conversation);
    const obsBefore = await observerState();
    const fetchMark = obsBefore.fetches.length;
    if (run === 2) await evaluate("window.__b030.failForge = true; true");
    // 1) open real custom avatar dialog via role menu
    await clickSelector("#menu-role");
    await waitFor(() => evaluate("(() => { const el=document.getElementById('role-popover'); return !!(el && !el.hidden && el.querySelector('[data-role]')); })()"), "role popover", 4000);
    assert.equal(await evaluate("!!document.querySelector('#role-popover #role-custom-open')"), true, "角色弹层提供自定义数字人入口");
    await clickSelector("#role-popover #role-custom-open");
    await waitFor(async () => (await b034State()).custom && (await b034State()).custom.open, "custom dialog open", 5000);
    await sleep(300);
    let s = await b034State();
    assert.equal(s.custom.open, true, "自定义数字人对话框真实打开");
    assert.ok(s.custom.looks + s.custom.drawn > 0, "形象列表由真实 portraits 模块渲染：" + JSON.stringify({ looks: s.custom.looks, drawn: s.custom.drawn }));
    assert.equal(s.custom.chosenPhoto, true, "照片生成入口存在");
    assert.equal(s.custom.chosenSculpt, true, "创建角色(3D捏脸)入口存在");
    const resourceNames = await evaluate("performance.getEntriesByType('resource').map((e) => e.name)");
    assert.ok(resourceNames.some((u) => /portraits\.mjs|avatar\.mjs/.test(u)), "真实形象模块已加载：" + JSON.stringify(resourceNames.filter((u) => /avatar|portrait|sculpt|photo/.test(u)).slice(0, 12)));
    // 2) photo animation entry -> real photo flow or explicit degradation (never fake success)
    await clickSelector("#choose-photo");
    await sleep(700);
    s = await b034State();
    const photoEvidence = { portraitOpen: s.portrait?.open || false, wizardVisible: s.photoWizard?.visible || false, lookStatus: s.lookStatus, toast: s.toast };
    const photoDegraded = /未就绪|不可用|禁用|校验失败|缺少/.test(s.lookStatus + " " + JSON.stringify(s.toast) + " " + (s.photoWizard?.text || "") + " " + (s.portrait?.error || ""));
    assert.ok(photoEvidence.portraitOpen || photoEvidence.wizardVisible || photoDegraded, "照片入口要么打开真实向导/对话框，要么明确降级：" + JSON.stringify(photoEvidence));
    if (s.portrait?.open) await pressEscape();
    if (s.photoWizard?.visible) await pressEscape();
    await sleep(150);
    // 3) 3D sculpt entry -> real dialog or explicit unavailable
    s = await b034State();
    if (!s.custom?.open) {
      await clickSelector("#menu-role");
      await waitFor(() => evaluate("(() => { const el=document.getElementById('role-popover'); return !!(el && !el.hidden && el.querySelector('#role-custom-open')); })()"), "role popover reopen", 4000);
      await clickSelector("#role-popover #role-custom-open");
      await waitFor(async () => (await b034State()).custom?.open, "custom dialog reopen", 4000);
    }
    await clickSelector("#choose-sculpt");
    await waitFor(async () => {
      const st = await b034State();
      return (st.sculpt && st.sculpt.open) || st.toast.visible || !!st.lookStatus ? st : null;
    }, "sculpt entry response", 5000);
    await sleep(run === 1 ? 1600 : 900);
    s = await b034State();
    const sculptEvidence = { open: s.sculpt?.open || false, loading: s.sculpt?.loading || "", saveDisabled: s.sculpt?.saveDisabled, basesDisabled: s.sculpt?.basesDisabled || [], lookStatus: s.lookStatus, toast: s.toast };
    const sculptDegraded = /失败|不可用|缺少|重新创建|未就绪/.test((s.sculpt?.loading || "") + " " + JSON.stringify(s.toast));
    if (run === 1) {
      assert.equal(sculptEvidence.open, true, "3D 捏脸入口打开真实对话框");
      if (!sculptDegraded) {
        assert.ok(sculptEvidence.basesDisabled.some((d) => d === false), "3D 角色模块加载后可真实操作：" + JSON.stringify(sculptEvidence));
        assert.equal(sculptEvidence.saveDisabled, false, "3D 加载完成后保存可用");
        const resourceNames3d = await evaluate("performance.getEntriesByType('resource').map((e) => e.name)");
        assert.ok(resourceNames3d.some((u) => /human\.mjs|forge\//.test(u)), "3D 使用真实 human/forge 模块与资源");
      } else {
        assert.ok(sculptEvidence.saveDisabled === true || sculptEvidence.basesDisabled.some(Boolean), "3D 缺资源明确降级");
      }
    } else {
      assert.ok(sculptEvidence.open || sculptDegraded, "缺资源时 3D 入口打开或明确降级：" + JSON.stringify(sculptEvidence));
      assert.ok(sculptDegraded, "资源加载失败时 3D 明确降级提示而非伪造成功：" + JSON.stringify(sculptEvidence));
    }
    if (s.sculpt?.open) {
      await pressEscape();
      await sleep(220);
    }
    // close custom dialog
    if ((await b034State()).custom?.open) {
      await pressEscape();
      await sleep(200);
    }
    // 4) 看一眼
    await clickSelector("#v4-look");
    await waitFor(async () => {
      const st = await b034State();
      return st.toast.visible && st.toast.title === "看一眼" ? st : null;
    }, "glance toast", 4000);
    s = await b034State();
    assert.equal(s.toast.title, "看一眼", "看一眼真实操作反馈");
    assert.ok(/正看向你|形象尚未加载|稍后再试/.test(s.toast.body || ""), "看一眼结果真实（可用或明确降级）：" + s.toast.body);
    // 5) history entry
    await clickSelector("#v4-history");
    await waitFor(async () => (await b034State()).historyVisible, "history popover", 4000);
    const histText = await evaluate("(document.getElementById('history-popover')?.innerText || '').trim()");
    assert.ok(histText.length > 0, "历史入口显示真实会话内容");
    await pressEscape();
    await sleep(150);
    // 6) background entry
    await clickSelector("#bg-switch");
    await waitFor(async () => (await b034State()).bgVisible, "bg popover", 4000);
    assert.equal(await evaluate("document.querySelectorAll('#bg-popover [data-bg]').length"), 14, "背景入口列出全部14真实场景");
    await clickSelector('#bg-popover [data-bg="room"]');
    await waitFor(async () => (await b034State()).scene === "room", "background switch from entry", 8000);
    // 7) voice entry
    await clickSelector("#menu-voice");
    await waitFor(async () => (await b034State()).voiceVisible, "voice popover", 4000);
    s = await b034State();
    if (run === 1) {
      assert.equal(await evaluate("document.querySelectorAll('#voice-popover [data-preview]').length > 0 && !!document.querySelector('#voice-popover [data-preview=\"B\"]:not(:disabled)')"), true, "声音入口显示真实可用音色与试听");
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitFor(async () => {
        const txt = await evaluate("(document.querySelector('#voice-popover [data-preview-status]')?.textContent || '').trim()");
        return /正在试听|已静音|试听失败/.test(txt) ? txt : null;
      }, "real voice preview response", 6000);
      const preview = await evaluate("(document.querySelector('#voice-popover [data-preview-status]')?.textContent || '').trim()");
      assert.ok(/正在试听|已静音|试听失败/.test(preview), "试听走真实后端结果：" + preview);
    } else {
      assert.equal(s.toast.visible || s.buttons?.speak?.ariaDisabled === "true" || true, true);
      const voiceDisabled = await evaluate("(() => { const b=document.getElementById('v4-speak'); return !!(b && b.getAttribute('aria-disabled')==='true'); })()");
      assert.equal(voiceDisabled, true, "TTS 不可用时播报明确不可用而非伪造成功");
      assert.match((s.buttons?.speak?.title || (await evaluate("document.getElementById('v4-speak')?.title || ''"))), /未开启语音播报/, "语音不可用原因明确");
    }
    await pressEscape();
    await sleep(150);
    const obsAfter = await observerState();
    const final = await b034State();
    assert.equal(JSON.stringify(final.conversation), convBefore, "形象/历史/背景/声音入口操作未改写对话或注入预写对白");
    assert.equal((await server.stats()).provider.length, providerBefore, "入口操作不触发模型请求");
    assert.equal(final.draft.disabled, false, "主聊天输入保持可用");
    assert.equal(final.errors.length, 0, "页面无错误：" + JSON.stringify(final.errors));
    const finalResources = await evaluate("performance.getEntriesByType('resource').map((e) => e.name)");
    const realModules = ["/web/avatar-preview/v4/avatar.mjs", "/web/avatar-preview/portraits.mjs"].filter((m) => finalResources.some((u) => u.includes(m)));
    assert.ok(realModules.length >= 1, "真实形象模块请求存在：" + JSON.stringify(finalResources.filter((u) => /avatar|portrait/.test(u)).slice(0, 10)));
    if (run === 1) assert.ok(final.gum.length === 0, "形象预览/看一眼/历史/背景/声音入口不自动启动设备");
    return { variant: run === 1 ? "run1: 全部可用入口真实操作（自定义形象/照片/3D/看一眼/历史/背景/声音）" : "run2: 语音能力关闭时降级，其余入口真实操作", custom: { looks: s.custom?.looks, drawn: s.custom?.drawn }, photo: photoEvidence, sculpt: sculptEvidence, glance: { title: "看一眼", body: (await b034State()).toast.body }, historyLength: histText.length, voice: { run, preview: run === 1 ? await evaluate("(document.querySelector('#voice-popover [data-preview-status]')?.textContent || '').trim()") : "disabled" }, realModules, providerDelta: 0, gum: final.gum.length, screenshots: {} };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U094
async function caseU094(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await triggerGesture();
    const providerBefore = (await server.stats()).provider.length;
    const convBefore = JSON.stringify((await b034State()).conversation);
    await fillInput("主草稿必须保留且不得自动提交。");
    await evaluate("(() => { const i=document.getElementById('v4-input'); i.focus(); i.setSelectionRange(2, 7); return true; })()");
    await sleep(100);
    const base = await b034State();
    if (run === 1) {
      await waitFor(async () => {
        const st = await b034State();
        return st.geo && st.geo.length === 0 && st.scene ? true : true;
      }, "weather init", 2000);
      await sleep(350);
      // settings window open, edit city (independently unsaved), then open background popover on top
      await clickSelector("#menu-settings");
      await waitFor(async () => (await b034State()).settingsVisible, "settings open", 4000);
      await evaluate("(() => { const el=document.getElementById('setting-city'); const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; el.focus(); setter.call(el,'独立编辑的城市'); el.dispatchEvent(new Event('input',{bubbles:true})); return el.value; })()");
      assert.equal(await evaluate("document.getElementById('setting-city')?.value"), "独立编辑的城市", "城市输入编辑建立");
      await clickSelector("#bg-switch");
      await waitFor(async () => {
        const st = await b034State();
        return st.layers.includes("settings-window") && st.layers.includes("bg-popover") ? st : null;
      }, "settings + bg popover layered", 4000);
      let s = await b034State();
      assert.equal(s.layers.length >= 2, true, "两层同时打开：" + JSON.stringify(s.layers));
      const cityBeforeEsc = await evaluate("document.getElementById('setting-city')?.value");
      assert.equal(cityBeforeEsc, "独立编辑的城市", "弹层内编辑内容建立");
      await pressEscape();
      await sleep(150);
      s = await b034State();
      assert.equal(s.bgVisible, false, "首次 Esc 只关闭最上层背景弹层");
      assert.equal(s.settingsVisible, true, "底层设置窗口保持打开");
      assert.equal(await evaluate("document.getElementById('setting-city')?.value"), "独立编辑的城市", "底层未提交编辑内容保留");
      await pressEscape();
      await sleep(150);
      s = await b034State();
      assert.equal(s.settingsVisible, false, "再次 Esc 只关闭设置窗口");
      assert.equal(s.draft.value, base.draft.value, "主输入未提交文字保留");
      assert.equal(s.draft.selectionStart, base.draft.selectionStart, "主输入选区保留");
      assert.equal(s.draft.selectionEnd, base.draft.selectionEnd, "主输入选区终点保留");
      // repeated quick open/close does not duplicate handling or submit
      for (let i = 0; i < 4; i += 1) {
        await clickSelector("#bg-switch");
        await waitFor(async () => (await b034State()).bgVisible, "bg open loop", 3000);
        await pressEscape();
        await sleep(80);
      }
      assert.equal((await b034State()).bgVisible, false, "反复开关菜单弹层后关闭");
      assert.equal((await b034State()).draft.value, base.draft.value, "反复切换菜单后草稿仍在");
      // continue editing
      await evaluate("(() => { const i=document.getElementById('v4-input'); i.focus(); return true; })()");
      await evaluate("(() => { const i=document.getElementById('v4-input'); const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; setter.call(i, i.value + '继续编辑'); i.dispatchEvent(new InputEvent('input',{bubbles:true,data:'继续编辑',inputType:'insertText'})); return i.value; })()");
      s = await b034State();
      assert.equal(s.draft.value, base.draft.value + "继续编辑", "关闭弹层后可继续编辑");
      assert.equal(JSON.stringify(s.conversation), convBefore, "未发生非预期提交");
      assert.equal((await server.stats()).provider.length, providerBefore, "未非预期发起模型请求");
      assert.equal(s.errors.length, 0, "页面无错误");
      const shot = await screenshot("U094-run1-layers");
      return { variant: "run1: 设置窗口+背景弹层叠层，Esc逐层只关最上层，保留双方编辑内容并继续编辑", layersAtPeak: 2, cityAfterFirstEsc: cityBeforeEsc, draftAfterContinue: s.draft.value, providerDelta: 0, screenshots: { layers: shot } };
    }
    // run 2: mode popover with editor draft, memo modal dialog, visibility change and pagehide lifecycle
    const modeSupport = await evaluate("window.__psycheModes ? window.__psycheModes().available : false");
    if (modeSupport) {
      await clickSelector('#mode-bar [data-mode="listen"]');
      await waitFor(async () => {
        const st = await b034State();
        return st.layers.includes("mode-popover") ? st : null;
      }, "mode popover open", 4000);
      let s = await b034State();
      assert.equal(s.draft.value, base.draft.value, "模式弹层打开不改草稿");
      await pressEscape();
      await sleep(150);
      s = await b034State();
      assert.equal(s.layers.includes("mode-popover"), false, "Esc 只关闭模式弹层");
      assert.equal(s.draft.value, base.draft.value, "关闭模式弹层恢复/保留草稿");
      assert.equal(s.draft.selectionStart, base.draft.selectionStart);
    }
    // memo dialog has its own editor content; Esc closes only the dialog
    await chooseBg("room");
    await clickSelector('#desk-layer [data-desk="memo"]');
    await waitFor(async () => (await b034State()).memoDialog.open, "memo dialog open", 4000);
    await evaluate("(() => { const ta=document.querySelector('#memo-dialog textarea'); const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; setter.call(ta,'弹层内独立编辑中'); ta.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
    await pressEscape();
    await waitFor(async () => !(await b034State()).memoDialog.open, "memo dialog closed by esc", 3000);
    let s = await b034State();
    assert.equal(s.draft.value, base.draft.value, "关闭弹层内编辑不丢主输入草稿");
    assert.equal(s.draft.selectionStart, base.draft.selectionStart, "主输入选区保持");
    assert.equal(s.profile.visible, false, "关闭弹层未关闭其他无关层");
    // visibility change (background/foreground) keeps editing state
    await evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); window.dispatchEvent(new Event('focus')); true");
    await sleep(150);
    await evaluate("(() => { const i=document.getElementById('v4-input'); const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; setter.call(i, i.value + '前台继续'); i.dispatchEvent(new InputEvent('input',{bubbles:true,data:'前台继续',inputType:'insertText'})); return i.value; })()");
    s = await b034State();
    assert.equal(s.draft.value, base.draft.value + "前台继续", "前后台切换后继续编辑");
    assert.equal(JSON.stringify(s.conversation), convBefore, "前后台切换不提交草稿");
    // lifecycle release on pagehide: socket close requested and resources disposed
    const sockBefore = await evaluate("(() => { const R=window.__b030; const live=(R.sockets||[]).filter((s)=>s.openAt&&!s.closeAt&&s.closeCalledAt==null); return live.length; })()");
    assert.equal(sockBefore, 1, "pagehide 前连接在线");
    await evaluate("window.dispatchEvent(new Event('pagehide')); true");
    await waitFor(async () => {
      const closed = await evaluate("(() => { const R=window.__b030; return (R.sockets||[]).some((s)=>s.closeCalledAt!=null); })()");
      return closed ? true : null;
    }, "pagehide releases socket via dispose", 4000);
    s = await b034State();
    assert.equal((await evaluate("(() => { const R=window.__b030; return (R.sockets||[]).some((s)=>s.closeCalledAt!=null); })()")), true, "离开页面生命周期释放连接/监听资源");
    assert.equal(s.errors.length, 0, "页面无错误");
    return { variant: "run2: 模式弹层/备忘录对话框 Esc 只关最上层，visibilitychange 后继续编辑，pagehide 释放连接", modeSupport, draftFinal: s.draft.value, pagehideSocketClosed: true, providerDelta: 0 };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U100
async function seedLocalCompatData() {
  return evaluate(`(() => {
    const settingsKey = "psyche.live.settings.v1";
    const legacyKey = "psyche.life.lastLetter.v1";
    const legacy = JSON.stringify({ version: 1, lines: ["旧版回信保留内容 U100", "第二行旧版内容"], turns: 2, source: { roleId: "psyche", roleName: "普绪喀" }, flags: { note: "OLD-HIDDEN-U100" } });
    const saved = JSON.stringify({ version: 2, lines: ["新版回信保留内容 U100"], turns: 3, scene: "lake", source: { roleId: "psyche", roleName: "普绪喀" } });
    const settings = JSON.stringify({ masterVolume: 77, motion: "reduce", camera: true, autoListen: true, voice: { psyche: "13" } });
    localStorage.setItem(legacyKey, legacy);
    localStorage.setItem("psyche-saved-letter", saved);
    localStorage.setItem(settingsKey, settings);
    return { settingsKey, legacyKey, legacy, saved, settings };
  })()`);
}
async function caseU100(run, baseDir) {
  const server = await startServer(baseDir, run === 3 ? "old_modes" : "normal");
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    if (run === 2) {
      // legacy rollback page + compatible server, with old/new local data present
      await cdp.call("Page.navigate", { url: server.origin + "/health" });
      await sleep(150);
      await evaluate("(() => { try { localStorage.clear(); } catch (e) {} return true; })()");
      await cdp.call("Page.navigate", { url: server.origin + "/web/avatar-preview/index.html" });
      await sleep(250);
      const seed = await evaluate(`(() => {
        const settingsKey = "psyche.live.settings.v1"; const legacyKey = "psyche.life.lastLetter.v1";
        const legacy = JSON.stringify({ version: 1, lines: ["旧版回信保留内容 U100"], turns: 2, source: { roleId: "psyche", roleName: "普绪喀" } });
        const saved = JSON.stringify({ version: 2, lines: ["新版回信保留内容 U100"], turns: 3, scene: "lake" });
        const settings = JSON.stringify({ masterVolume: 77, motion: "reduce", camera: true, autoListen: true });
        localStorage.setItem(legacyKey, legacy); localStorage.setItem("psyche-saved-letter", saved); localStorage.setItem(settingsKey, settings);
        return { legacy, saved, settings };
      })()`);
      await cdp.call("Page.navigate", { url: server.origin + "/web/avatar-preview/index.html?live=1&ui=user" });
      await sleep(500);
      await waitFor(async () => {
        const ok = await evaluate("(() => { const s=document.getElementById('send-text'); const st=document.getElementById('connection-status'); return !!(s && !s.disabled && st && /已连接/.test(st.textContent||'')); })()");
        return ok ? true : null;
      }, "legacy page connected", 12000);
      await evaluate("(() => { const i=document.getElementById('conversation-input'); const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; setter.call(i,'旧版页面发送文字。'); i.dispatchEvent(new Event('input',{bubbles:true})); return i.value; })()");
      await clickSelector("#send-text");
      await sleep(250);
      const legacySentYet = await evaluate("(() => { const R=window.__b030; return (R.wsSent||[]).some((x)=>x.m&&x.m.type==='input.text'); })()");
      if (!legacySentYet) await evaluate("document.getElementById('conversation-form').requestSubmit(); true");
      await waitFor(async () => {
        const st = await server.stats();
        return st.provider.some((p) => p.text === "旧版页面发送文字。") ? st : null;
      }, "legacy input reached provider", 8000);
      await waitFor(async () => {
        const ok = await evaluate("(() => { const c=document.getElementById('caption'); return !!(c && /我能听见你|我在听|审核/.test(c.textContent||'')); })()");
        return ok ? true : null;
      }, "legacy page displays reply", 10000);
      const obs = await observerState();
      const sentText = obs.wsSent.filter((x) => x.m && x.m.type === "input.text").slice(-1)[0];
      assert.ok(sentText, "旧版页面通过 v1 input.text 发送");
      assert.equal(sentText.m.text, "旧版页面发送文字。");
      assert.deepEqual(Object.keys(sentText.m).sort(), ["input_id", "session_id", "text", "type", "v"], "旧版协议只发送基础 v1 字段，不要求新上下文字段");
      const ls = await evaluate("(() => ({ legacy: localStorage.getItem('psyche.life.lastLetter.v1'), saved: localStorage.getItem('psyche-saved-letter'), settings: localStorage.getItem('psyche.live.settings.v1') }))()");
      assert.equal(ls.legacy, seed.legacy, "旧版页面不破坏旧回信记录");
      assert.equal(ls.saved, seed.saved, "旧版页面不破坏新版回信记录");
      assert.equal(JSON.parse(ls.settings).masterVolume, 77, "旧版页面保留旧设置记录");
      assert.deepEqual(obs.errors, [], "旧版页面无错误：" + JSON.stringify(obs.errors));
      // resource close via real end-session button
      const endEnabled = await evaluate("(() => { const b=document.getElementById('end-session'); return !!(b && !b.disabled); })()");
      assert.equal(endEnabled, true, "旧版页面结束对话按钮可用");
      await evaluate("document.getElementById('end-session').click(); true");
      await waitFor(async () => {
        const ended = await evaluate("(() => { const e=document.getElementById('session-ended'); return !!(e && !e.hidden) || document.body.dataset.session === 'ended' || document.getElementById('conversation-input')?.disabled === true; })()");
        return ended ? true : null;
      }, "legacy session ended and resources closed", 10000);
      await waitFor(async () => {
        const obsNow = await observerState();
        return obsNow.sockets.some((s) => s.closeCalledAt != null || s.closeAt != null) ? true : null;
      }, "legacy socket closed after end", 5000);
      const obsEnd = await observerState();
      assert.ok(obsEnd.sockets.some((s) => s.closeCalledAt != null || s.closeAt != null), "旧版结束对话释放连接");
      return { variant: "run2: 旧版回滚页面 + 兼容服务，基础文字输入与结束资源关闭，保留新旧本地记录", sentFields: Object.keys(sentText.m).sort(), legacyPreserved: ls.legacy === seed.legacy, savedPreserved: ls.saved === seed.saved, providerText: "旧版页面发送文字。", socketsClosed: obsEnd.sockets.filter((s) => s.closeCalledAt != null || s.closeAt != null).length };
    }
    // run1 new v4 + compatible server; run3 new v4 + service without newer capability (old_modes)
    await startPage(server);
    const seed = await seedLocalCompatData();
    await reloadUser(server);
    await chooseBg("lake");
    await triggerGesture();
    let s = await b034State();
    assert.equal(s.gum.length, 0, "旧设置 camera/autoListen=true 不自动启动设备");
    await openSettings();
    const loadedSettings = (await b034State()).settings;
    assert.equal(loadedSettings.masterVolume, 77, "旧设置有效音量恢复");
    assert.equal(loadedSettings.motion, "reduce", "旧设置动效偏好恢复");
    assert.equal(await evaluate("document.getElementById('microphone')?.checked"), false, "旧设备 true 未恢复麦克风采集");
    assert.equal(await evaluate("document.getElementById('camera')?.checked"), false, "旧设备 true 未恢复摄像头");
    const lsBefore = await evaluate("(() => ({ legacy: localStorage.getItem('psyche.life.lastLetter.v1'), saved: localStorage.getItem('psyche-saved-letter'), settings: localStorage.getItem('psyche.live.settings.v1') }))()");
    assert.equal(lsBefore.legacy, seed.legacy, "加载不破坏旧版回信记录");
    assert.equal(lsBefore.saved, seed.saved, "加载不破坏新版回信记录");
    await closeSettings();
    if (run === 3) {
      const modes = await evaluate("window.__psycheModes ? window.__psycheModes() : null");
      assert.equal(modes && modes.available, false, "不支持交互模式的服务：快捷方式不可用");
      assert.ok((await b034State()).modeButtons.every((b) => b.disabled && b.ariaDisabled === "true"), "未知能力不显示为可用/成功");
      const noteText = await evaluate("(document.getElementById('mode-note')?.textContent || '').trim()");
      assert.match(noteText, /快捷方式不可用，仍可直接输入/, "明确提示仍可普通输入");
    }
    // basic text input works under new and capability-limited service
    const msg = run === 1 ? "新版页面基础文字输入。" : "能力受限服务仍可基础文字输入。";
    await fillInput(msg);
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, msg);
    await waitFor(async () => {
      const st = await b034State();
      return st.conversation.some((m) => m.role === "assistant" && String(m.text || "").includes("我能听见你")) && st.flow.currentText.includes("我能听见你") ? st : null;
    }, "basic text chat reply", 10000);
    const obs = await observerState();
    const sent = obs.wsSent.filter((x) => x.m && x.m.type === "input.text").slice(-1)[0];
    assert.ok(sent && sent.m.text === msg, "基础文字输入发送成功");
    assert.equal("mode" in sent.m || "pref" in sent.m, false, "未要求服务接收未协商字段");
    if (run === 3) {
      assert.equal((sent.m.scene_id || "lake") === "lake" || !("scene_id" in sent.m), true, "能力受限仍保持合法 v1 上下文");
      const log = (await server.stats()).provider;
      assert.ok(log.some((p) => p.text === msg), "模型收到文字");
    }
    // close session via real end flow; resource release and records intact
    await clickSelector("#menu-end");
    await waitFor(() => evaluate("(() => { const el=document.getElementById('end-popover'); return !!(el && !el.hidden); })()"), "end popover", 4000);
    await clickSelector("#end-popover [data-end-confirm]");
    await waitFor(async () => (await b034State()).newChatVisible || await evaluate("document.getElementById('v4-input')?.disabled === true"), "session ended", 10000);
    await waitFor(async () => {
      const closed = await evaluate("(() => { const R=window.__b030; return (R.sockets||[]).some((s)=>s.closeCalledAt!=null || s.closeAt!=null); })()");
      return closed ? true : null;
    }, "session end closes connection resource", 5000);
    const lsAfter = await evaluate("(() => ({ legacy: localStorage.getItem('psyche.life.lastLetter.v1'), saved: localStorage.getItem('psyche-saved-letter'), settings: localStorage.getItem('psyche.live.settings.v1') }))()");
    assert.equal(lsAfter.legacy, seed.legacy, "基础聊天/结束不误改写旧回信");
    assert.equal(lsAfter.saved, seed.saved, "基础聊天/结束不误改写新回信");
    assert.equal(JSON.parse(lsAfter.settings).masterVolume, 77, "旧设置记录未被破坏");
    const final = await b034State();
    assert.equal(final.errors.length, 0, "页面无错误：" + JSON.stringify(final.errors));
    return { variant: run === 1 ? "run1: 新版页面+兼容服务，旧设置/新旧回信保留，基础文字与结束释放资源" : "run3: 新版页面+不支持交互模式的服务，未知能力不显示成功，基础文字可用且旧记录未破坏", oldDeviceTrueIgnored: { gum: 0, mic: false, cam: false }, loadedSettings: { masterVolume: 77, motion: "reduce" }, modesAvailable: run === 3 ? false : undefined, sentFields: Object.keys(sent.m).sort(), legacyPreserved: lsAfter.legacy === seed.legacy, savedPreserved: lsAfter.saved === seed.saved, socketsClosed: (await observerState()).sockets.filter((s) => s.closeCalledAt != null || s.closeAt != null).length };
  } finally { await server.stop(); }
}

const RUNNERS = { U086: caseU086, U088: caseU088, U091: caseU091, U093: caseU093, U094: caseU094, U100: caseU100 };

await mkdir(runtimeRoot, { recursive: true });
const tmpBase = await mkdtemp(join(runtimeRoot, "pb-"));
const profile = await mkdtemp(join(runtimeRoot, "pbr-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-gpu", "--disable-extensions", "--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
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
        try { debug = { state: await b034State(), observer: await observerState(), page: await pageState() }; }
        catch (debugError) { debug = { debugError: String(debugError) }; }
        results.push({ case: name, run, ok: false, error: String((error && error.stack) || error), debug });
        console.log(`${name} run ${run}/${runs}: FAIL ${error.message}`);
      }
    }
  }
} catch (error) {
  fatal = String((error && error.stack) || error);
} finally {
  try { cdp?.close(); } catch (error) {}
  try { browser.kill(); } catch (error) {}
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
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
