// B028 real-browser acceptance: production v4 page in headless Chrome via CDP.
// Real Flask app, WebSocket transport, live-session, connection.mjs, devices.mjs
// and v4 UI are used. Only the dialogue/TTS/ASR backends are deterministic fixtures.
// Covers U015 (5), U017 (5), U018 (3), U019 (3), U021 (3), U022 (3) = 22 runs.
//
// Usage: node tests/browser/b028_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U015] [--chrome=<path>] [--runtime=<dir>]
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
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B028_RUNTIME || join(tmpdir(), "psyche-b028-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { U015: 5, U017: 5, U018: 3, U019: 3, U021: 3, U022: 3 };
const cases = args.case ? [args.case] : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);
const MODE_INSTRUCTIONS = {
  listen: "这次聊天，先听我说，别主动提问或给建议。",
  organize: "这次聊天，帮我梳理思路。",
  rehearse: "这次聊天，陪我练习表达。",
};
const MODE_LABELS = { listen: "先听我说", organize: "梳理思路", rehearse: "练习表达" };
const MODE_REPLIES = {
  listen: "好，我先听你说。",
  organize: "好，我帮你理一理。",
  rehearse: "好，我们一起练。",
};
const THREE_AUDIO = ["第一句语音会转成文字。", "第二句语音也会保留文字。", "第三句同样完整可读。"];

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b028_server.py")), "缺少 b028_server.py");

