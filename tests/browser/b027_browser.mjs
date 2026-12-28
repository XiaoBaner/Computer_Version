// B027 real-browser acceptance: production v4 page in headless Chrome via CDP.
// Real Flask app, WebSocket transport, live-session, connection.mjs, devices.mjs
// and v4 UI are used. Only the dialogue/TTS/ASR backends are deterministic fixtures.
// Covers U009 (runs=5), U010 (5), U011 (5), U012 (3), U013 (3), U014 (3) = 24 runs.
//
// Usage: node tests/browser/b027_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U009] [--chrome=<path>] [--runtime=<dir>]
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
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B027_RUNTIME || join(tmpdir(), "psyche-b027-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { U009: 5, U010: 5, U011: 5, U012: 3, U013: 3, U014: 3 };
const cases = args.case ? [args.case] : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b027_server.py")), "缺少 b027_server.py");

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
  const R = window.__b027 = {
    fetches: [], sockets: [], socketHandles: [], wsSent: [], wsMessages: [], wsDropped: [],
    injected: [], sendThrows: [], errors: [], gum: [], gumLate: [], tracks: [], trackStops: [],
    inputEvents: [], dialogs: [], keyEvents: [],
    muteServer: false, throwNextTextSend: false, duplicateInputId: "", duplicateRemaining: 0,
    delayGum: false, pendingGum: null,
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
      const rec = { id: R.sockets.length, url: String(wsArgs[0]), at: performance.now(), openAt: null, closeAt: null };
      R.sockets.push(rec);
      this.__b027Rec = rec;
      R.socketHandles.push({ sock: this, rec });
      this.addEventListener("open", () => { rec.openAt = performance.now(); });
      this.addEventListener("close", () => { rec.closeAt = performance.now(); });
    }
    send(payload) {
      let m = null;
      try { m = JSON.parse(payload); } catch (error) { /* ignore */ }
      if (m && m.type === "input.text" && R.throwNextTextSend) {
        R.throwNextTextSend = false;
        R.sendThrows.push({ at: performance.now(), m });
        throw new Error("simulated transport send failure");
      }
      if (m) R.wsSent.push({ socket: this.__b027Rec ? this.__b027Rec.id : -1, at: performance.now(), m });
      return super.send(payload);
    }
    addEventListener(type, listener, options) {
      if (type !== "message" || typeof listener !== "function") return super.addEventListener(type, listener, options);
      const self = this;
      const rec = this.__b027Rec || { id: -1 };
      const wrapped = function (event) {
        let m = null;
        try { m = JSON.parse(event.data); } catch (error) { /* ignore */ }
        if (m) R.wsMessages.push({ socket: rec.id, at: performance.now(), m });
        if (m && R.muteServer) {
          R.wsDropped.push({ socket: rec.id, at: performance.now(), type: m.type, input_id: m.input_id });
          return;
        }
        let result;
        try { result = listener.call(this, event); }
        catch (error) { R.errors.push("listener: " + String(error)); }
        if (m && m.type === "transcript" && m.is_final
          && R.duplicateInputId && m.input_id === R.duplicateInputId && R.duplicateRemaining > 0) {
          R.duplicateRemaining -= 1;
          const raw = event.data;
          setTimeout(() => {
            R.injected.push({ socket: rec.id, at: performance.now(), type: m.type, input_id: m.input_id });
            try { listener.call(self, new MessageEvent("message", { data: raw })); }
            catch (error) { R.errors.push("duplicate: " + String(error)); }
          }, 50);
        }
        return result;
      };
      return super.addEventListener(type, wrapped, options);
    }
  };
  R.killLatestSocket = function () {
    const handles = R.socketHandles.slice().reverse();
    for (const handle of handles) {
      if (handle.sock.readyState === 1 || handle.sock.readyState === 0) {
        handle.sock.close();
        return handle.rec.id;
      }
    }
    return -1;
  };
  function instrumentStream(stream) {
    for (const track of stream.getTracks()) {
      R.tracks.push(track);
      try {
        const origStop = track.stop.bind(track);
        track.stop = function () {
          R.trackStops.push({ kind: track.kind, at: performance.now() });
          return origStop();
        };
      } catch (error) {
        try {
          Object.defineProperty(track, "stop", {
            configurable: true,
            value: function () {
              R.trackStops.push({ kind: track.kind, at: performance.now() });
              return origStop();
            },
          });
        } catch (inner) { /* ignore */ }
      }
    }
    return stream;
  }
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (constraints) {
      R.gum.push({ at: performance.now(), constraints: JSON.parse(JSON.stringify(constraints || {})) });
      if (R.delayGum) {
        return new Promise((resolve, reject) => {
          R.pendingGum = { resolve, reject, constraints, at: performance.now() };
        });
      }
      return original(constraints).then(instrumentStream);
    };
    R.releaseGum = function () {
      const pending = R.pendingGum;
      R.pendingGum = null;
      if (!pending) return false;
      original(pending.constraints).then((stream) => {
        R.gumLate.push({ at: performance.now() });
        pending.resolve(instrumentStream(stream));
      }, pending.reject);
      return true;
    };
  }
  function recordInput(event) {
    const target = event.target;
    if (target && target.id === "v4-input") {
      R.inputEvents.push({
        type: event.type, at: performance.now(), value: String(target.value || ""),
        selectionStart: target.selectionStart, selectionEnd: target.selectionEnd,
        isComposing: !!event.isComposing, data: event.data ?? null,
      });
    }
  }
  for (const type of ["input", "compositionstart", "compositionupdate", "compositionend"]) {
    document.addEventListener(type, recordInput, true);
  }
  document.addEventListener("keydown", (event) => {
    if (event.target && event.target.id === "v4-input") {
      R.keyEvents.push({
        at: performance.now(), key: event.key, isComposing: !!event.isComposing,
        keyCode: event.keyCode, defaultPrevented: event.defaultPrevented,
      });
    }
  }, true);
  const origShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function (...modalArgs) {
    try { R.dialogs.push({ id: this.id || "", className: this.className || "", at: performance.now(), via: "showModal" }); }
    catch (error) { /* ignore */ }
    return origShowModal.apply(this, modalArgs);
  };
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { R.errors.push("rejection: " + String(event.reason)); });
}

let cdp;
let evaluate;

async function setViewport(width = 1600, height = 900) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function screenshot(label) {
  if (!shotsDir) return null;
  const reply = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 72 });
  const path = join(shotsDir, label + ".jpg");
  await writeFile(path, Buffer.from(reply.data, "base64"));
  return path;
}

async function pageState() {
  return evaluate(`(() => {
    const text = (id) => { const el = document.getElementById(id); return el ? (el.innerText || el.textContent || "").trim() : null; };
    const input = document.getElementById('v4-input');
    const brand = document.getElementById('brand-status');
    const endPop = document.getElementById('end-popover');
    const letter = document.querySelector('dialog.letter-wrap');
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const activeTracks = [];
    for (const track of (window.__b027?.tracks || [])) {
      if (track.readyState === 'live') activeTracks.push({ kind: track.kind, readyState: track.readyState });
    }
    const conv = typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [];
    const life = window.__psycheSceneLife;
    return {
      url: location.href,
      brand: text('brand-status'),
      stateText: text('state-text'),
      inputValue: input ? input.value : null,
      inputPlaceholder: input ? input.placeholder : null,
      inputDisabled: input ? input.disabled : null,
      inputHidden: input ? input.hidden : null,
      inputSelectionStart: input ? input.selectionStart : null,
      inputSelectionEnd: input ? input.selectionEnd : null,
      inputScrollLeft: input ? input.scrollLeft : null,
      inputUnsent: input ? (input.dataset.unsent || '') : null,
      sendDisabled: document.getElementById('v4-send') ? document.getElementById('v4-send').disabled : null,
      draftStatus: text('draft-status'),
      draftStatusVisible: visible(document.getElementById('draft-status')),
      dockEnded: document.getElementById('dock') ? document.getElementById('dock').classList.contains('ended') : null,
      newChatVisible: visible(document.getElementById('v4-new-chat')),
      newChatText: text('v4-new-chat'),
      menuEndText: text('menu-end'),
      menuEndVisible: visible(document.getElementById('menu-end')),
      unsentPanelVisible: visible(document.getElementById('unsent-panel')),
      unsentPanelText: text('unsent-panel'),
      unsentItems: Array.from(document.querySelectorAll('#unsent-list li')).map((li) => ({
        id: li.dataset.unsentId || '',
        text: (li.querySelector('.unsent-text')?.textContent || li.innerText || '').trim(),
      })),
      unsentMergeVisible: visible(document.getElementById('unsent-merge')),
      unsentMergeText: text('unsent-merge'),
      endPopoverVisible: visible(endPop),
      endPopoverText: endPop ? (endPop.innerText || endPop.textContent || '').trim() : null,
      endStatusText: endPop && endPop.querySelector('[data-end-status]') ? (endPop.querySelector('[data-end-status]').innerText || endPop.querySelector('[data-end-status]').textContent || '').trim() : null,
      letterCount: document.querySelectorAll('dialog.letter-wrap').length,
      letterOpen: !!(letter && letter.open),
      letterText: letter ? (letter.innerText || letter.textContent || '').trim() : null,
      letterTimeText: letter && letter.querySelector('time') ? (letter.querySelector('time').textContent || '').trim() : null,
      micChecked: document.getElementById('microphone') ? document.getElementById('microphone').checked : null,
      micLabel: text('v4-mic-label'),
      micPressed: document.getElementById('v4-mic') ? document.getElementById('v4-mic').getAttribute('aria-pressed') : null,
      micDisabled: document.getElementById('v4-mic') ? document.getElementById('v4-mic').disabled : null,
      camChecked: document.getElementById('camera') ? document.getElementById('camera').checked : null,
      camLabel: text('v4-cam-label'),
      deviceStatus: text('device-status'),
      speakPressed: document.getElementById('v4-speak') ? document.getElementById('v4-speak').getAttribute('aria-pressed') : null,
      activeTracks,
      conversation: conv,
      historyVisible: visible(document.getElementById('history-popover')),
      hasReloadMarker: window.__b027NoReload === 'kept',
      lastLetterTurns: life && life.lastLetter ? (life.lastLetter()?.turns ?? null) : null,
      sceneEndedState: life && life.state ? (() => { const s = life.state(); return { ended: s.ended, flags: s.flags, events: s.events.length, engineState: s.engineState }; })() : null,
      errors: (window.__b027?.errors || []).slice(),
    };
  })()`);
}