async function waitFor(check, label, timeout = 12000, interval = 25) {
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
  const R = window.__b028 = {
    fetches: [], sockets: [], wsSent: [], wsMessages: [], injected: [], errors: [],
    gum: [], tracks: [], trackStops: [], inputEvents: [], clicks: [],
    mediaPauses: [], mediaPlays: [], audioCloses: [], urlRevokes: [],
    blockSockets: false, blockedSockets: [],
    duplicateReplyText: "", duplicateReplyTextRemaining: 0,
    duplicateDeltaText: "", duplicateDeltaRemaining: 0,
    duplicateFinalText: "", duplicateFinalRemaining: 0,
    duplicateDelayMs: 55,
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
  const nativeAdd = OrigWS.prototype.addEventListener;
  const nativeSend = OrigWS.prototype.send;
  function blockedSocket() {
    const listeners = new Map();
    const fake = {
      readyState: 0, bufferedAmount: 0, __blocked: true, __listeners: listeners,
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(listener);
      },
      removeEventListener(type, listener) {
        const list = listeners.get(type) || [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      },
      send() { throw new Error("simulated offline socket"); },
      close() { fake.readyState = 3; },
      emitClose() {
        fake.readyState = 3;
        for (const listener of [...(listeners.get("close") || [])]) {
          try { listener.call(fake, {}); } catch (error) { R.errors.push("blocked-close: " + String(error)); }
        }
      },
    };
    return fake;
  }
  function B028WebSocket(...wsArgs) {
    if (R.blockSockets) {
      const fake = blockedSocket();
      R.blockedSockets.push(fake);
      return fake;
    }
    const sock = new OrigWS(...wsArgs);
    const rec = { id: R.sockets.length, url: String(wsArgs[0]), at: performance.now(), openAt: null, closeAt: null };
    R.sockets.push(rec);
    R.socketHandles.push({ sock, rec });
    sock.__b028Rec = rec;
    const nativeClose = OrigWS.prototype.close;
    sock.close = function (...args) {
      if (rec.closeCalledAt == null) {
        rec.closeCalledAt = performance.now();
        rec.readyStateBeforeClose = sock.readyState;
      }
      const result = nativeClose.apply(sock, args);
      rec.readyStateAfterCloseCall = sock.readyState;
      return result;
    };
    sock.send = function (payload) {
      let m = null;
      try { m = JSON.parse(payload); } catch (error) { /* ignore */ }
      if (m) R.wsSent.push({ socket: rec.id, at: performance.now(), m });
      return nativeSend.call(sock, payload);
    };
    sock.addEventListener = function (type, listener, options) {
      if (type === "open") {
        const wrappedOpen = function (event) {
          rec.openAt = performance.now();
          return listener.call(this, event);
        };
        return nativeAdd.call(sock, type, wrappedOpen, options);
      }
      if (type === "close") {
        const wrappedClose = function (event) {
          rec.closeAt = performance.now();
          return listener.call(this, event);
        };
        return nativeAdd.call(sock, type, wrappedClose, options);
      }
      if (type !== "message" || typeof listener !== "function") return nativeAdd.call(sock, type, listener, options);
      const wrapped = function (event) {
        let m = null;
        try { m = JSON.parse(event.data); } catch (error) { /* ignore */ }
        if (m) R.wsMessages.push({ socket: rec.id, at: performance.now(), m });
        let result;
        try { result = listener.call(this, event); }
        catch (error) { R.errors.push("listener: " + String(error)); }
        let dup = "";
        if (m && m.type === "reply.text" && R.duplicateReplyText && m.text === R.duplicateReplyText
          && R.duplicateReplyTextRemaining > 0) {
          R.duplicateReplyTextRemaining -= 1; dup = "reply.text";
        } else if (m && m.type === "reply.delta" && R.duplicateDeltaText && m.text === R.duplicateDeltaText
          && R.duplicateDeltaRemaining > 0) {
          R.duplicateDeltaRemaining -= 1; dup = "reply.delta";
        } else if (m && m.type === "transcript" && m.is_final && R.duplicateFinalText
          && m.text === R.duplicateFinalText && R.duplicateFinalRemaining > 0) {
          R.duplicateFinalRemaining -= 1; dup = "transcript.final";
        }
        if (dup) {
          const raw = event.data;
          setTimeout(() => {
            R.injected.push({ socket: rec.id, at: performance.now(), type: dup, text: m.text, seq: m.seq ?? null });
            try { wrapped.call(sock, new MessageEvent("message", { data: raw })); }
            catch (error) { R.errors.push("duplicate: " + String(error)); }
          }, R.duplicateDelayMs);
        }
        return result;
      };
      return nativeAdd.call(sock, type, wrapped, options);
    };
    return sock;
  }
  B028WebSocket.CONNECTING = OrigWS.CONNECTING;
  B028WebSocket.OPEN = OrigWS.OPEN;
  B028WebSocket.CLOSING = OrigWS.CLOSING;
  B028WebSocket.CLOSED = OrigWS.CLOSED;
  window.WebSocket = B028WebSocket;
  R.socketHandles = [];
  R.killLatestSocket = function () {
    for (let index = R.socketHandles.length - 1; index >= 0; index -= 1) {
      const handle = R.socketHandles[index];
      if (!handle.rec.closeAt && handle.rec.closeCalledAt == null) {
        try { handle.sock.close(); } catch (error) { /* ignore */ }
        return handle.rec.id;
      }
    }
    return -1;
  };
  R.releaseBlockedSockets = function () {
    R.blockSockets = false;
    const list = R.blockedSockets.splice(0);
    for (const fake of list) {
      try { fake.emitClose(); } catch (error) { /* ignore */ }
    }
    return list.length;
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
      } catch (error) { /* ignore */ }
    }
    return stream;
  }
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (constraints) {
      R.gum.push({ at: performance.now(), constraints: JSON.parse(JSON.stringify(constraints || {})) });
      return original(constraints).then(instrumentStream);
    };
  }
  function recordInput(event) {
    const target = event.target;
    if (target && target.id === "v4-input") {
      R.inputEvents.push({
        type: event.type, at: performance.now(), value: String(target.value || ""),
        selectionStart: target.selectionStart, selectionEnd: target.selectionEnd,
      });
    }
  }
  for (const type of ["input", "compositionstart", "compositionupdate", "compositionend"]) {
    document.addEventListener(type, recordInput, true);
  }
  document.addEventListener("click", (event) => {
    const target = event.target;
    const btn = target && target.closest ? target.closest("button,[role='button'],.it") : null;
    R.clicks.push({
      at: performance.now(),
      id: (btn && btn.id) || "",
      text: (btn && (btn.innerText || btn.textContent) || "").trim().slice(0, 80),
      mode: (btn && btn.dataset && btn.dataset.mode) || "",
      disabled: !!(btn && btn.disabled),
      ariaDisabled: btn ? btn.getAttribute("aria-disabled") : null,
    });
  }, true);
  if (window.HTMLMediaElement && HTMLMediaElement.prototype.pause) {
    const origPause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function () {
      R.mediaPauses.push({ at: performance.now(), tag: this.tagName || "", src: !!this.src });
      return origPause.apply(this, arguments);
    };
  }
  if (window.HTMLMediaElement && HTMLMediaElement.prototype.play) {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      R.mediaPlays.push({ at: performance.now(), tag: this.tagName || "" });
      return origPlay.apply(this, arguments);
    };
  }
  if (window.URL && URL.revokeObjectURL) {
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = function (value) {
      R.urlRevokes.push({ at: performance.now() });
      return origRevoke(value);
    };
  }
  for (const scope of [window]) {
    for (const name of ["AudioContext", "webkitAudioContext"]) {
      const Ctor = scope[name];
      if (Ctor && Ctor.prototype && Ctor.prototype.close) {
        const origClose = Ctor.prototype.close;
        Ctor.prototype.close = function () {
          R.audioCloses.push({ at: performance.now() });
          return origClose.apply(this, arguments);
        };
      }
    }
  }
  const origShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function (...modalArgs) {
    try { R.dialogs = R.dialogs || []; R.dialogs.push({ id: this.id || "", at: performance.now() }); }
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
    const $id = (id) => document.getElementById(id);
    const text = (id) => { const el = $id(id); return el ? (el.innerText || el.textContent || "").trim() : null; };
    const content = (id) => { const el = $id(id); return el ? (el.textContent || "").trim() : null; };
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const input = $id('v4-input');
    const endPop = $id('end-popover');
    const letter = document.querySelector('dialog.letter-wrap');
    const modePop = $id('mode-popover');
    const modeBar = $id('mode-bar');
    const modeButtons = Array.from(document.querySelectorAll('#mode-bar [data-mode]')).map((btn) => ({
      mode: btn.dataset.mode || '',
      text: (btn.innerText || btn.textContent || '').trim(),
      disabled: !!btn.disabled,
      ariaDisabled: btn.getAttribute('aria-disabled'),
      ariaPressed: btn.getAttribute('aria-pressed'),
      className: btn.className || '',
    }));
    const activeTracks = [];
    for (const track of (window.__b028?.tracks || [])) {
      if (track.readyState === 'live') activeTracks.push({ kind: track.kind, readyState: track.readyState });
    }
    const conv = typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [];
    const modes = typeof window.__psycheModes === 'function' ? window.__psycheModes() : null;
    const endedSessions = typeof window.__psycheEndedSessions === 'function' ? window.__psycheEndedSessions() : null;
    const sr = $id('sr-status');
    return {
      url: location.href,
      brand: text('brand-status'),
      stateText: text('state-text'),
      inputValue: input ? input.value : null,
      inputDisabled: input ? input.disabled : null,
      inputSelectionStart: input ? input.selectionStart : null,
      inputSelectionEnd: input ? input.selectionEnd : null,
      sendDisabled: $id('v4-send') ? $id('v4-send').disabled : null,
      dockEnded: $id('dock') ? $id('dock').classList.contains('ended') : null,
      newChatVisible: visible($id('v4-new-chat')),
      newChatText: text('v4-new-chat'),
      endPopoverVisible: visible(endPop),
      endPopoverText: endPop ? (endPop.innerText || endPop.textContent || '').trim() : null,
      endStatusText: endPop && endPop.querySelector('[data-end-status]')
        ? (endPop.querySelector('[data-end-status]').innerText || endPop.querySelector('[data-end-status]').textContent || '').trim() : null,
      letterCount: document.querySelectorAll('dialog.letter-wrap').length,
      letterOpen: !!(letter && letter.open),
      flowPrevText: content('flow-prev'),
      flowPrevClass: $id('flow-prev') ? $id('flow-prev').className : '',
      flowCurrentText: content('flow-current'),
      flowNextText: content('flow-next'),
      flowNextHidden: $id('flow-next') ? $id('flow-next').hidden : null,
      flowMetaText: content('flow-meta'),
      flowBarWidth: $id('flow-bar') ? $id('flow-bar').style.width : null,
      flowVisibleText: (() => {
        const prev = $id('flow-prev') ? ($id('flow-prev').textContent || '') : '';
        const cur = $id('flow-current') ? ($id('flow-current').textContent || '') : '';
        const next = $id('flow-next') && !$id('flow-next').hidden ? ($id('flow-next').textContent || '') : '';
        return (prev + ' ' + cur + ' ' + next).trim();
      })(),
      replyFeedbackVisible: visible($id('reply-feedback')),
      replyFeedbackText: text('reply-feedback'),
      srStatusExists: !!sr,
      srStatusVisible: visible(sr),
      srStatusText: sr ? (sr.textContent || '').trim() : null,
      srStatusRole: sr ? sr.getAttribute('role') : null,
      srStatusLive: sr ? sr.getAttribute('aria-live') : null,
      modeBarVisible: visible(modeBar),
      modeButtons,
      modeNoteVisible: visible($id('mode-note')),
      modeNoteText: text('mode-note'),
      modeStatusVisible: visible($id('mode-status')),
      modeStatusText: text('mode-status'),
      modePopoverVisible: visible(modePop),
      modePopoverText: modePop ? (modePop.innerText || modePop.textContent || '').trim() : null,
      modeTitleText: text('mode-title'),
      modeInstructionText: content('mode-instruction'),
      modeConfirmVisible: visible(document.querySelector('#mode-popover [data-mode-confirm]')),
      modeConfirmText: text('mode-confirm'),
      modeCancelVisible: visible(document.querySelector('#mode-popover [data-mode-cancel]')),
      modesState: modes,
      endedSessions,
      conversation: conv,
      micChecked: $id('microphone') ? $id('microphone').checked : null,
      micLabel: text('v4-mic-label'),
      speakPressed: $id('v4-speak') ? $id('v4-speak').getAttribute('aria-pressed') : null,
      speakLabel: text('v4-speak-label'),
      voicePopoverVisible: visible($id('voice-popover')),
      previewStatusText: (() => {
        const el = document.querySelector('#voice-popover [data-preview-status]');
        return el ? (el.innerText || el.textContent || '').trim() : null;
      })(),
      activeTracks,
      bodyTextHasTrue: /(^|\\s)true(\\s|$)/.test((document.body.innerText || '')),
      bodyText: (document.body.innerText || '').slice(0, 4000),
      errors: (window.__b028?.errors || []).slice(),
    };
  })()`);
}

async function observerState() {
  return evaluate(`(() => {
    const R = window.__b028 || {};
    const sockets = (R.sockets || []).slice();
    return {
      fetches: (R.fetches || []).map((f) => ({ url: f.url, method: f.method, at: f.at, doneAt: f.doneAt, status: f.status, error: f.error })),
      sockets,
      activeSockets: sockets.filter((s) => s.openAt && !s.closeAt && s.closeCalledAt == null).length,
      wsSent: (R.wsSent || []).slice(),
      wsMessages: (R.wsMessages || []).slice(),
      injected: (R.injected || []).slice(),
      errors: (R.errors || []).slice(),
      gum: (R.gum || []).slice(),
      tracks: (R.tracks || []).map((t) => ({ kind: t.kind, readyState: t.readyState })),
      trackStops: (R.trackStops || []).slice(),
      inputEvents: (R.inputEvents || []).slice(),
      clicks: (R.clicks || []).slice(),
      mediaPauses: (R.mediaPauses || []).slice(),
      mediaPlays: (R.mediaPlays || []).slice(),
      audioCloses: (R.audioCloses || []).slice(),
      urlRevokes: (R.urlRevokes || []).slice(),
      blocked: (R.blockedSockets || []).length,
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

async function setDraftSelection(value, start, end) {
  await fillInput(value);
  return evaluate(`(() => {
    const input = document.getElementById('v4-input');
    input.focus();
    input.setSelectionRange(${Number(start)}, ${Number(end)});
    return { value: input.value, selectionStart: input.selectionStart, selectionEnd: input.selectionEnd };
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

async function startServer(mode, baseDir) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b028_server.py"), mode], {
    cwd: root, env: { ...process.env, PSYCHE_B028_TMP: runtimeRoot },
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
    async releaseClose() {
      const response = await fetch(origin + "/__test/release_close", { method: "POST", headers: { Origin: origin } });
      assert.equal(response.status, 200, "fixture release status");
      return response.json();
    },
  };
}

async function waitShell() {
  await waitFor(() => evaluate("!!(document.getElementById('v4-input') && window.__b028)"), "page shell", 12000);
}

async function waitModule() {
  await waitShell();
  await waitFor(() => evaluate("!!(window.__psycheClockWeather && document.getElementById('scenery-choice'))"), "module initialized", 12000);
}

async function waitOnline(minSockets = 1, timeout = 12000) {
  return waitFor(async () => {
    const state = await evaluate(`(() => {
      const R = window.__b028 || {};
      const sockets = R.sockets || [];
      const active = sockets.filter((s) => s.openAt && !s.closeAt && s.closeCalledAt == null);
      const last = sockets[sockets.length - 1];
      return {
        brand: (document.getElementById('brand-status')?.innerText || '').trim(),
        socketCount: sockets.length,
        active: active.length,
        lastOpen: !!(last && last.openAt && !last.closeAt && last.closeCalledAt == null),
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
  try {
    await waitModule();
  } catch (error) {
    // A navigation can occasionally race with the previous page teardown in
    // headless Chrome; reload once and require the real module to initialize.
    await cdp.call("Page.reload", { ignoreCache: true });
    await waitModule();
  }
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

function assistantMessages(state) {
  return (state.conversation || []).filter((m) => m.role === "assistant");
}

function assistantText(state) {
  return assistantMessages(state).map((m) => m.text).join("");
}

async function waitSentCount(count, timeout = 10000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const obs = await observerState();
    if (inputTexts(obs).length >= count) return obs;
    await sleep(25);
  }
  const obs = await observerState();
  throw new Error("Timed out waiting for input.text count " + count + " (got " + inputTexts(obs).length + ")");
}

async function waitState(predicate, label, timeout = 12000, interval = 25) {
  return waitFor(async () => {
    const state = await pageState();
    return predicate(state) ? state : null;
  }, label, timeout, interval);
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) >= 0) {
    count += 1;
    index += needle.length;
  }
  return count;
}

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

async function enableSpeak() {
  await clickSelector("#v4-speak");
  await waitFor(async () => {
    const s = await pageState();
    return s.speakPressed === "true" && /播报开/.test(s.speakLabel || "") ? s : null;
  }, "speech output enabled", 10000);
}

async function dismissLetterIfOpen() {
  const present = await evaluate("!!document.querySelector('dialog.letter-wrap[open]')");
  if (!present) return false;
  await clickSelector("dialog.letter-wrap[open] button");
  await waitFor(() => evaluate("!document.querySelector('dialog.letter-wrap[open]')"), "letter dismissed", 5000);
  return true;
}

async function openEndPopover() {
  await clickSelector("#menu-end");
  await waitFor(async () => {
    const s = await pageState();
    return s.endPopoverVisible && s.endConfirmVisible !== false ? s : null;
  }, "end popover visible", 5000);
}

async function confirmEndAndGetTiming() {
  const info = await evaluate(`(() => {
    const btn = document.querySelector('#end-popover [data-end-confirm]');
    if (!btn) return { ok: false };
    const at = performance.now();
    btn.click();
    return { ok: true, at, text: (btn.innerText || '').trim() };
  })()`);
  assert.equal(info.ok, true, "confirm-end button present");
  return info;
}

async function installFlowLog() {
  return evaluate(`(() => {
    window.__b028FlowLog = [];
    const el = document.getElementById('flow-current');
    if (!el) return false;
    const mo = new MutationObserver(() => {
      window.__b028FlowLog.push({ at: performance.now(), text: el.textContent || '' });
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    window.__b028FlowMo = mo;
    window.__b028FlowReset = () => { window.__b028FlowLog.length = 0; };
    return true;
  })()`);
}
async function flowLog() { return evaluate("(window.__b028FlowLog || []).slice()"); }

async function waitNewSession(server, initialBootstrapCount = 1) {
  const stats = await waitFor(async () => {
    const s = await server.stats();
    return s.bootstrap_requests >= initialBootstrapCount + 1 && s.bootstrap_sessions.length >= 2 ? s : null;
  }, "new session bootstrap", 12000);
  await waitState((s) => /已连接/.test(s.brand || "") && s.newChatVisible === false && s.dockEnded === false && s.inputDisabled === false,
    "new session online", 12000);
  return stats;
}

async function startNewSessionViaButton(server, initialBootstrapCount = 1) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await dismissLetterIfOpen();
    const before = (await server.stats()).bootstrap_requests;
    await clickSelector("#v4-new-chat");
    const outcome = await waitFor(async () => {
      const stats = await server.stats();
      if (stats.bootstrap_requests > before) return { started: true };
      const letterOpen = await evaluate("!!document.querySelector('dialog.letter-wrap[open]')");
      return letterOpen ? { started: false, letterOpen: true } : null;
    }, "new chat click accepted", 4000, 40);
    if (outcome.started) return waitNewSession(server, initialBootstrapCount);
  }
  return waitNewSession(server, initialBootstrapCount);
}

// ------------------------------------------------------------------ U015
async function caseU015(run, baseDir) {
  if (run === 1) {
    const server = await startServer("close_hang", baseDir);
    try {
      await startPage(server);
      const before = await server.stats();
      const oldSid = before.bootstrap_sessions[0];
      await openEndPopover();
      const clickInfo = await evaluate(`(() => {
        const btn = document.querySelector('#end-popover [data-end-confirm]');
        const at = performance.now();
        btn.click(); btn.click();
        const input = document.getElementById('v4-input');
        return {
          at,
          newChatVisible: !document.getElementById('v4-new-chat').hidden,
          dockEnded: document.getElementById('dock').classList.contains('ended'),
          brand: (document.getElementById('brand-status').innerText || '').trim(),
          stateText: (document.getElementById('state-text').innerText || '').trim(),
          inputDisabled: input.disabled,
        };
      })()`);
      assert.equal(clickInfo.newChatVisible, true, "new chat is available synchronously after confirm");
      assert.equal(clickInfo.dockEnded, true, "dock switches to ended immediately");
      assert.match(clickInfo.brand, /会话已结束/);
      assert.equal(clickInfo.inputDisabled, true, "input locked after ending");
      const timeoutState = await waitState((s) => /服务端关闭未确认/.test(s.endStatusText || ""), "close timeout notice", 7500);
      assert.match(timeoutState.endStatusText, /本页已结束，服务端关闭未确认/);
      assert.equal(timeoutState.newChatVisible, true, "new chat remains available after timeout");
      await sleep(250);
      const statsAfterTimeout = await server.stats();
      assert.equal(statsAfterTimeout.close_requests.length, 1, "double confirm issued one close request");
      const statsNew = await startNewSessionViaButton(server, 1);
      assert.equal(statsNew.bootstrap_sessions.length >= 2, true);
      const newSid = statsNew.bootstrap_sessions[statsNew.bootstrap_sessions.length - 1];
      assert.notEqual(newSid, oldSid, "new session has a distinct session id");
      assert.notEqual(statsNew.bootstrap_pages[1], statsNew.bootstrap_pages[0], "new page instance id");
      await server.releaseClose();
      await sleep(350);
      const afterRelease = await pageState();
      assert.match(afterRelease.brand, /已连接/, "new session unaffected by late old close response");
      assert.equal(afterRelease.endPopoverVisible, false, "old end popover stays hidden in new session");
      assert.equal(afterRelease.endStatusText, null, "old close result does not write into new session");
      assert.equal(afterRelease.newChatVisible, false, "new session is active");
      const oldRecord = (afterRelease.endedSessions || []).find((r) => r.session_id === oldSid);
      assert.ok(oldRecord, "old ended-session record kept");
      assert.match(oldRecord.status || "", /本页已结束，服务端关闭未确认/);
      const statsFinal = await server.stats();
      assert.equal(statsFinal.close_requests.length, 1, "no duplicate close request after new session");
      await fillInput("新会话里说一句");
      await pressEnter();
      const obs = await waitSentCount(1);
      assert.equal(inputTexts(obs)[0].text, "新会话里说一句");
      return {
        variant: "double-confirm + timeout + new session + late old response",
        oldSid, newSid, clickInfo, timeoutStatus: timeoutState.endStatusText,
        oldRecord, newSessionBrand: afterRelease.brand, closeRequests: statsFinal.close_requests,
        sent: inputTexts(obs), errors: obs.errors,
      };
    } finally { await server.stop(); }
  }
  if (run === 2) {
    const server = await startServer("close_hang", baseDir);
    try {
      await server.set({ synth_seconds: "4.0", reply_gap_ms: "0", reply_script: "single" });
      await startPage(server);
      await enableMic(server);
      await enableSpeak();
      await fillInput("请说一句长一点的话。");
      await pressEnter();
      await waitSentCount(1);
      await waitFor(async () => {
        const s = await pageState();
        const obs = await observerState();
        const stats = await server.stats();
        return /正在说/.test(s.stateText || "") && stats.synth_calls >= 1
          && obs.wsMessages.some((x) => x.m && x.m.type === "reply.audio") ? { s, obs, stats } : null;
      }, "TTS speaking before end", 12000);
      await clickSelector("#menu-voice");
      await waitFor(async () => (await pageState()).voicePopoverVisible, "voice popover visible", 5000);
      await clickSelector('.voice-preview[data-preview="B"]');
      const previewState = await waitState((s) => /正在试听/.test(s.previewStatusText || ""), "preview audio playing", 8000);
      assert.equal(previewState.micChecked, true, "microphone active before end");
      const obsBefore = await observerState();
      assert.ok(obsBefore.tracks.some((t) => t.kind === "audio" && t.readyState === "live"), "live audio track before end");
      const stateBefore = await pageState();
      await clickSelector("#menu-end");
      await waitFor(async () => (await pageState()).endPopoverVisible, "end popover visible", 5000);
      const clickInfo = await confirmEndAndGetTiming();
      const immediate = await pageState();
      assert.equal(immediate.newChatVisible, true, "new chat available immediately before close response");
      assert.match(immediate.brand, /会话已结束/);
      assert.equal(immediate.stateText, "已结束");
      const obsImmediate = await observerState();
      await waitFor(async () => {
        const s = await server.stats();
        return s.close_requests.length >= 1 ? s : null;
      }, "close request observed", 5000);
      const closeAt = await waitFor(async () => {
        const obs = await observerState();
        const f = obs.fetches.find((x) => x.method === "DELETE" && x.url.includes("/api/session/"));
        return f ? f.at : null;
      }, "DELETE close fetch", 5000);
      const trackStop = obsImmediate.trackStops.filter((x) => x.kind === "audio").map((x) => x.at);
      const previewPauses = obsImmediate.mediaPauses.map((x) => x.at);
      const audioCloses = obsImmediate.audioCloses.map((x) => x.at);
      const revokes = obsImmediate.urlRevokes.map((x) => x.at);
      assert.ok(trackStop.length >= 1, "microphone tracks stopped at confirm");
      assert.ok(previewPauses.length >= 1, "preview audio paused at confirm");
      assert.ok(audioCloses.length >= 1, "speech audio context closed at confirm");
      assert.ok(revokes.length >= 1, "preview object URL revoked at confirm");
      assert.ok(Math.max(...trackStop) <= closeAt + 1, "track released before close network request");
      assert.ok(Math.max(...previewPauses) <= closeAt + 1, "preview paused before close network request");
      assert.ok(Math.max(...audioCloses) <= closeAt + 1, "speech audio closed before close network request");
      assert.equal(obsImmediate.activeSockets, 0, "old websocket released before close response");
      const statsPending = await server.stats();
      assert.equal(statsPending.close_requests.length, 1, "one close request issued");
      assert.equal(statsPending.close_requests[0].finished_at, null, "close request still pending at release assertions");
      await server.releaseClose();
      const doneState = await waitState((s) => /对话已结束/.test(s.endStatusText || ""), "close success status", 5000);
      assert.match(doneState.endStatusText, /对话已结束/);
      assert.equal(doneState.newChatVisible, true);
      const record = (doneState.endedSessions || [])[0];
      assert.ok(record && /对话已结束/.test(record.status || ""), "old session records successful close");
      return {
        variant: "TTS speaking + mic + preview released synchronously before close",
        clickInfo, closeAt, trackStop, previewPauses, audioCloses, revokes,
        activeSocketsAtConfirm: obsImmediate.activeSockets,
        closeRequests: statsPending.close_requests, status: doneState.endStatusText,
        oldRecord: record, errors: obsImmediate.errors,
      };
    } finally { await server.stop(); }
  }
  if (run === 3) {
    const server = await startServer("close_hang", baseDir);
    try {
      await startPage(server);
      const before = await server.stats();
      const oldSid = before.bootstrap_sessions[0];
      await openEndPopover();
      await confirmEndAndGetTiming();
      const ended = await pageState();
      assert.equal(ended.newChatVisible, true);
      const statsNew = await startNewSessionViaButton(server, 1);
      const newSid = statsNew.bootstrap_sessions[statsNew.bootstrap_sessions.length - 1];
      assert.notEqual(newSid, oldSid);
      await server.releaseClose();
      await waitFor(async () => {
        const s = await pageState();
        const r = (s.endedSessions || []).find((x) => x.session_id === oldSid);
        return r && /对话已结束/.test(r.status || "") ? s : null;
      }, "old session close success recorded", 5000);
      await sleep(200);
      const state = await pageState();
      assert.match(state.brand, /已连接/, "new session stays online");
      assert.equal(state.endPopoverVisible, false);
      assert.equal(state.endStatusText, null, "old response does not touch new session dom");
      assert.equal(state.inputDisabled, false);
      assert.equal(state.newChatVisible, false);
      assert.ok(!/服务端关闭未确认/.test(state.bodyText || ""), "old failure text absent in new session");
      const oldRecord = (state.endedSessions || []).find((x) => x.session_id === oldSid);
      assert.match(oldRecord.status || "", /对话已结束/);
      assert.equal((state.endedSessions || []).some((x) => x.session_id === newSid), false, "new session has no ended record");
      const stats = await server.stats();
      assert.equal(stats.close_requests.length, 1, "old response issued one close request only");
      return {
        variant: "start new session immediately, old close response arrives before timeout",
        oldSid, newSid, oldRecord, brand: state.brand, closeRequests: stats.close_requests,
        errors: (await observerState()).errors,
      };
    } finally { await server.stop(); }
  }
  if (run === 4) {
    const server = await startServer("close_hang", baseDir);
    try {
      await startPage(server);
      const before = await server.stats();
      const oldSid = before.bootstrap_sessions[0];
      await openEndPopover();
      await confirmEndAndGetTiming();
      const timeoutState = await waitState((s) => /服务端关闭未确认/.test(s.endStatusText || ""), "timeout status before new session", 7500);
      assert.match(timeoutState.endStatusText, /本页已结束，服务端关闭未确认/);
      const statsNew = await startNewSessionViaButton(server, 1);
      const newSid = statsNew.bootstrap_sessions[statsNew.bootstrap_sessions.length - 1];
      assert.notEqual(newSid, oldSid);
      const released = await server.releaseClose();
      assert.ok(released.close_requests.length >= 1, "server-side old close still pending when released");
      await sleep(350);
      const state = await pageState();
      assert.match(state.brand, /已连接/);
      assert.equal(state.endPopoverVisible, false);
      assert.equal(state.endStatusText, null, "late old timeout result not written into new session");
      const oldRecord = (state.endedSessions || []).find((x) => x.session_id === oldSid);
      assert.match(oldRecord.status || "", /服务端关闭未确认/, "old record keeps timeout result after late release");
      assert.ok(!/服务端关闭未确认/.test(state.bodyText || ""), "timeout text not shown in new session");
      const stats = await server.stats();
      assert.equal(stats.close_requests.length, 1, "no repeat close after late release");
      assert.equal(stats.close_requests[0].released, true, "late server request completed");
      return {
        variant: "timeout then new session, late server release cannot overwrite",
        oldSid, newSid, oldRecord, brand: state.brand, closeRequests: stats.close_requests,
        errors: (await observerState()).errors,
      };
    } finally { await server.stop(); }
  }
  if (run === 5) {
    const server = await startServer("close_fail", baseDir);
    try {
      await startPage(server);
      const before = await server.stats();
      const oldSid = before.bootstrap_sessions[0];
      await openEndPopover();
      await confirmEndAndGetTiming();
      const failState = await waitState((s) => /服务端关闭未确认/.test(s.endStatusText || ""), "server close failure notice", 4000);
      assert.match(failState.endStatusText, /本页已结束，服务端关闭未确认/);
      assert.equal(failState.newChatVisible, true);
      const oldRecord = (failState.endedSessions || []).find((x) => x.session_id === oldSid);
      assert.match(oldRecord.status || "", /服务端关闭未确认/);
      const statsNew = await startNewSessionViaButton(server, 1);
      const newSid = statsNew.bootstrap_sessions[statsNew.bootstrap_sessions.length - 1];
      assert.notEqual(newSid, oldSid);
      await sleep(200);
      const state = await pageState();
      assert.match(state.brand, /已连接/);
      assert.equal(state.endStatusText, null);
      assert.equal(state.endPopoverVisible, false);
      const stats = await server.stats();
      assert.equal(stats.close_requests.length, 1, "failed close not retried automatically");
      assert.equal(stats.close_requests[0].finished_at !== null, true, "failed close recorded");
      return {
        variant: "server close failure result + new session",
        oldSid, newSid, oldRecord, status: failState.endStatusText, brand: state.brand,
        closeRequests: stats.close_requests, errors: (await observerState()).errors,
      };
    } finally { await server.stop(); }
  }
  throw new Error("unknown U015 run " + run);
}

// ------------------------------------------------------------------ U017
async function caseU017(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    let script, sentences, duplicateKind, duplicateText;
    if (run === 1) {
      script = "two"; sentences = ["第一句已经审核。", "第二句也是审核过的。"];
      duplicateKind = "reply.text"; duplicateText = sentences[0];
    } else if (run === 2) {
      script = "three"; sentences = ["第一句已经审核。", "第二句也已经审核。", "第三句同样审核完成。"];
      duplicateKind = "reply.text"; duplicateText = sentences[1];
    } else if (run === 3) {
      script = "two"; sentences = ["第一句已经审核。", "第二句也是审核过的。"];
      duplicateKind = "reply.delta"; duplicateText = sentences[0];
    } else if (run === 4) {
      script = "two"; sentences = ["第一句已经审核。", "第二句也是审核过的。"];
      duplicateKind = "none"; duplicateText = "";
    } else {
      script = "three"; sentences = ["第一句已经审核。", "第二句也已经审核。", "第三句同样审核完成。"];
      duplicateKind = "reply.text"; duplicateText = sentences[2];
    }
    const gap = run === 4 ? 900 : 650;
    await server.set({ reply_script: script, reply_gap_ms: String(gap) });
    await startPage(server);
    if (duplicateKind === "reply.text") {
      await evaluate(`(() => { const R = window.__b028; R.duplicateReplyText = ${JSON.stringify(duplicateText)}; R.duplicateReplyTextRemaining = 1; })()`);
    } else if (duplicateKind === "reply.delta") {
      await evaluate(`(() => { const R = window.__b028; R.duplicateDeltaText = ${JSON.stringify(duplicateText)}; R.duplicateDeltaRemaining = 1; })()`);
    }
    const userText = ["请把审核后的句子念给我听一。", "请把审核后的句子念给我听二。", "请把审核后的句子念给我听三。", "请给我一段有停顿的两句回复。", "请给我三句审核后的完整回复。"][run - 1];
    assert.equal(await installFlowLog(), true, "flow log observer installed");
    await evaluate("window.__b028FlowReset()");
    await fillInput(userText);
    await pressEnter();
    await waitSentCount(1);
    const full = sentences.join("");
    // Wait for the first approved sentence to be delivered and rendered.
    await waitFor(async () => {
      const obs = await observerState();
      const state = await pageState();
      const gotText = obs.wsMessages.some((x) => x.m && x.m.type === "reply.text" && x.m.text === sentences[0]);
      return gotText && (state.flowVisibleText || "").includes(sentences[0]) ? { obs, state } : null;
    }, "first approved sentence visible", 8000);
    const firstState = await pageState();
    assert.equal(countOccurrences(firstState.flowVisibleText, sentences[0]), 1, "first sentence shown exactly once at first arrival");
    if (run === 4) {
      await sleep(120);
      const midState = await pageState();
      const midObs = await observerState();
      assert.equal(countOccurrences(midState.flowVisibleText, sentences[0]), 1, "first sentence once before second arrives");
      assert.equal((midState.flowVisibleText || "").includes(sentences[1]), false, "second sentence not prematurely rendered");
      assert.equal(midObs.wsMessages.some((x) => x.m && x.m.type === "reply.text" && x.m.text === sentences[1]), false, "second sentence not yet delivered");
      assert.ok(!/共\s*\d+\s*句/.test(midState.flowMetaText || ""), "no predicted total sentence count in meta: " + midState.flowMetaText);
      assert.ok(!/第\s*2\s*句/.test(midState.flowMetaText || ""), "no fabricated next-sentence number before delivery: " + midState.flowMetaText);
    }
    // Wait for any duplicate replay to be processed before the next sentence arrives.
    if (duplicateKind !== "none") {
      await waitFor(async () => {
        const obs = await observerState();
        return obs.injected.some((x) => x.type === duplicateKind && x.text === duplicateText) ? obs : null;
      }, "duplicate replay delivered", 5000);
      await sleep(100);
      const dupState = await pageState();
      assert.equal(countOccurrences(dupState.flowVisibleText, duplicateText), 1, "duplicate " + duplicateKind + " not rendered twice");
    }
    // Wait for every sentence and the terminal state.
    await waitFor(async () => {
      const state = await pageState();
      const obs = await observerState();
      const allText = obs.wsMessages.filter((x) => x.m && x.m.type === "reply.text").map((x) => x.m.text);
      return sentences.every((s) => allText.includes(s)) && assistantText(state) === full
        && normalizeText(state.flowCurrentText) === full ? { state, obs } : null;
    }, "all approved sentences visible and terminal", 12000);
    const finalState = await pageState();
    const finalObs = await observerState();
    assert.equal(normalizeText(finalState.flowCurrentText), full, "terminal caption equals approved sentence sequence");
    for (const sentence of sentences) {
      assert.equal(countOccurrences(finalState.flowVisibleText, sentence), 1, "terminal flow shows each sentence once: " + sentence);
    }
    assert.ok(!/共\s*\d+\s*句/.test(finalState.flowMetaText || ""), "meta avoids total sentence prediction: " + finalState.flowMetaText);
    assert.ok(!/(预估|预计|共\s*\d)/.test(finalState.flowMetaText || ""), "meta avoids fabricated progress wording");
    const assistant = assistantMessages(finalState);
    assert.equal(assistant.length, 1, "history keeps one assistant turn entry");
    assert.equal(assistant[0].text, full, "history assistant text equals approved sequence");
    assert.equal(userMessages(finalState).length, 1, "one user message in history");
    const deltaTexts = finalObs.wsMessages.filter((x) => x.m && x.m.type === "reply.delta" && x.m.text).map((x) => x.m.text);
    for (const text of deltaTexts) {
      assert.ok(sentences.includes(text), "only approved sentence text delivered on delta stream: " + text);
    }
    assert.ok(!finalObs.wsMessages.some((x) => x.m && /未审|UNREVIEWED|RAW_TOKEN/.test(String(x.m.text || ""))), "no raw unapproved fragment on wire");
    // Every intermediate render must keep earlier approved sentences visible and never duplicate one.
    const log = await flowLog();
    const snapshots = log.map((entry) => entry.text).filter((text) => text && sentences.some((sentence) => text.includes(sentence)));
    assert.ok(snapshots.length >= sentences.length, "flow-current rendered incrementally: " + JSON.stringify(snapshots));
    const allowedSnapshots = new Set(sentences.map((_, index) => sentences.slice(0, index + 1).join("")));
    for (const snapshot of snapshots) {
      assert.ok(allowedSnapshots.has(snapshot), "flow-current snapshot kept every approved sentence once: " + JSON.stringify(snapshot));
    }
    const lastSnapshot = snapshots[snapshots.length - 1];
    assert.equal(normalizeText(lastSnapshot), full, "terminal rendered snapshot equals approved sequence");
    assert.equal(finalObs.errors.length, 0, "no page errors: " + JSON.stringify(finalObs.errors));
    const metas = [
      { stage: "first", meta: firstState.flowMetaText, current: firstState.flowCurrentText },
      { stage: "final", meta: finalState.flowMetaText, current: finalState.flowCurrentText },
    ];
    return {
      variant: script + " + duplicate " + duplicateKind + " + gap " + gap,
      sentences, full, duplicateKind, duplicateText,
      injected: finalObs.injected, deltaTexts: deltaTexts.slice(), metas,
      snapshots: snapshots.slice(0, 60), snapshotCount: snapshots.length,
      assistant, userCount: userMessages(finalState).length,
      flowVisibleText: finalState.flowVisibleText,
      flowMetaText: finalState.flowMetaText,
      errors: finalObs.errors,
    };
  } finally { await server.stop(); }
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, "");
}

// ------------------------------------------------------------------ U018
async function caseU018(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    const failMode = ["first", "second", "mid"][run - 1];
    const drafts = ["失败时保留的草稿甲", "失败时保留的草稿乙，继续写", "失败时保留的草稿丙"];
    const draft = drafts[run - 1];
    await server.set({ reply_script: "three_audio", reply_gap_ms: "120", synth_fail: failMode, synth_seconds: "0.35" });
    await startPage(server);
    await enableSpeak();
    const beforeShot = await screenshot("U018-run" + run + "-before");
    const userText = "请用三句话告诉我。";
    await fillInput(userText);
    await pressEnter();
    await waitSentCount(1);
    // Edit a draft while the turn is failing; it must survive intact.
    const draftInfo = await setDraftSelection(draft, 3, 6);
    const full = THREE_AUDIO.join("");
    const failureEarly = await waitState((s) => {
      const fb = s.replyFeedbackText || "";
      return fb.includes("语音失败，已转文字") && s.replyFeedbackVisible && (s.stateText || "").includes("语音失败，已转文字");
    }, "TTS failure feedback visible in state and local notice", 15000);
    assert.match(failureEarly.stateText || "", /语音失败，已转文字/);
    const failureState = await waitState((s) => {
      const fb = s.replyFeedbackText || "";
      const hasAll = THREE_AUDIO.every((sentence) => countOccurrences(normalizeText(s.flowCurrentText), normalizeText(sentence)) === 1)
        && normalizeText(s.flowCurrentText) === normalizeText(full)
        && assistantText(s) === full;
      return fb.includes("语音失败，已转文字") && s.replyFeedbackVisible && hasAll;
    }, "all three approved sentences readable after TTS failure", 15000);
    const afterShot = await screenshot("U018-run" + run + "-after");
    assert.match(failureState.replyFeedbackText || "", /语音失败，已转文字/);
    assert.equal(normalizeText(failureState.flowCurrentText), normalizeText(full), "all three approved sentences visible in order");
    for (const sentence of THREE_AUDIO) {
      assert.equal(countOccurrences(failureState.flowVisibleText, sentence), 1, "visible once: " + sentence);
    }
    assert.equal(assistantText(failureState), full, "history keeps all approved sentences");
    const assistant = assistantMessages(failureState);
    assert.equal(assistant.length, 1, "one assistant entry with all sentences");
    assert.equal(userMessages(failureState).length, 1);
    assert.equal(failureState.inputValue, draft, "editor draft preserved through TTS failure");
    assert.equal(failureState.inputSelectionStart, draftInfo.selectionStart, "draft selection start preserved");
    assert.equal(failureState.inputSelectionEnd, draftInfo.selectionEnd, "draft selection end preserved");
    assert.equal(failureState.inputDisabled, false, "input stays editable after TTS failure");
    assert.equal(failureState.sendDisabled, false, "send stays enabled after TTS failure");
    const synthStats = await server.stats();
    assert.ok(synthStats.synth_calls >= 1, "TTS synthesis was actually attempted");
    assert.ok(synthStats.synth.some((x) => THREE_AUDIO.includes(x.text)), "TTS fixture saw approved sentences");
    // Next round submits the preserved draft directly.
    await server.set({ reply_script: "single", reply_gap_ms: "0" });
    await pressEnter();
    const nextObs = await waitSentCount(2);
    const sent = inputTexts(nextObs);
    assert.equal(sent.length, 2, "next round sent immediately");
    assert.equal(sent[1].text, draft, "next round carried the preserved draft verbatim");
    const provider = await waitFor(async () => {
      const s = await server.stats();
      return s.provider.some((p) => p.text === draft) ? s : null;
    }, "next round accepted by server", 5000);
    await waitState((s) => s.inputValue === "" && s.inputDisabled === false && s.sendDisabled === false,
      "input cleared and usable after next round", 5000);
    await sleep(150);
    const nextObs2 = await observerState();
    assert.equal(nextObs2.errors.length, 0, "no page errors: " + JSON.stringify(nextObs2.errors));
    return {
      variant: "synth failure=" + failMode,
      draft, draftInfo, userText, full,
      failure: {
        stateText: failureEarly.stateText, feedback: failureState.replyFeedbackText,
        flowCurrent: failureState.flowCurrentText, flowMeta: failureState.flowMetaText,
        assistant: assistantText(failureState),
      },
      beforeShot, afterShot,
      sent: sent.map((x) => ({ text: x.text, input_id: x.input_id })),
      synthCalls: provider.synth_calls, providerTexts: provider.provider.map((p) => p.text),
      errors: nextObs2.errors,
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U019
async function installSrObserver() {
  return evaluate(`(() => {
    window.__b028Sr = [];
    const target = document.getElementById('sr-status');
    if (!target) return { ok: false, reason: 'missing-sr-status' };
    window.__b028Sr.push({ kind: 'init', at: performance.now(), text: (target.textContent || '').trim() });
    const mo = new MutationObserver(() => {
      window.__b028Sr.push({ kind: 'mutation', at: performance.now(), text: (target.textContent || '').trim() });
    });
    mo.observe(target, { childList: true, subtree: true, characterData: true });
    window.__b028SrMo = mo;
    return { ok: true, role: target.getAttribute('role'), live: target.getAttribute('aria-live') };
  })()`);
}

async function srEvents() {
  return evaluate("(window.__b028Sr || []).slice()");
}

async function caseU019(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    const script = run === 2 ? "two" : "one";
    await server.set({ asr_script: script });
    await startPage(server);
    const srSetup = await installSrObserver();
    assert.equal(srSetup.ok, true, "screen-reader status region exists: " + JSON.stringify(srSetup));
    if (run === 3) {
      await evaluate(`(() => { const R = window.__b028; R.duplicateFinalText = '今天的风很大'; R.duplicateFinalRemaining = 1; })()`);
    }
    await enableMic(server);
    // Capture the temporary draft while partial transcripts are on screen.
    const partialState = await waitFor(async () => {
      const obs = await observerState();
      const state = await pageState();
      const partials = obs.wsMessages.filter((x) => x.m && x.m.type === "transcript" && x.m.is_final === false)
        .map((x) => x.m.text);
      const interesting = script === "two" ? partials.includes("今天的风") && partials.includes("今天") : partials.includes("今天的风");
      const hasDraft = /草稿/.test(state.flowPrevText || "") && (state.flowPrevText || "").includes("今天的风")
        && !(state.flowPrevText || "").includes("今天的风很大");
      return interesting && hasDraft && userMessages(state).length === 0 ? { obs, state, partials } : null;
    }, "partial transcript draft visible", 8000, 15);
    assert.match(partialState.state.flowPrevClass || "", /draft/, "draft transcript styled as draft");
    assert.match(partialState.state.flowPrevText || "", /草稿/, "temporary transcript labelled 草稿");
    assert.equal(partialState.state.flowPrevText.includes("今天的风很大"), false, "final text not shown in draft stage");
    assert.equal(userMessages(partialState.state).length, 0, "temporary transcript not written to history");
    assert.equal(partialState.state.bodyTextHasTrue, false, "no literal true displayed in draft state");
    assert.ok(partialState.partials.every((p) => p !== "今天的风很大"), "final text not yet delivered at draft capture");
    // Wait for final transcript, history, and screen-reader announcement.
    await waitFor(async () => {
      const obs = await observerState();
      const state = await pageState();
      const finalSeen = obs.wsMessages.some((x) => x.m && x.m.type === "transcript" && x.m.is_final === true && x.m.text === "今天的风很大");
      const users = userMessages(state);
      const ev = await srEvents();
      const announced = ev.some((e) => (e.text || "").includes("今天的风很大"));
      return finalSeen && users.length === 1 && users[0].text === "今天的风很大"
        && /你：今天的风很大/.test(state.flowPrevText || "") && announced ? { obs, state, ev } : null;
    }, "final transcript applied once", 10000);
    if (run === 3) {
      await waitFor(async () => {
        const obs = await observerState();
        return obs.injected.some((x) => x.type === "transcript.final" && x.text === "今天的风很大") ? obs : null;
      }, "duplicate final transcript replayed", 5000);
      await sleep(180);
    }
    const finalState = await pageState();
    const finalObs = await observerState();
    const events = await srEvents();
    const users = userMessages(finalState);
    assert.equal(users.length, 1, "final transcript written to history exactly once");
    assert.equal(users[0].text, "今天的风很大", "history stores final text only");
    assert.equal(countOccurrences(finalState.flowPrevText || "", "今天的风很大"), 1, "final text displayed once");
    assert.equal(finalState.bodyTextHasTrue, false, "no literal true displayed after final");
    assert.equal(finalObs.errors.length, 0, "no page errors: " + JSON.stringify(finalObs.errors));
    const stats = await server.stats();
    assert.equal(stats.synth_calls, 0, "voice recognition never triggers repeated speech playback");
    const finalAnnouncements = events.filter((e) => (e.text || "").includes("今天的风很大"));
    assert.equal(finalAnnouncements.length, 1, "complete final transcript announced once: " + JSON.stringify(finalAnnouncements));
    assert.equal(events.some((e) => (e.text || "").includes("true")), false, "screen-reader events never announce true");
    const partialAnnouncement = events.filter((e) => /今天的风(?!很大)/.test(e.text || ""));
    assert.equal(partialAnnouncement.length, 0, "temporary transcript not announced as final: " + JSON.stringify(partialAnnouncement));
    return {
      variant: "asr=" + script + (run === 3 ? " + duplicate final replay" : ""),
      partials: partialState.partials, draft: {
        flowPrev: partialState.state.flowPrevText, className: partialState.state.flowPrevClass,
        historyUsers: userMessages(partialState.state).length,
      },
      final: {
        flowPrev: finalState.flowPrevText, historyUsers: users,
        srText: finalState.srStatusText, srEvents: events,
      },
      injected: finalObs.injected, synthCalls: stats.synth_calls,
      errors: finalObs.errors,
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U021
async function waitModeState(predicate, label, timeout = 8000) {
  return waitState(predicate, label, timeout);
}

async function sendModeViaUi(mode, run, step) {
  const before = await pageState();
  const beforeAssistant = assistantMessages(before).length;
  await clickSelector(`#mode-bar [data-mode="${mode}"]`);
  const previewState = await waitState((s) => s.modePopoverVisible && (s.modeInstructionText || "").includes(MODE_INSTRUCTIONS[mode]),
    "mode preview " + mode, 4000);
  assert.equal(previewState.modeInstructionText, MODE_INSTRUCTIONS[mode], "preview shows complete instruction");
  assert.match(previewState.modePopoverText || "", /发送这条指令/, "preview names the confirm action 发送这条指令");
  assert.equal(previewState.modeConfirmText, "发送这条指令");
  assert.equal(previewState.modeCancelVisible, true);
  // Pending preview must not mark the mode active.
  assert.equal((previewState.modesState && previewState.modesState.active) || null, (before.modesState && before.modesState.active) || null,
    "preview does not change active mode");
  const btnBefore = previewState.modeButtons.find((b) => b.mode === mode);
  assert.equal(btnBefore.ariaPressed, "false", "preview does not mark button pressed");
  await clickSelector("#mode-popover [data-mode-confirm]");
  await waitFor(async () => {
    const s = await pageState();
    return s.modePopoverVisible === false && (s.modeStatusText || "").includes(MODE_LABELS[mode])
      && s.modeButtons.find((b) => b.mode === mode).ariaPressed === "true"
      && assistantMessages(s).length === beforeAssistant + 1
      && assistantMessages(s)[beforeAssistant].text === MODE_REPLIES[mode] ? s : null;
  }, "mode confirmed " + mode, 8000);
  const after = await pageState();
  return { mode, preview: previewState.modePopoverText, after };
}

async function caseU021(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ reply_script: "mode_confirm", reply_gap_ms: "0" });
    await startPage(server);
    const initial = await pageState();
    assert.equal(initial.modeBarVisible, true, "mode bar visible");
    assert.equal(initial.modeButtons.length, 3, "three mode controls");
    assert.deepEqual(initial.modeButtons.map((b) => b.text), ["先听我说", "梳理思路", "练习表达"]);
    for (const btn of initial.modeButtons) {
      assert.equal(btn.disabled, false, "mode button enabled when dialogue confirms support");
      assert.equal(btn.ariaPressed, "false");
    }
    const trace = [];
    let draftInfo = null;
    if (run === 1) {
      trace.push(await sendModeViaUi("listen", run, 1));
    } else if (run === 2) {
      draftInfo = await setDraftSelection("我原本的草稿，先别动。", 2, 5);
      await clickSelector('#mode-bar [data-mode="listen"]');
      const preview = await waitState((s) => s.modePopoverVisible, "preview listen", 4000);
      assert.equal(preview.modeInstructionText, MODE_INSTRUCTIONS.listen);
      await clickSelector("#mode-popover [data-mode-cancel]");
      await waitState((s) => !s.modePopoverVisible, "preview cancelled", 3000);
      const afterCancel = await pageState();
      assert.equal(afterCancel.inputValue, draftInfo.value, "cancel preserves draft value");
      assert.equal(afterCancel.inputSelectionStart, draftInfo.selectionStart, "cancel preserves selection start");
      assert.equal(afterCancel.inputSelectionEnd, draftInfo.selectionEnd, "cancel preserves selection end");
      const obsCancel = await observerState();
      assert.equal(inputTexts(obsCancel).length, 0, "cancel sends nothing");
      assert.equal((afterCancel.modesState && afterCancel.modesState.active) || null, null, "cancel does not activate mode");
      // Now confirm listen after the cancel path.
      await clickSelector('#mode-bar [data-mode="listen"]');
      const preview2 = await waitState((s) => s.modePopoverVisible, "preview listen again", 4000);
      assert.equal(preview2.modeInstructionText, MODE_INSTRUCTIONS.listen);
      assert.match(preview2.modePopoverText || "", /发送这条指令/);
      const beforeAssistant = assistantMessages(preview2).length;
      await clickSelector("#mode-popover [data-mode-confirm]");
      await waitFor(async () => {
        const s = await pageState();
        return !s.modePopoverVisible && /先听我说/.test(s.modeStatusText || "")
          && assistantMessages(s).length === beforeAssistant + 1 ? s : null;
      }, "listen confirmed after cancel", 8000);
      const afterListen = await pageState();
      assert.equal(afterListen.inputValue, draftInfo.value, "confirm keeps original draft editable");
      trace.push({ mode: "listen", preview: preview.modePopoverText, after: afterListen });
    } else {
      trace.push(await sendModeViaUi("listen", run, 1));
      trace.push(await sendModeViaUi("organize", run, 2));
    }
    if (run === 1) {
      trace.push(await sendModeViaUi("organize", run, 2));
      trace.push(await sendModeViaUi("rehearse", run, 3));
    } else if (run === 2) {
      const second = await sendModeViaUi("organize", run, 2);
      assert.equal(second.after.inputValue, draftInfo.value, "organize keeps draft value");
      assert.equal(second.after.inputSelectionStart, draftInfo.selectionStart);
      const third = await sendModeViaUi("rehearse", run, 3);
      assert.equal(third.after.inputValue, draftInfo.value, "rehearse keeps draft value");
      trace.push(second, third);
    } else {
      // Third mode is typed directly as the exact visible instruction.
      const beforeAssistant = assistantMessages(await pageState()).length;
      await setDraftSelection(MODE_INSTRUCTIONS.rehearse, MODE_INSTRUCTIONS.rehearse.length, MODE_INSTRUCTIONS.rehearse.length);
      await pressEnter();
      await waitFor(async () => {
        const s = await pageState();
        return /练习表达/.test(s.modeStatusText || "")
          && s.modeButtons.find((b) => b.mode === "rehearse").ariaPressed === "true"
          && assistantMessages(s).length === beforeAssistant + 1
          && assistantMessages(s)[beforeAssistant].text === MODE_REPLIES.rehearse ? s : null;
      }, "typed rehearse instruction accepted", 8000);
      const after = await pageState();
      trace.push({ mode: "rehearse", typed: true, after });
      assert.equal(after.inputValue, "", "typed normal message clears input");
    }
    const finalState = await pageState();
    const obs = await observerState();
    const sent = inputTexts(obs);
    const expectedInstructions = ["listen", "organize", "rehearse"].map((m) => MODE_INSTRUCTIONS[m]);
    assert.equal(sent.length, 3, "one input.text per mode dispatch");
    assert.deepEqual(sent.map((x) => x.text), expectedInstructions, "each complete visible instruction sent once in order");
    const modeKeys = sent.map((x) => Object.keys(x).filter((k) => !["socket", "at"].includes(k)).sort());
    for (const keys of modeKeys) {
      assert.equal(keys.includes("input_id"), true);
      assert.equal(keys.includes("text"), true);
      assert.equal(keys.some((k) => /mode|interaction|preset/i.test(k)), false, "no hidden mode field sent: " + JSON.stringify(keys));
      assert.equal(keys.every((k) => ["type", "session_id", "input_id", "text", "scene_id", "discovered", "object_id", "environment", "v"].includes(k)), true,
        "input.text uses only existing protocol fields: " + JSON.stringify(keys));
    }
    const stats = await server.stats();
    assert.deepEqual(stats.provider.map((p) => p.text), expectedInstructions, "server received each instruction exactly once");
    const assistant = assistantMessages(finalState);
    assert.equal(assistant.length, 3, "one natural confirmation per mode");
    assert.deepEqual(assistant.map((m) => m.text), [MODE_REPLIES.listen, MODE_REPLIES.organize, MODE_REPLIES.rehearse]);
    for (const step of trace) {
      const expected = MODE_REPLIES[step.mode];
      const visible = (step.after && step.after.bodyText || "").includes(expected)
        || (step.after && step.after.flowVisibleText || "").includes(expected);
      assert.equal(visible, true, "confirmation visible after mode " + step.mode + ": " + expected);
    }
    assert.equal(finalState.modesState.active, "rehearse", "session mode remembered and updated");
    assert.equal(finalState.modeButtons.find((b) => b.mode === "rehearse").ariaPressed, "true");
    assert.equal(finalState.modeButtons.filter((b) => b.ariaPressed === "true").length, 1, "only one active mode button");
    assert.equal(finalState.modeNoteVisible, false, "mode shortcuts are available");
    assert.equal(finalState.bodyTextHasTrue, false, "no literal true displayed");
    assert.equal(obs.errors.length, 0, "no page errors: " + JSON.stringify(obs.errors));
    return {
      variant: run === 1 ? "three UI confirmations" : run === 2 ? "cancel + draft/selection retention + three confirmations" : "two UI confirmations + direct typed instruction",
      draftInfo, trace: trace.map((t) => ({ mode: t.mode, typed: !!t.typed, modeStatus: t.after && t.after.modeStatusText, preview: t.preview || null })),
      sent: sent.map((x) => ({ text: x.text, keys: Object.keys(x).sort() })),
      providerTexts: stats.provider.map((p) => p.text), assistant,
      modesState: finalState.modesState, statusText: finalState.modeStatusText,
      errors: obs.errors,
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U022
async function caseU022(run, baseDir) {
  const server = await startServer(run === 1 ? "old_modes" : "normal", baseDir);
  try {
    await server.set({ reply_script: "single", reply_gap_ms: "0" });
    await startPage(server);
    let state = await pageState();
    const expectUnavailable = async (label) => {
      const s = await waitState((x) => x.modeButtons.length === 3
        && x.modeButtons.every((b) => b.disabled === true && b.ariaDisabled === "true")
        && x.modeNoteVisible && /快捷方式不可用/.test(x.modeNoteText || "")
        && x.modeBarVisible, label, 8000);
      assert.equal(s.modesState.active, null, "no active mode when shortcuts unavailable");
      assert.equal(s.modeButtons.every((b) => b.ariaPressed === "false"), true);
      return s;
    };
    let variant = "";
    let attempts = [];
    let attempt = null;
    const drafts = ["旧服务端下写好的草稿，原样发送", "离线时保留的草稿，等重连再发", "能力撤回后的草稿，仍可普通输入"];
    const draft = drafts[run - 1];
    if (run === 1) {
      variant = "legacy server without interaction_modes";
      await expectUnavailable("legacy mode controls disabled");
      const draftInfo = await setDraftSelection(draft, 2, 6);
      attempts = await evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('#mode-bar [data-mode]'));
        const before = performance.now();
        const results = btns.map((b) => {
          const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
          const dispatched = b.dispatchEvent(ev);
          return { mode: b.dataset.mode, disabled: b.disabled, dispatched };
        });
        return { before, results };
      })()`);
      await sleep(120);
      const afterAttempt = await pageState();
      assert.equal(afterAttempt.modePopoverVisible, false, "disabled shortcut opens no preview");
      assert.equal(afterAttempt.inputValue, draftInfo.value, "draft intact after shortcut attempt");
      assert.equal(afterAttempt.inputSelectionStart, draftInfo.selectionStart);
      assert.equal(afterAttempt.modePopoverVisible, false);
      assert.equal(inputTexts(await observerState()).length, 0, "disabled shortcut sends nothing");
      await pressEnter();
      const obs = await waitSentCount(1);
      const sent = inputTexts(obs);
      assert.equal(sent[0].text, draft, "normal input still sends original draft");
      for (const key of Object.keys(sent[0])) {
        assert.equal(/mode|interaction/i.test(key), false, "no unsupported mode fields: " + key);
      }
      await waitState((s) => s.inputValue === "" && /我在听|我能听见/.test(assistantText(s)), "normal reply after legacy attempt", 8000);
      return {
        variant, draft, draftInfo, attempts, sent: sent.map((x) => ({ text: x.text, keys: Object.keys(x).sort() })),
        status: (await pageState()).modeStatusText, note: (await pageState()).modeNoteText,
        errors: (await observerState()).errors,
      };
    }
    if (run === 2) {
      variant = "connection offline while shortcuts supported";
      assert.equal((await pageState()).modeButtons.every((b) => b.disabled === false), true);
      const draftInfo = await setDraftSelection(draft, 1, 5);
      await evaluate("window.__b028.blockSockets = true; window.__b028.killLatestSocket();");
      await waitOffline();
      await expectUnavailable("offline mode controls disabled");
      const attempt = await evaluate(`(() => {
        const btn = document.querySelector('#mode-bar [data-mode="listen"]');
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
        btn.dispatchEvent(ev);
        return { disabled: btn.disabled, ariaDisabled: btn.getAttribute('aria-disabled') };
      })()`);
      await sleep(120);
      const offlineState = await pageState();
      assert.equal(offlineState.modePopoverVisible, false);
      assert.equal(offlineState.inputValue, draftInfo.value, "offline draft preserved");
      assert.equal(offlineState.inputSelectionStart, draftInfo.selectionStart);
      assert.equal(inputTexts(await observerState()).length, 0);
      await waitFor(() => evaluate("(window.__b028.blockedSockets || []).length >= 1"), "blocked reconnect attempt", 6000);
      const released = await evaluate("window.__b028.releaseBlockedSockets()");
      assert.ok(released >= 1, "blocked reconnect attempt released");
      await waitOnline(2, 12000);
      await waitFor(async () => {
        const s = await pageState();
        return s.modeButtons.every((b) => b.disabled === false) ? s : null;
      }, "mode controls re-enabled after reconnect", 6000);
      const restored = await pageState();
      assert.equal(restored.inputValue, draftInfo.value, "draft survives reconnect");
      await pressEnter();
      const obs = await waitSentCount(1);
      const sent = inputTexts(obs);
      assert.equal(sent[0].text, draft, "draft sent once after reconnect");
      for (const key of Object.keys(sent[0])) {
        assert.equal(/mode|interaction/i.test(key), false, "offline recovery sends no mode fields");
      }
      await waitState((s) => s.inputValue === "" && /我在听|我能听见/.test(assistantText(s)), "normal reply after offline attempt", 8000);
      return {
        variant, draft, draftInfo, attempt, offlineNote: offlineState.modeNoteText,
        sent: sent.map((x) => ({ text: x.text, keys: Object.keys(x).sort() })),
        restoreStatus: restored.modeStatusText, errors: (await observerState()).errors,
      };
    }
    variant = "capability revoked after session start";
    assert.equal((await pageState()).modeButtons.every((b) => b.disabled === false), true);
    await server.set({ mode: "old_modes" });
    await fillInput("先热个身。");
    await pressEnter();
    await waitSentCount(1);
    await waitFor(async () => {
      const s = await pageState();
      return /我在听|我能听见/.test(assistantText(s)) && s.modeButtons.every((b) => b.disabled === true) ? s : null;
    }, "capability refreshed without modes", 8000);
    await expectUnavailable("revoked mode controls disabled");
    const draftInfo = await setDraftSelection(draft, 3, 7);
    attempt = await evaluate(`(() => {
      const btn = document.querySelector('#mode-bar [data-mode="organize"]');
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return { disabled: btn.disabled };
    })()`);
    await sleep(100);
    const afterAttempt = await pageState();
    assert.equal(afterAttempt.modePopoverVisible, false);
    assert.equal(afterAttempt.inputValue, draftInfo.value, "draft survives revoked capability");
    assert.equal(afterAttempt.inputSelectionStart, draftInfo.selectionStart);
    assert.equal(inputTexts(await observerState()).length, 1, "revoked shortcut sent nothing");
    await pressEnter();
    const obs = await waitSentCount(2);
    const sent = inputTexts(obs);
    assert.equal(sent[1].text, draft);
    for (const key of Object.keys(sent[1])) {
      assert.equal(/mode|interaction/i.test(key), false, "revoked capability sends no mode fields");
    }
    await waitState((s) => s.inputValue === "" && s.modeButtons.every((b) => b.disabled === true), "normal input works after revocation", 8000);
    return {
      variant, draft, draftInfo, attempt, note: (await pageState()).modeNoteText,
      sent: sent.map((x) => ({ text: x.text, keys: Object.keys(x).sort() })),
      status: (await pageState()).modeStatusText, errors: (await observerState()).errors,
    };
  } finally { await server.stop(); }
}

const RUNNERS = { U015: caseU015, U017: caseU017, U018: caseU018, U019: caseU019, U021: caseU021, U022: caseU022 };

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
          debug = { state: await pageState(), observer: await observerState(), sr: await evaluate("(window.__b028Sr || []).slice()") };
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