async function observerState() {
  return evaluate(`(() => {
    const R = window.__b027 || {};
    const sockets = (R.sockets || []).slice();
    const tracks = (R.tracks || []).map((t) => ({ kind: t.kind, readyState: t.readyState }));
    return {
      fetches: (R.fetches || []).map((f) => ({ url: f.url, method: f.method, at: f.at, doneAt: f.doneAt, status: f.status, error: f.error })),
      sockets,
      activeSockets: sockets.filter((s) => s.openAt && !s.closeAt).length,
      wsSent: (R.wsSent || []).slice(),
      wsMessages: (R.wsMessages || []).slice(),
      wsDropped: (R.wsDropped || []).slice(),
      injected: (R.injected || []).slice(),
      sendThrows: (R.sendThrows || []).slice(),
      errors: (R.errors || []).slice(),
      gum: (R.gum || []).slice(),
      gumLate: (R.gumLate || []).slice(),
      pendingGum: !!R.pendingGum,
      tracks,
      trackStops: (R.trackStops || []).slice(),
      inputEvents: (R.inputEvents || []).slice(),
      keyEvents: (R.keyEvents || []).slice(),
      dialogs: (R.dialogs || []).slice(),
      muteServer: !!R.muteServer,
      duplicateRemaining: R.duplicateRemaining || 0,
    };
  })()`);
}

async function fillInput(value) {
  return evaluate(`(() => {
    const input = document.getElementById('v4-input');
    input.disabled = false;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(value)}, inputType: 'insertText' }));
    return input.value;
  })()`);
}

async function setDraftFingerprint(value, start, end, scroll = 0) {
  return evaluate(`(() => {
    const input = document.getElementById('v4-input');
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(value)}, inputType: 'insertText' }));
    input.focus();
    input.setSelectionRange(${Number(start)}, ${Number(end)});
    input.scrollLeft = ${Number(scroll)};
    return {
      value: input.value, selectionStart: input.selectionStart, selectionEnd: input.selectionEnd,
      scrollLeft: input.scrollLeft, scrollWidth: input.scrollWidth, clientWidth: input.clientWidth,
    };
  })()`);
}

async function pressEnter() {
  await evaluate("document.getElementById('v4-input').focus()");
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function pressEscape() {
  const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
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

async function startServer(mode, baseDir) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b027_server.py"), mode], {
    cwd: root, env: { ...process.env, PSYCHE_B027_TMP: runtimeRoot },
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
  await waitFor(() => evaluate("!!(document.getElementById('v4-input') && window.__b027)"), "page shell", 12000);
}

async function waitModule() {
  await waitShell();
  await waitFor(() => evaluate("!!(window.__psycheClockWeather && document.getElementById('scenery-choice'))"), "module initialized", 12000);
}

async function waitOnline(minSockets = 1, timeout = 12000) {
  return waitFor(async () => {
    const state = await evaluate(`(() => {
      const R = window.__b027 || {};
      const sockets = R.sockets || [];
      const active = sockets.filter((s) => s.openAt && !s.closeAt);
      const last = sockets[sockets.length - 1];
      return {
        brand: (document.getElementById('brand-status')?.innerText || '').trim(),
        socketCount: sockets.length,
        active: active.length,
        lastOpen: !!(last && last.openAt && !last.closeAt),
      };
    })()`);
    return state.socketCount >= minSockets && state.active === 1 && state.lastOpen && /已连接/.test(state.brand) ? state : null;
  }, "connection online #" + minSockets, timeout);
}

async function waitGreeting(timeout = 12000) {
  await waitFor(async () => {
    const R = await observerState();
    const hasReply = R.wsMessages.some((x) => x.m && x.m.type === "reply.text");
    return hasReply || (await evaluate("(document.getElementById('flow-current')?.textContent || '').trim()"));
  }, "greeting reply", timeout);
}

async function waitOffline(timeout = 8000) {
  return waitFor(async () => {
    const state = await pageState();
    const obs = await observerState();
    return obs.activeSockets === 0 && /重连|连接中断/.test(state.brand || "") ? { state, obs } : null;
  }, "connection offline", timeout);
}

async function startPage(server, extraFlags = []) {
  await cdp.call("Page.navigate", { url: server.origin + "/user" });
  await waitModule();
  await waitOnline(1);
  await waitGreeting();
  await sleep(150);
}

function inputTexts(obs) {
  return obs.wsSent.filter((x) => x.m && x.m.type === "input.text").map((x) => ({ socket: x.socket, at: x.at, ...x.m }));
}

function userMessages(state) {
  return (state.conversation || []).filter((m) => m.role === "user");
}

async function waitSentCount(count, timeout = 8000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const obs = await observerState();
    if (inputTexts(obs).length >= count) return obs;
    await sleep(30);
  }
  const obs = await observerState();
  throw new Error("Timed out waiting for input.text count " + count + " (got " + inputTexts(obs).length + ")");
}

// ------------------------------------------------------------------ U009
async function imeSetup() {
  await evaluate(`(() => {
    window.__b027Ime = {
      input() { return document.getElementById('v4-input'); },
      composition(type, data) {
        const input = this.input();
        input.dispatchEvent(new CompositionEvent(type, { bubbles: true, cancelable: false, data }));
      },
      value(v, composing) {
        const input = this.input();
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
        setter.call(input, v);
        input.dispatchEvent(new InputEvent('input', {
          bubbles: true, cancelable: false, data: v, inputType: 'insertCompositionText', isComposing: !!composing,
        }));
        return input.value;
      },
      enter(composing, keyCode) {
        const input = this.input();
        const ev = new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: !!composing,
        });
        try {
          Object.defineProperty(ev, 'keyCode', { value: keyCode });
          Object.defineProperty(ev, 'which', { value: keyCode });
        } catch (error) {}
        const notCancelled = input.dispatchEvent(ev);
        return { accepted: notCancelled, defaultPrevented: ev.defaultPrevented, isComposing: ev.isComposing, keyCode: ev.keyCode };
      },
    };
  })()`);
}

async function caseU009(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await startPage(server);
    await imeSetup();
    const prefixes = ["今天想", "我想先聊聊", "刚才那阵风", "傍晚散步时", "如果慢慢说"];
    const fulls = [
      "今天想聊聊散步时看到的那棵树",
      "我想先聊聊今天读到的一小段文字",
      "刚才那阵风吹过来的时候很舒服",
      "傍晚散步时我注意到路边的一盏灯",
      "如果慢慢说的话，我想先讲一个虚构的小故事",
    ];
    const prefix = prefixes[run - 1];
    const full = fulls[run - 1];
    const trace = [];
    const checkNoSend = async (label) => {
      const obs = await observerState();
      const sent = inputTexts(obs).filter((x) => x.text === prefix || x.text === full);
      assert.equal(sent.length, 0, "no send during composition: " + label);
      trace.push({ step: label, sent: sent.length });
    };
    await evaluate("document.getElementById('v4-input').focus()");
    await evaluate("window.__b027Ime.composition('compositionstart', '')");
    await evaluate(`window.__b027Ime.value(${JSON.stringify(prefix)}, true)`);
    await checkNoSend("start+partial");

    let mode = "";
    if (run === 1) {
      const k = await evaluate("window.__b027Ime.enter(true, 229)");
      trace.push({ step: "ime-enter-isComposing", key: k });
      assert.equal(k.defaultPrevented, false, "IME Enter must not be cancelled/redirected to send");
      await checkNoSend("enter-isComposing");
      await evaluate(`window.__b027Ime.composition('compositionend', ${JSON.stringify(full)})`);
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full)}, false)`);
      await clickSelector("#v4-send");
      mode = "ime Enter (isComposing) selects, click sends";
    } else if (run === 2) {
      const k = await evaluate("window.__b027Ime.enter(false, 229)");
      trace.push({ step: "ime-enter-229", key: k });
      assert.equal(k.defaultPrevented, false, "keyCode 229 Enter must not be cancelled/redirected to send");
      await checkNoSend("enter-keyCode229");
      await evaluate(`window.__b027Ime.composition('compositionend', ${JSON.stringify(full)})`);
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full)}, false)`);
      await pressEnter();
      mode = "keyCode 229 Enter selects, real Enter sends";
    } else if (run === 3) {
      const k1 = await evaluate("window.__b027Ime.enter(true, 229)");
      trace.push({ step: "ime-enter-1", key: k1 });
      await checkNoSend("enter-1");
      await evaluate(`window.__b027Ime.composition('compositionupdate', ${JSON.stringify(full.slice(0, 6))})`);
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full.slice(0, 6))}, true)`);
      const k2 = await evaluate("window.__b027Ime.enter(true, 229)");
      trace.push({ step: "ime-enter-2", key: k2 });
      await checkNoSend("enter-2");
      await evaluate(`window.__b027Ime.composition('compositionend', ${JSON.stringify(full)})`);
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full)}, false)`);
      await clickSelector("#v4-send");
      mode = "multi-cycle composition, click sends";
    } else if (run === 4) {
      await evaluate("window.__b027Ime.composition('compositionend', '')");
      await evaluate("window.__b027Ime.value('', false)");
      await evaluate("window.__b027Ime.composition('compositionstart', '')");
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full.slice(0, 4))}, true)`);
      const k1 = await evaluate("window.__b027Ime.enter(true, 229)");
      trace.push({ step: "second-cycle-enter", key: k1 });
      await checkNoSend("second-cycle");
      await evaluate(`window.__b027Ime.composition('compositionend', ${JSON.stringify(full)})`);
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full)}, false)`);
      await pressEnter();
      mode = "two composition cycles, real Enter sends";
    } else {
      await evaluate(`window.__b027Ime.composition('compositionend', ${JSON.stringify(full)})`);
      await evaluate(`window.__b027Ime.value(${JSON.stringify(full)}, false)`);
      const k = await evaluate("window.__b027Ime.enter(false, 229)");
      trace.push({ step: "post-composition-229", key: k });
      assert.equal(k.defaultPrevented, false, "keyCode 229 after compositionend still must not send");
      await checkNoSend("post-229");
      await pressEnter();
      mode = "post-composition keyCode 229 guarded, real Enter sends";
    }

    const obsAfter = await waitSentCount(1);
    await sleep(350);
    const finalObs = await observerState();
    const finalState = await pageState();
    const sent = inputTexts(finalObs);
    assert.equal(sent.length, 1, "exactly one input.text after confirmed send");
    assert.equal(sent[0].text, full, "server received the complete committed text, not a truncated composition");
    assert.equal(sent.some((x) => x.text === prefix), false, "no partial composition frame was sent");
    assert.equal(finalState.inputValue, "", "input cleared after send");
    assert.equal(finalObs.errors.length, 0, "no page errors: " + JSON.stringify(finalObs.errors));
    assert.equal(finalObs.keyEvents.some((k) => k.defaultPrevented && k.key === "Enter" && (k.isComposing || k.keyCode === 229)), false,
      "composition Enter was never redirected to send");
    return {
      variant: mode, prefix, full, trace,
      sent: sent.map((x) => ({ at: x.at, text: x.text, input_id: x.input_id })),
      inputEvents: finalObs.inputEvents.length,
      keyEvents: finalObs.keyEvents.slice(-8),
      inputValue: finalState.inputValue,
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U010
async function caseU010(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await startPage(server);
    const A = ["今天想说说傍晚的云", "第一条还没收到确认的话", "我想分享一件小小的虚构事", "请听我说完这第一句", "这条消息需要重连后补发"][run - 1];
    const B = [
      "草稿乙：这一段还没有提交，光标留在中间不动。",
      "Draft B with English 123 and a long tail to keep the selection stable. ".repeat(5),
      "还没发出去的草稿，包含逗号、句号，以及一些空格。".repeat(3),
      "草稿B——测试选区在开头附近；它不应该被重连清掉。".repeat(4),
      "多轮重连下仍然保留的草稿 B，带有 emoji 🌙 和数字 2026。".repeat(3),
    ][run - 1];
    const baseProvider = (await server.stats()).provider.filter((p) => p.text === A).length;
    await evaluate("window.__b027.muteServer = true");
    await fillInput(A);
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.some((x) => x.m && x.m.type === "transcript" && x.m.is_final && x.m.text === A);
    }, "server confirmation for A (dropped from page)", 8000);
    await waitFor(async () => (await server.stats()).provider.filter((p) => p.text === A).length === baseProvider + 1,
      "provider handled A once", 8000);
    await sleep(150);
    const midObs = await observerState();
    const sentA = inputTexts(midObs).filter((x) => x.text === A);
    assert.equal(sentA.length, 1, "A sent once");
    const AId = sentA[0].input_id;
    assert.match(AId, /^[0-9a-f-]{36}$/i, "anonymous input_id looks like a UUID");
    const droppedA = midObs.wsDropped.filter((d) => d.type === "transcript" && d.input_id === AId);
    assert.ok(droppedA.length >= 1, "A confirmation was withheld (simulated lost ack)");

    const selStart = [4, 7, 2, 0, 10][run - 1];
    const selEnd = [Math.min(B.length, 19), Math.min(B.length, 80), Math.min(B.length, 30), Math.min(B.length, 12), Math.min(B.length, 90)][run - 1];
    const draft = await setDraftFingerprint(B, selStart, selEnd, [0, 18, 7, 25, 12][run - 1]);
    assert.equal(draft.value, B, "draft B written");

    // Simulate an unexpected transport drop, not a user end.
    const killed = await evaluate("window.__b027.killLatestSocket()");
    assert.ok(killed >= 0, "killed an open socket");
    await waitOffline();
    const offlineState = await pageState();
    assert.ok(/连接中断|重连/.test(offlineState.inputPlaceholder || ""), "offline placeholder shown");
    await evaluate(`(() => {
      const R = window.__b027;
      R.muteServer = false;
      R.duplicateInputId = ${JSON.stringify(AId)};
      R.duplicateRemaining = 1;
    })()`);
    await waitOnline(2, 12000);
    await waitFor(async () => {
      const obs = await observerState();
      return inputTexts(obs).filter((x) => x.text === A).length >= 2;
    }, "A replayed after reconnect", 8000);
    await waitFor(async () => {
      const obs = await observerState();
      return obs.injected.filter((x) => x.input_id === AId).length >= 1;
    }, "duplicate confirmation delivered to page", 8000);
    await sleep(450);

    const finalObs = await observerState();
    const finalState = await pageState();
    const stats = await server.stats();
    const sent = inputTexts(finalObs);
    const sentAAll = sent.filter((x) => x.text === A);
    assert.equal(sentAAll.length, 2, "A sent once initially and replayed once on the same session");
    assert.equal(sentAAll[0].input_id, AId, "original input_id preserved");
    assert.equal(sentAAll[1].input_id, AId, "replayed frame keeps the original input_id");
    assert.equal(sentAAll[0].socket, 0, "first frame on first socket");
    assert.equal(sentAAll[1].socket, 1, "replay on the reconnected socket");
    const ctxA = (m) => ({ scene_id: m.scene_id, discovered: m.discovered, object_id: m.object_id, environment: m.environment });
    assert.deepEqual(ctxA(sentAAll[0]), ctxA(sentAAll[1]), "replay preserves the original context snapshot");
    assert.equal(sent.filter((x) => x.text === B).length, 0, "draft B was never sent or given an input_id");
    assert.equal(finalObs.wsSent.some((x) => (x.m.input_id && x.m.text === B) || x.m.text === B), false, "no frame carries draft B");
    assert.equal(stats.provider.filter((p) => p.text === A).length, baseProvider + 1, "server generated A only once despite duplicate confirmation");
    assert.equal(userMessages(finalState).filter((m) => m.text === A).length, 1, "conversation history contains A exactly once");
    assert.equal(finalState.inputValue, B, "draft B content preserved by reconnect");
    assert.equal(finalState.inputSelectionStart, draft.selectionStart, "draft selectionStart preserved");
    assert.equal(finalState.inputSelectionEnd, draft.selectionEnd, "draft selectionEnd preserved");
    assert.equal(finalState.inputScrollLeft, draft.scrollLeft, "draft scrollLeft preserved");
    assert.equal(finalState.inputUnsent, "", "draft B was not marked as failed send");
    assert.equal(finalObs.errors.length, 0, "no page errors: " + JSON.stringify(finalObs.errors));
    const socketCount = finalObs.sockets.length;
    assert.ok(socketCount >= 2, "reconnected with a new socket");
    assert.equal(finalObs.activeSockets, 1, "one active socket after reconnect");
    return {
      variant: `selection ${draft.selectionStart}-${draft.selectionEnd}, duplicate confirmation x1`,
      AIdAlias: "anon-" + AId.slice(0, 8),
      inputIdMatched: sentAAll.every((x) => x.input_id === AId),
      sent: sent.map((x) => ({ socket: x.socket, at: x.at, type: x.type, text: x.text, input_id: x.input_id })),
      providerCallsForA: stats.provider.filter((p) => p.text === A).length - baseProvider,
      historyCountForA: userMessages(finalState).filter((m) => m.text === A).length,
      droppedConfirmations: finalObs.wsDropped.filter((d) => d.input_id === AId).length,
      injectedConfirmations: finalObs.injected.filter((d) => d.input_id === AId).length,
      draftFingerprintBefore: draft,
      draftFingerprintAfter: {
        value: finalState.inputValue, selectionStart: finalState.inputSelectionStart,
        selectionEnd: finalState.inputSelectionEnd, scrollLeft: finalState.inputScrollLeft,
      },
      draftMatched: finalState.inputValue === B && finalState.inputSelectionStart === draft.selectionStart
        && finalState.inputSelectionEnd === draft.selectionEnd && finalState.inputScrollLeft === draft.scrollLeft,
      offlinePlaceholder: offlineState.inputPlaceholder,
      sockets: finalObs.sockets,
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U011
async function restoreUnsent(action) {
  const first = await evaluate(`(() => {
    const item = document.querySelector('#unsent-list li');
    if (!item) return null;
    const btn = item.querySelector(${JSON.stringify(action === "restore" ? "[data-unsent-restore]" : "[data-unsent-discard]")});
    if (!btn) return null;
    const text = (item.querySelector('.unsent-text')?.textContent || '').trim();
    btn.click();
    return { id: item.dataset.unsentId || '', text };
  })()`);
  assert.ok(first, "unsent item action " + action + " available");
  await sleep(60);
  return first;
}

async function unsentClickByText(text, action) {
  const result = await evaluate(`(() => {
    const items = Array.from(document.querySelectorAll('#unsent-list li'));
    const item = items.find((li) => (li.querySelector('.unsent-text')?.textContent || '').trim() === ${JSON.stringify(text)});
    if (!item) return { ok: false, reason: 'missing' };
    const btn = item.querySelector(${JSON.stringify(action === "restore" ? "[data-unsent-restore]" : "[data-unsent-discard]")});
    if (!btn) return { ok: false, reason: 'no-button' };
    btn.click();
    return { ok: true, id: item.dataset.unsentId || '' };
  })()`);
  assert.equal(result.ok, true, "unsent action " + action + " on " + text + ": " + JSON.stringify(result));
  await sleep(80);
  return result;
}

async function caseU011(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await startPage(server);
    const A = ["第一条未确认消息甲", "未确认的第一条：窗外的云", "A 尚未确认的分享", "第一条待恢复文本", "甲：会话过期前未确认"][run - 1];
    const B = ["第二条未确认消息乙", "未确认的第二条：桌上的茶", "B 尚未确认的分享", "第二条待恢复文本", "乙：另一条未确认输入"][run - 1];
    const C = ["草稿丙：请保留这段原样。", "编辑区草稿 C，带标点！", "还没提交的 C 文本，不要覆盖。", "草稿内容 C：选择区和值都要保留", "C 草稿在过期后仍然留在编辑区"][run - 1];
    const oldStats = await server.stats();
    const oldSid = oldStats.bootstrap_sessions[0];
    assert.ok(oldSid, "initial bootstrap session recorded");
    await evaluate("window.__b027.muteServer = true");
    await fillInput(A);
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.some((x) => x.m && x.m.type === "transcript" && x.m.is_final && x.m.text === A);
    }, "A processed by server (ack withheld)", 8000);
    await fillInput(B);
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.some((x) => x.m && x.m.type === "transcript" && x.m.is_final && x.m.text === B);
    }, "B processed by server (ack withheld)", 8000);
    await sleep(120);
    const selStart = [2, 0, 5, 7, 3][run - 1];
    const selEnd = [Math.min(C.length, 10), Math.min(C.length, 6), Math.min(C.length, 12), Math.min(C.length, 15), Math.min(C.length, 9)][run - 1];
    const draft = await setDraftFingerprint(C, selStart, selEnd, [0, 4, 0, 9, 2][run - 1]);
    const beforeDelete = await observerState();
    assert.equal(inputTexts(beforeDelete).length, 2, "two unconfirmed inputs sent");

    // Real server session expiry: delete the session, then the auto-reconnect
    // presents the old session_id and receives SESSION_EXPIRED.
    await evaluate("window.__b027.muteServer = false");
    const deleteResult = await evaluate(`(async () => {
      const response = await fetch('/api/session/' + encodeURIComponent(${JSON.stringify(oldSid)}), {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      });
      return { status: response.status };
    })()`);
    assert.equal(deleteResult.status, 204, "real DELETE /api/session returned 204");

    await waitFor(async () => {
      const state = await pageState();
      return state.unsentPanelVisible && state.unsentItems.length === 2 ? state : null;
    }, "unsent panel lists both unconfirmed inputs", 10000);
    const expiredObs = await observerState();
    const expiredState = await pageState();
    const statsAtExpiry = await server.stats();
    const providerCountAtExpiry = (text) => statsAtExpiry.provider.filter((p) => p.text === text).length;
    assert.ok(expiredObs.wsMessages.some((x) => x.m && x.m.type === "session.error" && x.m.code === "SESSION_EXPIRED"),
      "old socket received real SESSION_EXPIRED");
    assert.ok(expiredObs.wsMessages.some((x) => x.m && x.m.type === "session.error" && x.m.code === "SESSION_EXPIRED" && x.m.session_id === oldSid),
      "SESSION_EXPIRED belongs to the old session");
    assert.deepEqual(expiredState.unsentItems.map((x) => x.text), [A, B], "both unconfirmed inputs are listed separately in order");
    assert.equal(expiredState.inputValue, C, "draft C preserved after SESSION_EXPIRED");
    assert.equal(expiredState.inputSelectionStart, draft.selectionStart, "draft selectionStart preserved after expiry");
    assert.equal(expiredState.inputSelectionEnd, draft.selectionEnd, "draft selectionEnd preserved after expiry");
    assert.equal(expiredState.inputScrollLeft, draft.scrollLeft, "draft scrollLeft preserved after expiry");

    await waitOnline(2, 12000);
    const statsAfter = await server.stats();
    assert.equal(statsAfter.bootstrap_requests, 2, "new session initialized once");
    const newSid = statsAfter.bootstrap_sessions[1];
    assert.ok(newSid && newSid !== oldSid, "new session id differs from old session id");
    const newPageId = statsAfter.bootstrap_pages[1];
    assert.ok(newPageId && newPageId !== statsAfter.bootstrap_pages[0], "new page instance id differs");
    const afterBootstrapObs = await observerState();
    const newSocketIndex = afterBootstrapObs.sockets.length - 1;
    const newSocketInputs = inputTexts(afterBootstrapObs).filter((x) => x.socket >= 1);
    assert.equal(newSocketInputs.length, 0, "no reconnect/new socket automatically received old text");
    assert.equal(afterBootstrapObs.sockets.length >= 2, true, "old socket closed and new socket opened");
    assert.equal(afterBootstrapObs.activeSockets, 1, "only one active socket after new session connected");
    const afterBootstrapState = await pageState();
    assert.equal(afterBootstrapState.inputValue, C, "draft C still preserved after new session connected");
    assert.deepEqual(afterBootstrapState.unsentItems.map((x) => x.text), [A, B], "unsent list survives new session connect");
    assert.equal((userMessages(afterBootstrapState)).length, 0, "new session history starts empty");
    await screenshot(`u011-run${run}-unsent-panel`);

    let trace = [];
    if (run === 1) {
      // restore with draft -> ask merge or cancel; cancel keeps draft and item.
      await unsentClickByText(A, "restore");
      let s = await pageState();
      assert.equal(s.unsentMergeVisible, true, "restore with non-empty draft asks merge or cancel");
      assert.ok((s.unsentMergeText || "").includes("合并") && (s.unsentMergeText || "").includes("取消"), "merge dialog offers merge/cancel");
      await evaluate("document.querySelector('[data-merge-cancel]').click()");
      await sleep(80);
      s = await pageState();
      assert.equal(s.inputValue, C, "cancel keeps draft unchanged");
      assert.equal(s.unsentMergeVisible, false, "merge dialog closed on cancel");
      assert.deepEqual(s.unsentItems.map((x) => x.text), [A, B], "cancel keeps both unsent items");
      await unsentClickByText(A, "restore");
      await sleep(60);
      await evaluate("document.querySelector('[data-merge-confirm]').click()");
      await sleep(80);
      s = await pageState();
      assert.ok(s.inputValue.includes(C) && s.inputValue.includes(A), "merge appends restored A to draft C: " + s.inputValue);
      assert.deepEqual(s.unsentItems.map((x) => x.text), [B], "restored item removed from list");
      await unsentClickByText(B, "discard");
      s = await pageState();
      assert.equal(s.unsentPanelVisible, false, "panel hidden after all items resolved");
      assert.equal(s.inputValue.includes(A) && s.inputValue.includes(C), true, "discard does not touch draft");
      trace = ["restore A -> cancel", "restore A -> merge", "discard B"];
    } else if (run === 2) {
      await unsentClickByText(A, "discard");
      let s = await pageState();
      assert.equal(s.inputValue, C, "discard A leaves draft C unchanged");
      assert.deepEqual(s.unsentItems.map((x) => x.text), [B], "only B remains");
      await unsentClickByText(B, "restore");
      assert.equal((await pageState()).unsentMergeVisible, true, "restore B asks merge with draft C");
      await evaluate("document.querySelector('[data-merge-confirm]').click()");
      await sleep(80);
      s = await pageState();
      assert.ok(s.inputValue.includes(C) && s.inputValue.includes(B), "merge appends B to C");
      assert.equal(s.unsentItems.length, 0, "no unsent items left");
      assert.equal(s.unsentPanelVisible, false, "panel hidden after B resolved");
      trace = ["discard A", "restore B -> merge"];
    } else if (run === 3) {
      await unsentClickByText(A, "restore");
      await evaluate("document.querySelector('[data-merge-cancel]').click()");
      await sleep(60);
      await unsentClickByText(A, "restore");
      await evaluate("document.querySelector('[data-merge-confirm]').click()");
      await sleep(60);
      let s = await pageState();
      assert.ok(s.inputValue.includes(C) && s.inputValue.includes(A), "A merged into draft");
      await unsentClickByText(B, "restore");
      assert.equal((await pageState()).unsentMergeVisible, true, "restore B asks merge again because draft now has content");
      await evaluate("document.querySelector('[data-merge-confirm]').click()");
      await sleep(80);
      s = await pageState();
      assert.ok(s.inputValue.includes(C) && s.inputValue.includes(A) && s.inputValue.includes(B), "C, A, B all merged");
      assert.equal(s.unsentItems.length, 0, "all items resolved");
      trace = ["restore A cancel", "restore A merge", "restore B merge"];
    } else if (run === 4) {
      // Empty the draft first so restore fills directly.
      await evaluate(`(() => {
        const input = document.getElementById('v4-input');
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
        setter.call(input, ''); input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '', inputType: 'deleteContentBackward' }));
      })()`);
      await unsentClickByText(A, "restore");
      let s = await pageState();
      assert.equal(s.unsentMergeVisible, false, "empty draft restore does not open merge dialog");
      assert.equal(s.inputValue, A, "restored A placed in editor");
      assert.equal(s.unsentItems.length, 1, "A removed from list, B remains");
      const focused = await evaluate("document.activeElement && document.activeElement.id");
      assert.equal(focused, "v4-input", "editor focused after direct restore");
      await unsentClickByText(B, "restore");
      assert.equal((await pageState()).unsentMergeVisible, true, "restoring B when restored A occupies editor asks merge");
      await evaluate("document.querySelector('[data-merge-confirm]').click()");
      await sleep(80);
      s = await pageState();
      assert.ok(s.inputValue.includes(A) && s.inputValue.includes(B), "A and B both in editor after merge");
      assert.equal(s.unsentItems.length, 0, "all items resolved");
      trace = ["restore A (empty draft)", "restore B -> merge"];
    } else {
      await unsentClickByText(B, "restore");
      await evaluate("document.querySelector('[data-merge-cancel]').click()");
      await sleep(60);
      await unsentClickByText(A, "discard");
      await unsentClickByText(B, "restore");
      await evaluate("document.querySelector('[data-merge-confirm]').click()");
      await sleep(80);
      const s = await pageState();
      assert.ok(s.inputValue.includes(C) && s.inputValue.includes(B), "B merged into C after cancelling once");
      assert.equal(s.unsentItems.length, 0, "all items resolved");
      trace = ["restore B cancel", "discard A", "restore B merge"];
    }

    const beforeManual = await observerState();
    const newInputsBefore = inputTexts(beforeManual).filter((x) => x.socket === newSocketIndex);
    assert.equal(newInputsBefore.length, 0, "no old text was sent automatically to the new session");
    const statsBeforeManual = await server.stats();
    assert.equal(statsBeforeManual.provider.filter((p) => p.text === A).length, providerCountAtExpiry(A), "no automatic cross-session provider call for A after expiry");
    assert.equal(statsBeforeManual.provider.filter((p) => p.text === B).length, providerCountAtExpiry(B), "no automatic cross-session provider call for B after expiry");
    const draftBeforeSend = (await pageState()).inputValue;
    if (run !== 4) {
      await pressEnter();
      await waitFor(async () => inputTexts(await observerState()).filter((x) => x.socket === newSocketIndex).length >= 1, "explicit send on new session", 8000);
      await sleep(300);
      const manualObs = await observerState();
      const manualState = await pageState();
      const newSent = inputTexts(manualObs).filter((x) => x.socket === newSocketIndex);
      assert.equal(newSent.length, 1, "explicit send produced exactly one new-session input");
      assert.equal(newSent[0].text, draftBeforeSend, "explicit send uses the current merged draft");
      const oldIds = inputTexts(manualObs).filter((x) => x.socket !== newSocketIndex).map((x) => x.input_id);
      assert.equal(oldIds.includes(newSent[0].input_id), false, "new send has a fresh input_id, not an old one");
      assert.equal(manualState.inputValue, "", "editor cleared after explicit new-session send");
      assert.equal(manualState.errors.length, 0, "no page errors: " + JSON.stringify(manualState.errors));
      const finalStats = await server.stats();
      assert.equal(finalStats.provider.some((p) => p.text === draftBeforeSend), true, "provider saw the explicitly sent new message");
    } else {
      // For run 4 just verify explicit action can send and remains a single frame.
      await unsentClickByText(A, "discard").catch(() => {});
      await pressEnter();
      await waitFor(async () => inputTexts(await observerState()).filter((x) => x.socket === newSocketIndex).length >= 1, "explicit send on new session", 8000);
      await sleep(300);
    }
    const finalObs = await observerState();
    const finalState = await pageState();
    return {
      variant: `items handling: ${trace.join(" / ")}`,
      oldSidAlias: "anon-" + oldSid.slice(0, 8),
      newSidAlias: "anon-" + newSid.slice(0, 8),
      sessionChanged: newSid !== oldSid,
      pageChanged: newPageId !== statsAfter.bootstrap_pages[0],
      unsentBefore: [A, B].map((t, i) => ({ alias: "item" + (i + 1), text: t })),
      trace,
      draftPreservedWhileUntouched: expiredState.inputValue === C
        && expiredState.inputSelectionStart === draft.selectionStart && expiredState.inputSelectionEnd === draft.selectionEnd,
      newSessionAutoSendCount: 0,
      newSessionExplicitSendCount: inputTexts(finalObs).filter((x) => x.socket === newSocketIndex).length,
      unsentAfter: finalState.unsentItems,
      mergeVisibleAfter: finalState.unsentMergeVisible,
      finalDraftBeforeSend: draftBeforeSend,
      finalInputValue: finalState.inputValue,
      sockets: finalObs.sockets.length,
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U012
async function caseU012(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await startPage(server);
    const mode = ["send throws once (real WebSocket.send error path)", "submit returns false after socket closed synchronously", "Enter while disconnected"][run - 1];
    const D = ["发送抛错也要保留的原文", "连接刚关闭时还没发出去的话", "断网期间按回车也不能丢的草稿"][run - 1];
    await evaluate("window.__b027NoReload = 'kept'");
    if (run === 1) {
      await fillInput(D);
      await evaluate("window.__b027.throwNextTextSend = true");
      await pressEnter();
      await waitFor(async () => {
        const state = await pageState();
        return state.draftStatusVisible && /未发送/.test(state.draftStatus || "") ? state : null;
      }, "unsent marker after send throw", 5000);
      let s = await pageState();
      let obs = await observerState();
      assert.equal(s.inputValue, D, "draft preserved after transport throw");
      assert.equal(inputTexts(obs).length, 0, "no input.text frame reached the socket");
      assert.equal(obs.sendThrows.length, 1, "transport throw was exercised once");
      assert.ok(/连接|重试|未发送/.test(s.draftStatus || ""), "draft status explains unsent state: " + s.draftStatus);
      assert.equal(s.inputUnsent === "true" || /未发送/.test(s.draftStatus || ""), true, "input marked unsent");
      assert.equal(s.errors.length, 0, "send throw is caught, not an uncaught page error: " + JSON.stringify(s.errors));
      await pressEnter();
      obs = await waitSentCount(1);
      await sleep(350);
      s = await pageState();
      obs = await observerState();
      assert.equal(inputTexts(obs).length, 1, "retry after throw sends exactly once");
      assert.equal(inputTexts(obs)[0].text, D, "retry sends the original text");
      assert.equal(s.inputValue, "", "editor cleared only after successful retry");
      assert.equal(s.draftStatusVisible, false, "unsent marker cleared after success");
      assert.equal(s.inputUnsent, "", "unsent dataset cleared after success");
      assert.equal(userMessages(s).filter((m) => m.text === D).length, 1, "history contains the message once");
      assert.equal(s.errors.length, 0, "no page errors after retry: " + JSON.stringify(s.errors));
    } else if (run === 2) {
      await fillInput(D);
      await evaluate(`(() => {
        window.__b027.killLatestSocket();
        document.getElementById('dock').requestSubmit();
      })()`);
      await waitFor(async () => {
        const state = await pageState();
        return state.draftStatusVisible && /未发送/.test(state.draftStatus || "") ? state : null;
      }, "unsent marker after submit returns false", 5000);
      let s = await pageState();
      let obs = await observerState();
      assert.equal(s.inputValue, D, "draft preserved when submit returns false");
      assert.equal(inputTexts(obs).length, 0, "closed socket accepted no frame");
      assert.equal(s.inputUnsent, "true", "input marked unsent after false submit");
      await waitOffline();
      await waitOnline(2, 12000);
      s = await pageState();
      assert.equal(s.inputValue, D, "draft still preserved after reconnect");
      assert.equal(s.draftStatusVisible, true, "unsent marker remains until a successful retry");
      await pressEnter();
      await waitSentCount(1);
      await sleep(350);
      s = await pageState();
      obs = await observerState();
      const sent = inputTexts(obs);
      assert.equal(sent.length, 1, "retry after reconnect sends exactly once");
      assert.equal(sent[0].text, D, "reconnect retry keeps original text");
      assert.equal(sent[0].socket, 1, "sent on the reconnected socket");
      assert.equal(s.inputValue, "", "editor cleared after retry success");
      assert.equal(s.draftStatusVisible, false, "unsent marker hidden after success");
      assert.equal(s.errors.length, 0, "no page errors: " + JSON.stringify(s.errors));
    } else {
      await fillInput(D);
      const sel = await setDraftFingerprint(D, 2, Math.min(D.length, 8), 0);
      await evaluate("window.__b027NoReload = 'kept'");
      const beforeUrl = (await pageState()).url;
      await evaluate("window.__b027.killLatestSocket()");
      await waitOffline();
      assert.equal((await pageState()).sendDisabled, true, "send button disabled while offline");
      await pressEnter();
      await sleep(250);
      let s = await pageState();
      let obs = await observerState();
      assert.equal(s.url, beforeUrl, "Enter while disconnected did not navigate/reload");
      assert.equal(s.hasReloadMarker, true, "page instance preserved (no reload)");
      assert.equal(s.inputValue, D, "draft preserved after offline Enter");
      assert.equal(s.inputSelectionStart, sel.selectionStart, "selection preserved after offline Enter");
      assert.equal(s.inputSelectionEnd, sel.selectionEnd, "selection end preserved after offline Enter");
      assert.equal(inputTexts(obs).length, 0, "offline Enter sent nothing");
      assert.equal(s.draftStatusVisible, true, "offline Enter marks draft unsent");
      assert.ok(/未发送/.test(s.draftStatus || ""), "visible unsent status: " + s.draftStatus);
      await waitOnline(2, 12000);
      s = await pageState();
      assert.equal(s.inputValue, D, "draft survives reconnect");
      await pressEnter();
      await waitSentCount(1);
      await sleep(350);
      s = await pageState();
      obs = await observerState();
      assert.equal(inputTexts(obs).length, 1, "retry after network recovery sends once");
      assert.equal(inputTexts(obs)[0].text, D, "recovered retry sends original text");
      assert.equal(s.inputValue, "", "editor cleared after success");
      assert.equal(s.draftStatusVisible, false, "unsent status hidden after success");
      assert.equal(s.hasReloadMarker, true, "still same page instance after send");
      assert.equal(s.url, beforeUrl, "URL unchanged throughout");
      assert.equal(s.errors.length, 0, "no page errors: " + JSON.stringify(s.errors));
    }
    const finalState = await pageState();
    const finalObs = await observerState();
    return {
      variant: mode,
      sendThrows: finalObs.sendThrows.length,
      sent: inputTexts(finalObs).map((x) => ({ socket: x.socket, text: x.text, input_id: x.input_id })),
      inputValue: finalState.inputValue,
      draftStatus: finalState.draftStatus,
      draftStatusVisible: finalState.draftStatusVisible,
      historyCount: userMessages(finalState).filter((m) => m.text === D).length,
      urlUnchanged: finalState.hasReloadMarker,
      sockets: finalObs.sockets.length,
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

// ------------------------------------------------------------------ U013
async function enableMic(server) {
  await clickSelector("#v4-mic");
  await waitFor(async () => {
    const s = await pageState();
    const obs = await observerState();
    return s.micChecked === true && s.micLabel === "麦克风开" && obs.tracks.some((t) => t.kind === "audio" && t.readyState === "live")
      ? { state: s, obs } : null;
  }, "microphone enabled with live track", 10000);
  await waitFor(async () => (await server.stats()).asr_frames >= 1, "audio frames reaching fixture ASR", 10000);
}

async function caseU013(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await startPage(server);
    const refreshStats = async () => await server.stats();
    const feature = await evaluate("!!(window.__psycheBootFeatures && window.__psycheBootFeatures.asr)");
    assert.equal(feature, true, "fixture exposes real ASR capture feature");
    const D = ["断线时保留的草稿一", "断线时保留的草稿二，带选区", "两次断线也要保留的草稿三"][run - 1];
    const offlineShots = [];
    const reconnectShots = [];
    const deadlines = { timeout: 15000 };

    if (run === 2) {
      // Hold getUserMedia so its late resolution races with connection loss.
      await evaluate("window.__b027.delayGum = true");
      await clickSelector("#v4-mic");
      await waitFor(async () => {
        const obs = await observerState();
        return obs.pendingGum ? obs : null;
      }, "microphone permission request pending", 5000);
      const mid = await setDraftFingerprint(D, 1, Math.min(D.length, 7), 0);
      await evaluate("window.__b027.killLatestSocket()");
      await waitOffline();
      const offlineState = await pageState();
      offlineShots.push(await screenshot(`u013-run${run}-offline-before-late-gum`));
      assert.ok((offlineState.brand || "").includes("连接中断，正在重连"), "visible brand says 连接中断，正在重连: " + offlineState.brand);
      assert.ok((offlineState.inputPlaceholder || "").includes("连接中断，正在重连"), "placeholder says 连接中断，正在重连: " + offlineState.inputPlaceholder);
      assert.equal(offlineState.micChecked, false, "pending mic checkbox turned off on disconnect");
      assert.equal(offlineState.micLabel, "麦克风关", "mic label reflects off");
      const released = await evaluate("window.__b027.releaseGum()");
      assert.equal(released, true, "late getUserMedia resolved after disconnect");
      await sleep(700);
      let lateState = await pageState();
      let lateObs = await observerState();
      assert.equal(lateState.micChecked, false, "late getUserMedia callback cannot re-check microphone");
      assert.equal(lateState.micLabel, "麦克风关", "late callback cannot relight mic label");
      assert.equal(lateState.micPressed, "false", "mic control reflects off after late callback");
      assert.ok(lateObs.tracks.length >= 1, "late stream was created");
      assert.equal(lateObs.tracks.every((t) => t.readyState === "ended"), true, "late stream tracks were stopped: " + JSON.stringify(lateObs.tracks));
      assert.ok(lateObs.trackStops.length >= 1, "late stream stop recorded");
      assert.equal(lateState.camChecked, false, "camera remains off");
      assert.equal(lateObs.gum.some((g) => g.constraints.video), false, "no video getUserMedia request");
      await waitOnline(2, 12000);
      const afterReconnect = await pageState();
      const afterObs = await observerState();
      assert.equal(afterReconnect.micChecked, false, "mic stays off after reconnect (no auto re-enable)");
      assert.equal(afterReconnect.micLabel, "麦克风关", "mic label stays off after reconnect");
      assert.equal(afterReconnect.inputValue, D, "draft preserved across disconnect and late callback");
      assert.equal(afterReconnect.inputSelectionStart, mid.selectionStart, "selection preserved after reconnect");
      assert.equal(afterReconnect.inputSelectionEnd, mid.selectionEnd, "selection end preserved after reconnect");
      assert.equal(afterReconnect.camChecked, false, "camera not auto-enabled on reconnect");
      assert.equal(afterObs.gum.some((g) => g.constraints.video), false, "no automatic camera request after reconnect");
      const statsBeforeManual = await refreshStats();
      assert.equal(statsBeforeManual.close_requests.length, 0, "network loss did not issue a remote close request");
      assert.equal(afterReconnect.brand === "会话已结束", false, "connection loss did not end the session");
      reconnectShots.push(await screenshot(`u013-run${run}-reconnected`));
      // Manual recovery works when user explicitly clicks mic again.
      await evaluate("window.__b027.delayGum = false");
      const beforeGum = afterObs.gum.length;
      await clickSelector("#v4-mic");
      await waitFor(async () => {
        const s = await pageState();
        const obs = await observerState();
        return s.micChecked === true && s.micLabel === "麦克风开" && obs.tracks.some((t) => t.kind === "audio" && t.readyState === "live")
          && obs.gum.length > beforeGum ? s : null;
      }, "manual mic re-enable after reconnect", 10000);
      const finalState = await pageState();
      const finalStats = await refreshStats();
      return {
        variant: "mic request pending at disconnect, late getUserMedia callback stays off, manual re-enable",
        brandOffline: offlineState.brand,
        placeholderOffline: offlineState.inputPlaceholder,
        deviceStatusOffline: offlineState.deviceStatus,
        deviceStatusReconnected: afterReconnect.deviceStatus,
        micLabelOffline: offlineState.micLabel,
        micLabelReconnected: afterReconnect.micLabel,
        micRestoredManually: finalState.micChecked === true && finalState.micLabel === "麦克风开",
        trackStops: lateObs.trackStops.length,
        lateTracksEnded: lateObs.tracks.map((t) => t.readyState),
        gumAudio: lateObs.gum.filter((g) => g.constraints.audio).length,
        gumVideo: finalObsVideo(await observerState()),
        draftPreserved: afterReconnect.inputValue === D && afterReconnect.inputSelectionStart === mid.selectionStart,
        closeRequests: finalStats.close_requests.length,
        asrFrames: finalStats.asr_frames,
        screenshots: [...offlineShots, ...reconnectShots],
        sockets: finalObsSocketCount(await observerState()),
        errors: finalState.errors,
      };
    }

    await enableMic(server);
    const draft = await setDraftFingerprint(D, [1, 2, 0][run - 1], Math.min(D.length, [9, 14, 11][run - 1]), 0);
    const gumBefore = (await observerState()).gum.length;
    let gumBaseline = gumBefore;
    const stopCountBefore = (await observerState()).trackStops.length;
    let cycles = run === 3 ? 2 : 1;
    const cycleEvidence = [];
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      const socketId = await evaluate("window.__b027.killLatestSocket()");
      assert.ok(socketId >= 0, "killed active socket cycle " + cycle);
      await waitOffline();
      const offlineState = await pageState();
      const offlineObs = await observerState();
      assert.ok((offlineState.brand || "").includes("连接中断，正在重连"), "visible status contains 连接中断，正在重连: " + offlineState.brand);
      assert.ok((offlineState.inputPlaceholder || "").includes("连接中断，正在重连"), "placeholder contains 连接中断，正在重连: " + offlineState.inputPlaceholder);
      assert.equal(offlineState.micChecked, false, "microphone checkbox cleared on disconnect");
      assert.equal(offlineState.micLabel, "麦克风关", "microphone label reflects closed state");
      assert.equal(offlineState.micPressed, "false", "mic button aria-pressed false");
      assert.equal(offlineState.camChecked, false, "camera remains off");
      assert.ok(offlineObs.trackStops.length >= stopCountBefore + cycle, "active capture tracks stopped on disconnect");
      assert.equal(offlineObs.tracks.every((t) => t.readyState !== "live"), true, "no live tracks after disconnect: " + JSON.stringify(offlineObs.tracks));
      assert.equal(offlineObs.gum.some((g) => g.constraints.video), false, "no video capture requested");
      assert.equal(offlineState.inputValue, D, "draft preserved while offline cycle " + cycle);
      assert.equal(offlineState.inputSelectionStart, draft.selectionStart, "selectionStart preserved while offline cycle " + cycle);
      assert.equal(offlineState.inputSelectionEnd, draft.selectionEnd, "selectionEnd preserved while offline cycle " + cycle);
      const socketCount = offlineObs.sockets.length;
      assert.equal(socketCount >= cycle, true, "new socket attempt recorded");
      offlineShots.push(await screenshot(`u013-run${run}-cycle${cycle}-offline`));
      await waitOnline(cycle + 1, 12000);
      const reconnected = await pageState();
      const recObs = await observerState();
      assert.equal(reconnected.micChecked, false, "mic stays off after reconnect cycle " + cycle);
      assert.equal(reconnected.micLabel, "麦克风关", "mic label stays closed after reconnect cycle " + cycle);
      assert.equal(reconnected.micPressed, "false", "mic control reflects off after reconnect cycle " + cycle);
      assert.equal(reconnected.camChecked, false, "camera not auto-enabled on reconnect");
      assert.equal(recObs.gum.length, gumBaseline, "no automatic getUserMedia on reconnect");
      assert.equal(recObs.gum.some((g) => g.constraints.video), false, "no auto camera track");
      assert.equal(reconnected.inputValue, D, "draft preserved after reconnect cycle " + cycle);
      assert.equal(reconnected.inputSelectionStart, draft.selectionStart, "selectionStart preserved after reconnect cycle " + cycle);
      assert.equal(reconnected.inputSelectionEnd, draft.selectionEnd, "selectionEnd preserved after reconnect cycle " + cycle);
      assert.equal(reconnected.brand === "会话已结束", false, "reconnect did not mark session ended");
      reconnectShots.push(await screenshot(`u013-run${run}-cycle${cycle}-reconnected`));
      cycleEvidence.push({
        cycle, offlineBrand: offlineState.brand, offlinePlaceholder: offlineState.inputPlaceholder,
        offlineMicLabel: offlineState.micLabel, offlineDeviceStatus: offlineState.deviceStatus,
        reconnectedMicLabel: reconnected.micLabel, reconnectedDeviceStatus: reconnected.deviceStatus,
        trackStops: offlineObs.trackStops.length,
      });
      if (cycle < cycles) {
        // Explicit user action re-enables before the second loss.
        await clickSelector("#v4-mic");
        await waitFor(async () => {
          const s = await pageState();
          const obs = await observerState();
          return s.micChecked === true && s.micLabel === "麦克风开"
            && obs.tracks.some((t) => t.kind === "audio" && t.readyState === "live") ? s : null;
        }, "manual mic re-enable before second disconnect", 10000);
        gumBaseline = (await observerState()).gum.length;
      }
    }
    const stats = await refreshStats();
    // Manual recovery after final reconnect.
    const gumBeforeManual = (await observerState()).gum.length;
    await clickSelector("#v4-mic");
    await waitFor(async () => {
      const s = await pageState();
      const obs = await observerState();
      return s.micChecked === true && s.micLabel === "麦克风开" && obs.gum.length > gumBeforeManual
        && obs.tracks.some((t) => t.kind === "audio" && t.readyState === "live") ? s : null;
    }, "manual mic recovery after reconnect", 10000);
    const finalState = await pageState();
    const finalObs = await observerState();
    const finalStats = await refreshStats();
    assert.equal(finalStats.close_requests.length, 0, "no remote close request was issued for network loss");
    assert.equal(finalObs.errors.length, 0, "no page errors: " + JSON.stringify(finalObs.errors));
    return {
      variant: cycles === 2 ? "two disconnect/reconnect cycles with manual mic recovery each time" : "single disconnect/reconnect with manual mic recovery",
      cycles: cycleEvidence,
      finalMicLabel: finalState.micLabel,
      finalMicChecked: finalState.micChecked,
      finalDeviceStatus: finalState.deviceStatus,
      draftFingerprint: draft,
      draftPreserved: finalState.inputValue === D && finalState.inputSelectionStart === draft.selectionStart,
      closeRequests: finalStats.close_requests.length,
      asrFrames: finalStats.asr_frames,
      audioGumCalls: finalObs.gum.filter((g) => g.constraints.audio).length,
      videoGumCalls: finalObs.gum.filter((g) => g.constraints.video).length,
      trackStops: finalObs.trackStops.length,
      sockets: finalObs.sockets.length,
      screenshots: [...offlineShots, ...reconnectShots],
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

function finalObsVideo(obs) { return obs.gum.filter((g) => g.constraints.video).length; }
function finalObsSocketCount(obs) { return obs.sockets.length; }

// ------------------------------------------------------------------ U014
async function sendShare(text, index) {
  await fillInput(text);
  await pressEnter();
  await waitFor(async () => {
    const state = await pageState();
    return userMessages(state).some((m) => m.text === text) ? state : null;
  }, "user share " + index + " in conversation", 10000);
  await sleep(180);
}

async function caseU014(run, baseDir) {
  const configs = [
    { mode: "close_slow", delayMs: 1200, doubleConfirm: false, startVia: "dock", expectStatus: "对话已结束。" },
    { mode: "normal", delayMs: 0, doubleConfirm: false, startVia: "menu", expectStatus: "对话已结束。" },
    { mode: "close_fail", delayMs: 0, doubleConfirm: true, startVia: "menu", expectStatus: "本页已结束，服务端关闭未确认。" },
  ];
  const cfg = configs[run - 1];
  const server = await startServer(cfg.mode, baseDir);
  if (cfg.delayMs) await server.set({ close_delay_ms: String(cfg.delayMs) });
  try {
    await startPage(server);
    const shares = [
      "分享一：今天傍晚在湖边散了一会儿步",
      "分享二：路边的灯亮起来的时候很安静",
      "分享三：我想起一本只读了几页的旧书",
      "分享四：回家路上买了一杯温热的茶",
    ].map((line) => line + "（虚构 " + run + "）");
    for (let i = 0; i < shares.length; i += 1) await sendShare(shares[i], i + 1);
    await waitFor(async () => {
      const s = await server.stats();
      return shares.every((t) => s.provider.some((p) => p.text === t));
    }, "all four shares processed by provider", 10000);
    const beforeEndState = await pageState();
    assert.equal(userMessages(beforeEndState).length, 4, "four user shares in conversation before ending");
    const oldStats = await server.stats();
    const oldSid = oldStats.bootstrap_sessions[0];
    const oldPage = oldStats.bootstrap_pages[0];
    const oldSockets = (await observerState()).sockets.length;
    const oldInputIds = inputTexts(await observerState()).map((x) => x.input_id);
    await evaluate("window.__b027NoReload = 'kept'; window.__psycheSceneLife.setNote('今天的小记（虚构）', true);");

    // Popover scope and cancel keep state.
    await clickSelector("#menu-end");
    await waitFor(async () => {
      const s = await pageState();
      return s.endPopoverVisible ? s : null;
    }, "end popover visible", 4000);
    const popState = await pageState();
    assert.ok((popState.endPopoverText || "").includes("结束本次对话？"), "popover asks to end current conversation: " + popState.endPopoverText);
    assert.ok((popState.endPopoverText || "").includes("未发送"), "popover explains unsent text handling");
    assert.ok((popState.endPopoverText || "").includes("便签"), "popover explains unsaved note handling");
    assert.ok((popState.endPopoverText || "").includes("回信"), "popover explains reply letter handling");
    assert.ok((popState.endPopoverText || "").includes("再聊一会") && (popState.endPopoverText || "").includes("结束对话"), "popover offers cancel and confirm");
    if (run === 1) {
      await clickSelector("#end-popover [data-end-cancel]");
      await sleep(120);
      const cancelled = await pageState();
      const cancelledStats = await server.stats();
      assert.equal(cancelled.endPopoverVisible, false, "cancel closes end popover");
      assert.equal(userMessages(cancelled).length, 4, "cancel preserves conversation");
      assert.equal(cancelled.brand === "会话已结束", false, "cancel does not end session");
      assert.equal(cancelledStats.close_requests.length, 0, "cancel sends no close request");
      await clickSelector("#menu-end");
      await waitFor(async () => (await pageState()).endPopoverVisible, "end popover reopened", 4000);
    }

    const confirmStartedAt = Date.now();
    if (cfg.doubleConfirm) {
      const confirmEvidence = await evaluate(`(() => {
        const b = document.querySelector('#end-popover [data-end-confirm]');
        if (!b) return { ok: false };
        const ev1 = new MouseEvent('click', { bubbles: true, cancelable: true });
        const ev2 = new MouseEvent('click', { bubbles: true, cancelable: true });
        b.dispatchEvent(ev1);
        b.dispatchEvent(ev2);
        return { ok: true, disabledAfter: b.disabled };
      })()`);
      assert.equal(confirmEvidence.ok, true, "confirm button available for double confirm");
      assert.equal(confirmEvidence.disabledAfter, true, "confirm button disabled on first confirmation");
    } else {
      await clickSelector("#end-popover [data-end-confirm]");
    }
    // Synchronous teardown and persistent new-chat entry must be visible immediately,
    // before any slow remote close can return.
    await waitFor(async () => {
      const s = await pageState();
      return s.newChatVisible && (s.menuEndText || "").includes("开始新对话") ? s : null;
    }, "开始新对话 entries visible immediately after confirm", 3000);
    const endedNow = await pageState();
    // WebSocket close() is initiated synchronously; its close event lands on the
    // next task. Require it promptly without waiting for the remote close result.
    await waitFor(async () => {
      const obs = await observerState();
      return obs.activeSockets === 0 ? obs : null;
    }, "old socket closed promptly after confirm", 1500);
    const endedObs = await observerState();
    assert.equal(endedNow.dockEnded, true, "dock switched to ended layout");
    assert.equal(endedNow.inputHidden || endedNow.inputDisabled, true, "old editor hidden/disabled after end");
    assert.equal(endedNow.menuEndVisible, true, "menu entry still visible after end");
    assert.equal((endedNow.menuEndText || "").includes("开始新对话"), true, "menu label immediately changes to 开始新对话");
    assert.equal(endedNow.brand, "会话已结束", "brand switches to 会话已结束 immediately");
    assert.equal(endedNow.stateText, "已结束", "state chip switches to 已结束 immediately");
    assert.equal(endedObs.activeSockets, 0, "old socket closed synchronously");
    assert.equal(endedObs.gum.some((g) => g.constraints.video), false, "no camera capture on end");
    assert.equal(endedNow.speakPressed, "false", "speech playback stopped/off after end");
    const endedShot = await screenshot(`u014-run${run}-ended`);
    assert.equal(endedNow.letterCount <= 1, true, "at most one reply letter exists");

    // Letter must appear without waiting for slow remote close.
    await waitFor(async () => {
      const s = await pageState();
      return s.letterOpen ? s : null;
    }, "reply letter opens", cfg.delayMs ? Math.min(900, cfg.delayMs - 150) : 3000);
    const letterState = await pageState();
    const letterElapsed = Date.now() - confirmStartedAt;
    if (cfg.delayMs) assert.ok(letterElapsed < cfg.delayMs, "letter opened before slow remote close returned (" + letterElapsed + "ms < " + cfg.delayMs + "ms)");
    assert.equal(letterState.letterCount, 1, "exactly one reply letter dialog");
    assert.ok((letterState.letterTimeText || "").includes("4 次分享"), "letter counts four shares: " + letterState.letterTimeText);
    assert.ok((letterState.letterText || "").includes("4 次分享"), "letter body reflects four shares");
    assert.ok((letterState.letterText || "").includes("今天的小记（虚构）"), "frozen letter includes unsaved note context");
    assert.equal(letterState.lastLetterTurns, 4, "scene life letter snapshot frozen with 4 turns");
    const letterShot = await screenshot(`u014-run${run}-letter`);

    // Status for close result.
    if (cfg.mode === "close_fail") {
      await waitFor(async () => {
        const s = await pageState();
        return (s.endStatusText || "").includes(cfg.expectStatus) ? s : null;
      }, "close failure status shown", 5000);
    } else if (cfg.mode === "normal") {
      await waitFor(async () => {
        const s = await pageState();
        return (s.endStatusText || "").includes(cfg.expectStatus) ? s : null;
      }, "close success status shown", 5000);
    } else {
      const slowBefore = await pageState();
      assert.equal((slowBefore.endStatusText || "").includes("对话已结束。"), false, "slow close has not returned yet when letter opens");
    }
    const closeStatsBefore = await server.stats();
    assert.equal(closeStatsBefore.close_requests.length, 1, "exactly one remote close request issued (double confirm guarded)");
    assert.equal(closeStatsBefore.close_requests[0].session_id, oldSid, "remote close targets the ended session id");

    // Esc closes both letter and end panel; persistent entry remains reachable.
    await pressEscape();
    await waitFor(async () => {
      const s = await pageState();
      return !s.letterOpen && s.letterCount === 0 && s.endPopoverVisible === false ? s : null;
    }, "Esc closes reply letter and end panel", 4000);
    const afterEsc = await pageState();
    assert.equal(afterEsc.newChatVisible, true, "开始新对话 still reachable after Esc");
    assert.equal((afterEsc.menuEndText || "").includes("开始新对话"), true, "menu entry still says 开始新对话 after Esc");
    const afterEscShot = await screenshot(`u014-run${run}-after-esc`);

    // Starting a new conversation must not reload the page or reuse the old session.
    const beforeStartObs = await observerState();
    const startSelector = cfg.startVia === "dock" ? "#v4-new-chat" : "#menu-end";
    await clickSelector(startSelector);
    await waitFor(async () => {
      const s = await server.stats();
      return s.bootstrap_requests >= 2 && s.bootstrap_sessions.length >= 2 ? s : null;
    }, "new conversation bootstrap requested", 6000);
    await waitOnline(2, 12000);
    const newStats = await server.stats();
    const newSid = newStats.bootstrap_sessions[1];
    const newPage = newStats.bootstrap_pages[1];
    assert.ok(newSid && newSid !== oldSid, "new conversation got a different session id");
    assert.ok(newPage && newPage !== oldPage, "new conversation got a different page instance id");
    const newState = await pageState();
    assert.equal(newState.hasReloadMarker, true, "new conversation did not reload the page");
    assert.equal(userMessages(newState).length, 0, "new conversation history contains no old messages");
    assert.equal(newState.conversation.length, 0, "new conversation message list is empty");
    assert.equal(newState.inputHidden, false, "editor visible again in new conversation");
    assert.equal(newState.inputDisabled, false, "editor usable in new conversation");
    assert.equal(newState.inputValue, "", "old draft cleared for new conversation");
    assert.equal(newState.newChatVisible, false, "开始新对话 button hidden while new session is active");
    assert.equal((newState.menuEndText || "").includes("结束对话"), true, "menu entry restored to 结束对话");
    assert.equal(newState.brand, "会话已连接", "new conversation is online");
    assert.equal(newState.stateText === "已结束", false, "new conversation state is not 已结束");
    assert.equal(newState.endPopoverVisible, false, "old end panel not carried into new conversation");
    assert.equal(newState.letterCount, 0, "no old reply letter in new conversation");
    assert.equal(newState.lastLetterTurns, null, "old letter snapshot cleared for new conversation");
    assert.equal(newState.sceneEndedState?.ended, false, "scene life session restarted");
    assert.equal(newState.sceneEndedState?.flags?.note === undefined || newState.sceneEndedState?.flags?.note === "", true, "unsaved note cleared for new conversation");
    const afterStartObs = await observerState();
    const newSocket = afterStartObs.sockets.length - 1;
    assert.equal(afterStartObs.activeSockets, 1, "one active socket for new conversation");
    assert.equal(inputTexts(afterStartObs).filter((x) => x.socket === newSocket).length, 0, "new socket did not receive old text");
    assert.equal(afterStartObs.sockets.length >= oldSockets + 1, true, "old socket closed and new socket created");

    // New conversation accepts a new message with a fresh input id; old close result
    // arriving later must not disturb it.
    const newMessage = "新会话里的第一句话（虚构）" + run;
    await fillInput(newMessage);
    await pressEnter();
    await waitFor(async () => inputTexts(await observerState()).filter((x) => x.socket === newSocket).length >= 1, "new conversation message sent", 8000);
    await sleep(cfg.mode === "close_slow" ? 1500 : 400);
    const finalState = await pageState();
    const finalObs = await observerState();
    const finalStats = await server.stats();
    const newSent = inputTexts(finalObs).filter((x) => x.socket === newSocket);
    assert.equal(newSent.length, 1, "exactly one message sent on new socket");
    assert.equal(newSent[0].text, newMessage, "new message text delivered to new conversation");
    assert.equal(oldInputIds.includes(newSent[0].input_id), false, "new message has a fresh input_id");
    assert.equal(finalStats.close_requests.length, 1, "still exactly one close request; new conversation was not closed");
    assert.equal(finalStats.provider.some((p) => p.text === newMessage), true, "provider saw new conversation message");
    assert.equal(userMessages(finalState).length, 1, "new conversation history has only the new user message");
    assert.equal(userMessages(finalState).some((m) => shares.includes(m.text)), false, "no old share appears in new history");
    assert.equal(finalState.brand, "会话已连接", "delayed old close result did not change new conversation brand");
    assert.equal(finalState.stateText === "已结束", false, "delayed old close result did not set 已结束 on new conversation");
    assert.equal(finalState.endPopoverVisible, false, "delayed old close result did not reopen end panel");
    assert.equal(finalState.hasReloadMarker, true, "no reload occurred");
    assert.equal(finalState.errors.length, 0, "no page errors: " + JSON.stringify(finalState.errors));
    const newShot = await screenshot(`u014-run${run}-new-conversation`);
    return {
      variant: `mode=${cfg.mode}, startVia=${cfg.startVia}, doubleConfirm=${cfg.doubleConfirm}`,
      oldSidAlias: "anon-" + oldSid.slice(0, 8),
      newSidAlias: "anon-" + newSid.slice(0, 8),
      sessionChanged: newSid !== oldSid,
      pageChanged: newPage !== oldPage,
      sharesBeforeEnd: 4,
      closeRequests: finalStats.close_requests.length,
      endStatusExpected: cfg.expectStatus,
      letterTurns: letterState.lastLetterTurns,
      letterTime: letterState.letterTimeText,
      letterElapsedMsBeforeSlowClose: cfg.delayMs ? letterElapsed : null,
      newConversationMessages: userMessages(finalState).length,
      newMessageText: newMessage,
      newInputIdFresh: oldInputIds.includes(newSent[0].input_id) === false,
      newSocketSentCount: newSent.length,
      oldSocketClosed: afterStartObs.sockets.slice(0, newSocket).every((s) => s.closeAt),
      reload: !finalState.hasReloadMarker,
      screenshots: { ended: endedShot, letter: letterShot, afterEsc: afterEscShot, newConversation: newShot },
      errors: finalObs.errors,
    };
  } finally {
    await server.stop();
  }
}

const RUNNERS = { U009: caseU009, U010: caseU010, U011: caseU011, U012: caseU012, U013: caseU013, U014: caseU014 };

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
