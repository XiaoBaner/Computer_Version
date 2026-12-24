// B029 real-browser acceptance: production v4 page in headless Chrome via CDP.
// Real Flask app, WebSocket transport, live-session, connection.mjs, devices.mjs
// and v4 UI are used. Only the dialogue/TTS/ASR backends are deterministic fixtures;
// role/voice validation is the real server transport code.
// Covers U023 (3), U024 (3), U026 (5), U027 (5), U029 (3), U030 (3) = 22 runs.
//
// Usage: node tests/browser/b029_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U023] [--chrome=<path>] [--runtime=<dir>]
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
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B029_RUNTIME || join(tmpdir(), "psyche-b029-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { U023: 3, U024: 3, U026: 5, U027: 5, U029: 3, U030: 3 };
const cases = args.case ? [args.case] : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);
const MODE_INSTRUCTIONS = {
  listen: "这次聊天，先听我说，别主动提问或给建议。",
  organize: "这次聊天，帮我梳理思路。",
  rehearse: "这次聊天，陪我练习表达。",
};
const THREE_AUDIO = ["第一句语音会转成文字。", "第二句语音也会保留文字。", "第三句同样完整可读。"];
const VOICE_NAMES = { B: "小红", "01": "小卡", "13": "小优", ao: "小奥", lin: "小林" };

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b029_server.py")), "缺少 b029_server.py");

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
  const R = window.__b029 = {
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
  function B029WebSocket(...wsArgs) {
    if (R.blockSockets) {
      const fake = blockedSocket();
      R.blockedSockets.push(fake);
      return fake;
    }
    const sock = new OrigWS(...wsArgs);
    const rec = { id: R.sockets.length, url: String(wsArgs[0]), at: performance.now(), openAt: null, closeAt: null };
    R.sockets.push(rec);
    R.socketHandles.push({ sock, rec });
    sock.__b029Rec = rec;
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
  B029WebSocket.CONNECTING = OrigWS.CONNECTING;
  B029WebSocket.OPEN = OrigWS.OPEN;
  B029WebSocket.CLOSING = OrigWS.CLOSING;
  B029WebSocket.CLOSED = OrigWS.CLOSED;
  window.WebSocket = B029WebSocket;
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
  R.storageWrites = [];
  if (window.Storage && Storage.prototype.setItem) {
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      try { R.storageWrites.push({ key: String(key), at: performance.now(), value: String(value).slice(0, 240) }); } catch (error) { /* ignore */ }
      return origSetItem.apply(this, arguments);
    };
  }
  R.flowMetaLog = [];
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
    for (const track of (window.__b029?.tracks || [])) {
      if (track.readyState === 'live') activeTracks.push({ kind: track.kind, readyState: track.readyState });
    }
    const conv = typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [];
    const modes = typeof window.__psycheModes === 'function' ? window.__psycheModes() : null;
    const endedSessions = typeof window.__psycheEndedSessions === 'function' ? window.__psycheEndedSessions() : null;
    const sr = $id('sr-status');
    const voicePop = $id('voice-popover');
    const historyPop = $id('history-popover');
    const rolePop = $id('role-popover');
    const toastEl = $id('toast');
    const settings = typeof window.__psycheGetSettings === 'function' ? window.__psycheGetSettings() : null;
    const voiceNote = voicePop ? voicePop.querySelector('[data-voice-note]') : null;
    const historyItems = historyPop ? Array.from(historyPop.querySelectorAll('.history-item')).map((el) => ({
      role: el.classList.contains('user') ? 'user' : 'assistant',
      speaker: (el.querySelector('b') ? el.querySelector('b').textContent : '').trim(),
      text: (el.querySelector('p') ? el.querySelector('p').textContent : '').trim(),
      roleId: el.dataset.roleId || '',
    })) : [];
    const voiceButtons = voicePop ? Array.from(voicePop.querySelectorAll('[data-voice]')).map((el) => ({
      id: el.dataset.voice, pressed: el.getAttribute('aria-pressed') === 'true', text: (el.textContent || '').trim(),
    })) : [];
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
      settings,
      scene: window.__psyche && typeof window.__psyche.scene === 'function' ? window.__psyche.scene() : null,
      sceneName: window.__psyche && typeof window.__psyche.sceneName === 'function' ? window.__psyche.sceneName() : null,
      inputAriaLabel: input ? input.getAttribute('aria-label') : null,
      inputPlaceholder: input ? input.placeholder : null,
      interruptDisabled: $id('v4-interrupt') ? $id('v4-interrupt').disabled : null,
      toastTitleText: text('toast-title'),
      toastBodyText: text('toast-text'),
      toastVisible: visible(toastEl),
      toastClass: toastEl ? toastEl.className : null,
      voicePopoverVisible: visible(voicePop),
      voiceNoteText: voiceNote ? (voiceNote.textContent || '').trim() : null,
      voiceNoteState: voiceNote ? (voiceNote.dataset.voiceState || '') : null,
      voiceButtons,
      voiceRejectText: voicePop && voicePop.querySelector('[data-voice-state="rejected"]')
        ? (voicePop.querySelector('[data-voice-state="rejected"]').textContent || '').trim() : null,
      historyPopoverVisible: visible(historyPop),
      historyItems,
      rolePopoverVisible: visible(rolePop),
      letterAriaLabel: letter ? letter.getAttribute('aria-label') : null,
      letterSourceRole: letter ? (letter.dataset.sourceRole || '') : null,
      letterSourceName: letter ? (letter.dataset.sourceName || '') : null,
      letterText: letter ? (letter.innerText || letter.textContent || '').trim() : null,
      micChecked: $id('microphone') ? $id('microphone').checked : null,
      micLabel: text('v4-mic-label'),
      speakPressed: $id('v4-speak') ? $id('v4-speak').getAttribute('aria-pressed') : null,
      speakLabel: text('v4-speak-label'),
      previewStatusText: (() => {
        const el = document.querySelector('#voice-popover [data-preview-status]');
        return el ? (el.innerText || el.textContent || '').trim() : null;
      })(),
      activeTracks,
      bodyTextHasTrue: /(^|\\s)true(\\s|$)/.test((document.body.innerText || '')),
      bodyText: (document.body.innerText || '').slice(0, 4000),
      errors: (window.__b029?.errors || []).slice(),
    };
  })()`);
}

async function observerState() {
  return evaluate(`(() => {
    const R = window.__b029 || {};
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
      storageWrites: (R.storageWrites || []).slice(),
      flowMetaLog: (R.flowMetaLog || []).slice(),
      blocked: (R.blockedSockets || []).length,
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
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b029_server.py"), mode], {
    cwd: root, env: { ...process.env, PSYCHE_B029_TMP: runtimeRoot },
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
  await waitFor(() => evaluate("!!(document.getElementById('v4-input') && window.__b029)"), "page shell", 12000);
}

async function waitModule() {
  await waitShell();
  await waitFor(() => evaluate("!!(window.__psycheClockWeather && document.getElementById('scenery-choice'))"), "module initialized", 12000);
}

async function waitOnline(minSockets = 1, timeout = 12000) {
  return waitFor(async () => {
    const state = await evaluate(`(() => {
      const R = window.__b029 || {};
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

async function navigateUser(server) {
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

async function startPage(server, { clean = true } = {}) {
  if (clean) {
    await cdp.call("Page.navigate", { url: server.origin + "/health" });
    await sleep(120);
    try {
      await evaluate("(() => { try { localStorage.clear(); sessionStorage.clear(); return true; } catch (e) { return false; } })()");
    } catch (error) { /* ignore */ }
  }
  await navigateUser(server);
}

async function waitIdle(timeout = 10000) {
  return waitState((s) => s.interruptDisabled === true && s.inputDisabled === false && s.sendDisabled === false,
    "session idle", timeout);
}

async function openRolePopover() {
  const visible = await evaluate("(() => { const el = document.getElementById('role-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-role");
  await waitFor(async () => {
    const open = await evaluate("(() => { const el = document.getElementById('role-popover'); return !!(el && !el.hidden && el.querySelector('[data-role]')); })()");
    return open ? true : null;
  }, "role popover visible", 5000);
}

async function switchRole(id) {
  await openRolePopover();
  await clickSelector(`#role-popover [data-role="${id}"]`);
  await waitFor(async () => {
    const state = await pageState();
    const stageRole = await evaluate("document.getElementById('stage')?.dataset.role || ''");
    return stageRole === id ? { state, stageRole } : null;
  }, "role switched to " + id, 5000);
  await sleep(220);
}

async function openVoicePopover() {
  const visible = await evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-voice");
  await waitFor(async () => {
    const open = await evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden && el.innerHTML.trim()); })()");
    return open ? true : null;
  }, "voice popover visible", 5000);
}

async function selectVoice(id) {
  await openVoicePopover();
  await clickSelector(`#voice-popover [data-voice="${id}"]`);
  await sleep(180);
}

async function openHistory() {
  const visible = await evaluate("(() => { const el = document.getElementById('history-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#v4-history");
  await waitFor(async () => {
    const open = await evaluate("(() => { const el = document.getElementById('history-popover'); return !!(el && !el.hidden); })()");
    return open ? true : null;
  }, "history popover visible", 5000);
}

async function clickSendButton() {
  await clickSelector("#v4-send");
}

async function accessibilityTree() {
  try { await cdp.call("Accessibility.enable"); } catch (error) { /* already enabled */ }
  const tree = await cdp.call("Accessibility.getFullAXTree");
  return (tree.nodes || []).map((node) => ({
    role: node.role ? node.role.value : "",
    name: node.name ? node.name.value : "",
    ignored: !!node.ignored,
  }));
}

async function installFlowMetaObserver() {
  return evaluate(`(() => {
    window.__b029FlowMetaLog = [];
    const meta = document.getElementById('flow-meta');
    const cur = document.getElementById('flow-current');
    if (!meta) return false;
    const push = (kind, el) => window.__b029FlowMetaLog.push({ kind, at: performance.now(), text: el.textContent || '' });
    const mo = new MutationObserver(() => { push('meta', meta); });
    mo.observe(meta, { childList: true, subtree: true, characterData: true });
    const mo2 = new MutationObserver(() => { push('current', cur); });
    mo2.observe(cur, { childList: true, subtree: true, characterData: true });
    push('meta', meta); push('current', cur);
    window.__b029FlowMetaMo = mo; window.__b029FlowMetaMo2 = mo2;
    return true;
  })()`);
}

async function flowMetaLog() { return evaluate("(window.__b029FlowMetaLog || []).slice()"); }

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
    window.__b029FlowLog = [];
    const el = document.getElementById('flow-current');
    if (!el) return false;
    const mo = new MutationObserver(() => {
      window.__b029FlowLog.push({ at: performance.now(), text: el.textContent || '' });
    });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    window.__b029FlowMo = mo;
    window.__b029FlowReset = () => { window.__b029FlowLog.length = 0; };
    return true;
  })()`);
}
async function flowLog() { return evaluate("(window.__b029FlowLog || []).slice()"); }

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

// ------------------------------------------------------------------ shared helpers
function readyFrames(obs) {
  return obs.wsSent.filter((x) => x.m && x.m.type === "session.ready").map((x) => ({ at: x.at, socket: x.socket, ...x.m }));
}
function wsMessages(obs, type) {
  return obs.wsMessages.filter((x) => x.m && x.m.type === type).map((x) => ({ at: x.at, ...x.m }));
}
function wsSentOf(obs, type) {
  return obs.wsSent.filter((x) => x.m && x.m.type === type).map((x) => ({ at: x.at, ...x.m }));
}
async function waitReadyCount(count, timeout = 6000) {
  return waitFor(async () => {
    const obs = await observerState();
    const frames = readyFrames(obs);
    return frames.length === count ? frames : null;
  }, "session.ready count " + count, timeout, 30);
}
async function waitReadyAtLeast(count, timeout = 6000) {
  return waitFor(async () => {
    const obs = await observerState();
    const frames = readyFrames(obs);
    return frames.length >= count ? frames : null;
  }, "session.ready at least " + count, timeout, 30);
}
async function waitProviderText(server, text, timeout = 8000) {
  return waitFor(async () => {
    const s = await server.stats();
    const hit = s.provider.filter((p) => p.text === text);
    return hit.length ? { stats: s, entry: hit[hit.length - 1] } : null;
  }, "provider accepted " + text, timeout, 40);
}
async function waitAssistantCount(count, timeout = 10000) {
  return waitState((s) => (s.conversation || []).filter((m) => m.role === "assistant").length >= count
    && s.interruptDisabled === true, "assistant reply #" + count, timeout, 35);
}
async function openHistoryPopover() { await openHistory(); }
async function setBackground(key) {
  await clickSelector("#bg-switch");
  await waitFor(async () => {
    const count = await evaluate("document.querySelectorAll('#bg-popover [data-bg]').length");
    return count > 0 ? true : null;
  }, "background popover", 5000);
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  await waitFor(async () => {
    const scene = await evaluate("window.__psyche && window.__psyche.scene ? window.__psyche.scene() : null");
    return scene === key ? scene : null;
  }, "background switched to " + key, 5000);
  await sleep(120);
}
async function memoriesCount() {
  return evaluate(`(async () => {
    try {
      const res = await fetch('/api/memories', { cache: 'no-store' });
      const data = await res.json();
      return Array.isArray(data.items) ? data.items.length : -1;
    } catch (e) { return -2; }
  })()`);
}
async function liveInfo() {
  return evaluate(`(() => {
    const live = window.__psycheLiveVoices || null;
    const role = window.__psycheRole ? window.__psycheRole() : null;
    const group = role && window.__psycheRoleGroup ? window.__psycheRoleGroup(role) : null;
    return {
      role,
      current: live && live.current ? live.current() : null,
      list: live && live.list ? live.list(role, group).map((x) => x[0]) : [],
      preference: live && live.preference ? live.preference() : null,
      rejection: live && live.rejection ? live.rejection() : null,
    };
  })()`);
}
async function sendMessage(server, text, index, { click = false } = {}) {
  await fillInput(text);
  if (index === 1) await fillInput(text);
  if (click) {
    await clickSelector("#v4-send");
  } else {
    await pressEnter();
  }
  await waitSentCount(index);
  return waitProviderText(server, text);
}

// ------------------------------------------------------------------ U023
async function caseU023(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ reply_script: "mode_confirm", reply_gap_ms: "0", synth_seconds: "0.1" });
    await startPage(server);
    await waitIdle();
    await setBackground("dian");
    const exitText = run === 2 ? "先不练了，聊周末" : "不练了，聊周末吧";
    const followUp = run === 1 ? "周末去滇池边走了走。" : (run === 2 ? "周六和朋友去爬山了。" : "周末想在家补觉。");
    const viaUi = run !== 2;
    if (viaUi) {
      await clickSelector('#mode-bar [data-mode="rehearse"]');
      await waitFor(async () => (await pageState()).modePopoverVisible ? true : null, "mode popover", 5000);
      await clickSelector("#mode-popover [data-mode-confirm]");
    } else {
      await fillInput(MODE_INSTRUCTIONS.rehearse);
      await pressEnter();
    }
    await waitSentCount(1);
    const practiceAccepted = await waitProviderText(server, MODE_INSTRUCTIONS.rehearse);
    const practiceState = await waitState((s) => {
      const m = s.modesState || {};
      const assistants = (s.conversation || []).filter((x) => x.role === "assistant").length;
      return m.active === "rehearse" && m.pending == null && assistants >= 1 && s.interruptDisabled === true
        && /练习表达/.test(s.modeStatusText || "")
        ? s : null;
    }, "practice mode active after accepted instruction", 10000, 35);
    assert.equal(practiceAccepted.entry.route, "practice", "server routed entry to practice");
    const obsAfterEnter = await observerState();
    const practiceSceneEvents = wsMessages(obsAfterEnter, "scene.set").filter((e) => e.scene_id === "practice");
    assert.equal(practiceSceneEvents.length, 1, "practice scene.set emitted once on consent");
    const before = await pageState();
    const beforeMemories = await memoriesCount();
    const beforeObs = await observerState();
    const beforeStorageWrites = beforeObs.storageWrites.length;
    const beforeSettings = JSON.stringify(before.settings || {});
    const beforeConversation = JSON.stringify(before.conversation || []);
    await installFlowMetaObserver();
    const beforeShot = await screenshot(`U023-run${run}-practice`);

    await fillInput(exitText);
    await pressEnter();
    await waitSentCount(2);
    const exitAccepted = await waitProviderText(server, exitText);
    const afterExit = await waitState((s) => {
      const m = s.modesState || {};
      const assistants = (s.conversation || []).filter((x) => x.role === "assistant").length;
      return m.active == null && m.pending == null && /^普通聊天$/.test(s.modeStatusText || "")
        && assistants >= 2 && s.interruptDisabled === true ? s : null;
    }, "practice exited to ordinary chat", 10000, 35);
    assert.equal(exitAccepted.entry.route, "listen", "server routed exit to listen");
    assert.equal(afterExit.scene, "dian", "background stays Dianchi/Xishan (dian)");
    assert.equal(afterExit.sceneName, before.sceneName, "background label unchanged");
    assert.equal(afterExit.inputDisabled, false, "input usable after exit");
    assert.equal(afterExit.sendDisabled, false, "send usable after exit");
    const afterExitObs = await observerState();
    const exitWrites = afterExitObs.storageWrites.slice(beforeStorageWrites)
      .filter((w) => w.key !== "psyche-display-zone");
    assert.equal(exitWrites.length, 0,
      "leaving practice writes no settings/preference storage: " + JSON.stringify(exitWrites));
    assert.equal(JSON.stringify(afterExit.settings || {}), beforeSettings, "settings unchanged when leaving practice");
    // History keeps every previous message, plus the exit pair.
    const beforeConv = JSON.parse(beforeConversation);
    const afterConv = afterExit.conversation || [];
    assert.equal(afterConv.length, beforeConv.length + 2, "exit round appended user+assistant only");
    assert.deepEqual(afterConv.slice(0, beforeConv.length), beforeConv, "earlier history untouched");
    const sceneAfterExit = wsMessages(afterExitObs, "scene.set").filter((e) => e.scene_id === "practice");
    assert.equal(sceneAfterExit.length, 1, "exiting practice emits no further practice scene.set");

    // Next round must be ordinary listen with the same background and no writes.
    const sentBeforeFollow = inputTexts(afterExitObs).length;
    await fillInput(followUp);
    await pressEnter();
    await waitSentCount(sentBeforeFollow + 1);
    const followAccepted = await waitProviderText(server, followUp);
    const afterFollow = await waitState((s) => {
      const assistants = (s.conversation || []).filter((x) => x.role === "assistant").length;
      return assistants >= 3 && s.interruptDisabled === true ? s : null;
    }, "ordinary reply after exit", 10000, 35);
    assert.equal(followAccepted.entry.route, "listen", "next round uses ordinary listen route");
    assert.equal(followAccepted.entry.scene_id, "dian", "next round keeps the user's background");
    assert.equal((afterFollow.modesState || {}).active, null, "no automatic re-entry into practice");
    assert.equal(afterFollow.scene, "dian", "background still dian after next round");
    const afterFollowObs = await observerState();
    assert.equal(wsMessages(afterFollowObs, "scene.set").filter((e) => e.scene_id === "practice").length, 1,
      "no practice scene.set after exit");
    const followWrites = afterFollowObs.storageWrites.slice(beforeStorageWrites).filter((w) => w.key !== "psyche-display-zone");
    assert.equal(followWrites.length, 0,
      "ordinary chat does not save a long-term preference: " + JSON.stringify(followWrites));
    const afterMemories = await memoriesCount();
    assert.equal(afterMemories, beforeMemories, "no long-term memory saved by mode exit");
    assert.ok(wsSentOf(afterFollowObs, "input.text").every((m) => !("mode" in m) && !("pref" in m)),
      "v1 input.text carries no hidden mode/preference fields");
    const afterShot = await screenshot(`U023-run${run}-after`);
    return {
      variant: `${viaUi ? "ui" : "typed"} entry, exit="${exitText}"`,
      background: { before: before.scene, afterExit: afterExit.scene, afterFollow: afterFollow.scene },
      modes: { before: before.modesState, afterExit: afterExit.modesState, afterFollow: afterFollow.modesState },
      modeStatus: { before: before.modeStatusText, afterExit: afterExit.modeStatusText },
      history: { before: beforeConv.length, afterExit: afterConv.length, afterFollow: (afterFollow.conversation || []).length },
      storageWrites: { before: beforeStorageWrites, afterExit: afterExitObs.storageWrites.length, afterFollow: afterFollowObs.storageWrites.length },
      memories: { before: beforeMemories, after: afterMemories },
      scenes: { practiceSceneSet: 1, practiceSceneSetAfter: wsMessages(afterFollowObs, "scene.set").filter((e) => e.scene_id === "practice").length },
      routes: { enter: practiceAccepted.entry.route, exit: exitAccepted.entry.route, follow: followAccepted.entry.route },
      screenshots: { before: beforeShot, after: afterShot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U024
async function caseU024(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ voices: "B,13,01,ao,lin", reply_script: "single", reply_gap_ms: "0", synth_seconds: "0.1" });
    await startPage(server);
    await waitIdle();
    const userTexts = run === 1
      ? ["今天路过湖边。", "风有点凉。", "想问林一件事。"]
      : (run === 2 ? ["我上午整理了书桌。", "下午想出去走走。", "林，你觉得呢？"] : ["第一句话。", "第二句话。", "第三句话给林。"] );
    for (let i = 0; i < 2; i += 1) {
      await fillInput(userTexts[i]);
      if (i === 1 && run === 3) await clickSelector("#v4-send"); else await pressEnter();
      await waitSentCount(i + 1);
      await waitProviderText(server, userTexts[i]);
      await waitAssistantCount(i + 1);
    }
    const beforeSwitch = await pageState();
    assert.equal(beforeSwitch.inputAriaLabel, "给普绪喀发消息", "initial input label addresses Psyche");
    const beforeAssistant = beforeSwitch.conversation.filter((m) => m.role === "assistant");
    assert.equal(beforeAssistant.length, 2, "two Psyche replies exist");
    assert.ok(beforeAssistant.every((m) => m.roleName === "普绪喀"), "two old replies attributed to Psyche at reply time");

    await switchRole("lin");
    const afterRole = await waitState((s) => s.inputAriaLabel === "给林发消息" ? s : null,
      "input accessible label updated to Lin", 4000, 30);
    const ax = await accessibilityTree();
    const textboxNames = ax.filter((n) => n.role === "textbox" && !n.ignored).map((n) => n.name);
    assert.ok(textboxNames.includes("给林发消息"), "accessibility tree exposes 给林发消息: " + JSON.stringify(textboxNames));
    assert.equal(textboxNames.includes("给普绪喀发消息"), false, "old Psyche label is gone from the input");

    const obsBeforeSend = await observerState();
    const sentBefore = inputTexts(obsBeforeSend).length;
    await fillInput(userTexts[2]);
    await pressEnter();
    await waitSentCount(sentBefore + 1);
    await waitProviderText(server, userTexts[2]);
    const afterReply = await waitAssistantCount(3);
    const assistant = afterReply.conversation.filter((m) => m.role === "assistant");
    assert.equal(assistant.length, 3, "three assistant replies stored");
    assert.deepEqual(assistant.map((m) => m.roleName), ["普绪喀", "普绪喀", "林"],
      "per-turn attribution snapshot: old two stay Psyche, new one is Lin");
    assert.ok((assistant[2].text || "").length > 0, "Lin reply carries text");
    const afterShot = await screenshot(`U024-run${run}-reply`);

    await openHistory();
    const hist = await waitState((s) => s.historyPopoverVisible && s.historyItems.length >= 6 ? s : null,
      "history popover open with 6 entries", 5000, 30);
    const speakers = hist.historyItems.filter((x) => x.role === "assistant").map((x) => x.speaker);
    assert.deepEqual(speakers, ["普绪喀", "普绪喀", "林"], "history popover signs each assistant reply with its own snapshot");
    assert.deepEqual(hist.historyItems.filter((x) => x.role === "user").map((x) => x.text),
      userTexts, "history keeps user messages in order");
    const historyShot = await screenshot(`U024-run${run}-history`);
    // Close history before ending.
    await clickSelector("#v4-history");
    await waitFor(async () => {
      const open = await evaluate("(() => { const el = document.getElementById('history-popover'); return !!(el && !el.hidden); })()");
      return open ? null : true;
    }, "history closed", 4000);

    await clickSelector("#menu-end");
    await waitFor(async () => (await pageState()).endPopoverVisible ? true : null, "end popover", 5000);
    await confirmEndAndGetTiming();
    const letterState = await waitState((s) => s.letterOpen && s.letterCount <= 1 ? s : null, "reply letter open", 6000, 40);
    assert.equal(letterState.letterAriaLabel, "林的回信", "letter accessibility name names Lin");
    assert.equal(letterState.letterSourceRole, "lin", "letter source role frozen as lin");
    assert.equal(letterState.letterSourceName, "林", "letter source name frozen as 林");
    assert.ok((letterState.letterText || "").includes("来源：林"), "letter marks its source: " + letterState.letterText);
    assert.ok((letterState.letterText || "").includes("林的回信"), "letter title uses Lin");
    assert.equal((letterState.letterText || "").includes("普绪喀"), false, "Lin letter must not sign as Psyche");
    assert.equal((letterState.letterText || "").includes("Psyche"), false, "Lin letter must not use Psyche brand");
    const letterShot = await screenshot(`U024-run${run}-letter`);
    const obsEnd = await observerState();
    assert.equal(obsEnd.errors.length, 0, "no page errors: " + JSON.stringify(obsEnd.errors));
    return {
      variant: run === 1 ? "enter send" : (run === 2 ? "enter send, second variant" : "second round via send button"),
      userTexts,
      attribution: assistant.map((m) => ({ roleId: m.roleId, roleName: m.roleName, text: m.text })),
      history: hist.historyItems.map((x) => ({ role: x.role, speaker: x.speaker, roleId: x.roleId, text: x.text })),
      inputLabel: { before: beforeSwitch.inputAriaLabel, after: afterRole.inputAriaLabel },
      accessibility: { textboxNames, hasLin: textboxNames.includes("给林发消息"), hasPsyche: textboxNames.includes("给普绪喀发消息") },
      letter: {
        ariaLabel: letterState.letterAriaLabel, sourceRole: letterState.letterSourceRole,
        sourceName: letterState.letterSourceName, text: (letterState.letterText || "").slice(0, 600),
      },
      screenshots: { afterReply: afterShot, history: historyShot, letter: letterShot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U026
async function caseU026(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ reply_script: "single", reply_gap_ms: "0", synth_seconds: "0.1" });
    await startPage(server);
    await waitIdle();
    const speechOn = run === 2 || run === 4;
    if (speechOn) await enableSpeak();
    const pre = await liveInfo();
    const preState = await pageState();
    assert.equal(pre.role, "psyche");
    assert.equal(pre.current, "B", "Psyche starts on the only deployed voice B");
    assert.deepEqual(pre.list, ["B"]);
    if (run === 3) await openVoicePopover();
    const obsBefore = await observerState();
    const readyBefore = readyFrames(obsBefore).length;
    const sentBefore = inputTexts(obsBefore).length;

    await switchRole("lin");
    const framesAfter = await waitReadyCount(readyBefore + 1, 5000);
    await sleep(260);
    const obsAfterSwitch = await observerState();
    const readyAfterSwitch = readyFrames(obsAfterSwitch);
    assert.equal(readyAfterSwitch.length, readyBefore + 1, "role switch emits exactly one session.ready");
    const frame = readyAfterSwitch[readyAfterSwitch.length - 1];
    assert.equal(frame.role, "lin", "ready announces role=lin");
    assert.equal(frame.audio_output, false, "ready turns audio_output off");
    assert.equal("voice" in frame, false, "ready omits voice entirely (no borrowed B)");
    assert.equal(frame.streaming, true, "streaming flag stays set");
    assert.equal(frame.scene_id, preState.scene, "current legal scene carried without changing background");
    const linInfo = await liveInfo();
    assert.equal(linInfo.role, "lin");
    assert.equal(linInfo.current, null, "client voiceId cleared for Lin");
    assert.deepEqual(linInfo.list, [], "Lin has no allowed voice with only B deployed");
    const afterSwitchState = await pageState();
    const phrase = "林暂时只能用文字回复";
    assert.ok((afterSwitchState.speakLabel || "").includes(phrase) || (afterSwitchState.toastBodyText || "").includes(phrase)
      || (afterSwitchState.toastTitleText || "").includes(phrase),
      "visible role status says 林暂时只能用文字回复: " + JSON.stringify({
        speak: afterSwitchState.speakLabel, toastTitle: afterSwitchState.toastTitleText,
        toastBody: afterSwitchState.toastBodyText,
      }));
    assert.equal(afterSwitchState.speakPressed, "false", "speech output is off for Lin");
    if (speechOn) assert.notEqual(afterSwitchState.speakPressed, "true", "speech cannot stay on without a voice");

    // Text chat still works for Lin.
    const msg1 = run === 2 ? "林，你好。" : (run === 3 ? "林，在吗？" : "你好，林。");
    await fillInput(msg1);
    if (run === 5) await clickSelector("#v4-send"); else await pressEnter();
    await waitSentCount(sentBefore + 1);
    const accepted1 = await waitProviderText(server, msg1);
    assert.equal(accepted1.entry.role_id, "lin", "server accepted role=lin for the text turn");
    assert.equal(accepted1.entry.voice_output, false, "server sees audio output disabled");
    const replyState1 = await waitAssistantCount(1);
    assert.equal(replyState1.conversation.filter((m) => m.role === "assistant")[0].roleName, "林",
      "Lin text reply attributed to 林");
    let obsAfterText = await observerState();
    assert.equal(readyFrames(obsAfterText).length, readyBefore + 1, "sending text does not emit another ready");
    assert.equal(wsMessages(obsAfterText, "reply.audio").length, 0, "no audio frames for Lin text-only reply");
    assert.equal(wsMessages(obsAfterText, "session.error").filter((e) => /VOICE_|INVALID_ROLE/.test(e.code || "")).length, 0,
      "server never rejects the single ready");
    if (run === 4) {
      const msg2 = "再说一句也行。";
      await fillInput(msg2);
      await pressEnter();
      await waitSentCount(sentBefore + 2);
      const accepted2 = await waitProviderText(server, msg2);
      assert.equal(accepted2.entry.role_id, "lin");
      await waitAssistantCount(2);
      obsAfterText = await observerState();
      assert.equal(readyFrames(obsAfterText).length, readyBefore + 1, "chatting further keeps one configuration frame");
      assert.equal(wsMessages(obsAfterText, "reply.audio").length, 0, "still no audio frames");
    }
    await sleep(120);
    await openVoicePopover();
    const withVoice = await waitState((s) => s.voicePopoverVisible ? s : null, "voice popover", 4000);
    assert.ok((withVoice.voiceNoteText || "").includes(phrase), "voice popover explains " + phrase + ": " + withVoice.voiceNoteText);
    assert.equal(withVoice.voiceButtons.length, 0, "no selectable voice is borrowed for Lin");
    assert.equal(withVoice.voiceNoteState, "empty");
    const shot = await screenshot(`U026-run${run}-lin-text`);
    const finalState = await pageState();
    assert.equal(finalState.inputDisabled, false);
    assert.equal(finalState.sendDisabled, false);
    assert.ok((finalState.conversation || []).filter((m) => m.role === "assistant").length >= (run === 4 ? 2 : 1));
    return {
      variant: `speechOn=${speechOn}${run === 3 ? ", voice popover open before switch" : ""}${run === 5 ? ", send via button" : ""}`,
      readyDelta: readyAfterSwitch.slice(readyBefore).map((f) => ({
        role: f.role, audio_output: f.audio_output, voice: f.voice ?? null, hasVoice: "voice" in f,
        streaming: f.streaming, scene_id: f.scene_id,
      })),
      live: { before: pre, after: linInfo },
      phrase, speakLabel: finalState.speakLabel, toast: { title: finalState.toastTitleText, body: finalState.toastBodyText },
      voiceNote: withVoice.voiceNoteText, voiceButtons: withVoice.voiceButtons,
      provider: { first: accepted1.entry, second: null },
      audioFrames: wsMessages(obsAfterText, "reply.audio").length,
      readyTotalAfter: readyFrames(obsAfterText).length,
      replyTexts: (finalState.conversation || []).filter((m) => m.role === "assistant").map((m) => ({ text: m.text, roleName: m.roleName })),
      screenshots: { state: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U027
async function caseU027(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ voices: "B,13,01,ao,lin", reply_script: "three_audio", reply_gap_ms: "120", synth_seconds: "1.2" });
    await startPage(server);
    await waitIdle();
    const plan = {
      1: { initialVoice: "B", switches: [["role", "lin"], ["voice", "lin"]], finalRole: "lin", finalName: "林", finalVoice: "lin" },
      2: { initialVoice: "13", switches: [["role", "lin"], ["voice", "ao"]], finalRole: "lin", finalName: "林", finalVoice: "ao" },
      3: { initialVoice: "B", switches: [["role", "tang"], ["voice", "13"]], finalRole: "tang", finalName: "小棠", finalVoice: "13" },
      4: { initialVoice: "B", switches: [["voice", "13"], ["role", "lin"]], finalRole: "lin", finalName: "林", finalVoice: "ao" },
      5: { initialVoice: "B", switches: [["role", "he"], ["voice", "lin"]], finalRole: "he", finalName: "小禾", finalVoice: "lin" },
    }[run];
    if (plan.initialVoice !== "B") await selectVoice(plan.initialVoice);
    const initialReady = await observerState();
    assert.ok(readyFrames(initialReady).some((f) => f.voice === plan.initialVoice), "initial voice applied: " + plan.initialVoice);
    await enableSpeak();
    await installFlowMetaObserver();
    const obsBeforeTurn = await observerState();
    const sentBefore = inputTexts(obsBeforeTurn).length;
    const oldReadyBefore = readyFrames(obsBeforeTurn).length;
    const oldInput = "请把审核后的三句念给我听。";
    await fillInput(oldInput);
    await pressEnter();
    await waitSentCount(sentBefore + 1);
    await waitProviderText(server, oldInput);
    await waitState((s) => /正在说/.test(s.flowMetaText || "") && /第 1 句|第\s*1\s*句/.test(s.flowMetaText || ""),
      "first sentence started playing", 10000, 20);
    const obsDuring = await observerState();
    const oldTurnTexts = wsMessages(obsDuring, "reply.text").filter((m) => THREE_AUDIO.includes(m.text));
    assert.ok(oldTurnTexts.length >= 1, "old turn sentence delivered");
    const oldTurnId = oldTurnTexts[0].turn_id;
    const metaBeforeSwitch = await pageState();
    const checksumBefore = oldTurnTexts.map((m) => m.text).join("|");
    assert.ok((metaBeforeSwitch.flowMetaText || "").includes("普绪喀") || run === 3, "old turn meta starts with old role");

    for (const [kind, value] of plan.switches) {
      if (kind === "role") await switchRole(value);
      else await selectVoice(value);
    }
    const obsAfterSwitch = await observerState();
    const switchFrames = readyFrames(obsAfterSwitch).slice(oldReadyBefore);
    assert.equal(switchFrames.length, 2, "role + voice switch emits one ready per explicit action: " + JSON.stringify(switchFrames));
    const lastReady = switchFrames[switchFrames.length - 1];
    assert.equal(lastReady.role, plan.finalRole, "final ready role is the final choice");
    assert.equal(lastReady.voice, plan.finalVoice, "final ready voice is the final choice");
    assert.equal(lastReady.audio_output, true, "speech stays enabled for the next turn");
    const midState = await waitState((s) => s.toastTitleText === "下一轮生效" || /下一轮生效/.test(s.toastBodyText || "")
      ? s : null, "下一轮生效 hint visible", 5000, 30);
    assert.match((midState.toastTitleText || "") + (midState.toastBodyText || ""), /下一轮生效/);
    assert.equal(midState.flowCurrentText, metaBeforeSwitch.flowCurrentText,
      "already shown caption text is not rewritten by the switch");
    assert.ok((midState.flowMetaText || "").includes(run === 3 ? "普绪喀" : "普绪喀") || (midState.flowMetaText || "").includes("普绪喀"),
      "old turn keeps its original attribution after switch: " + midState.flowMetaText);
    const oldRoleNames = { psy: "普绪喀" };
    // Wait for the old turn to finish all three sentences without new input.
    await waitState((s) => {
      const conv = s.conversation || [];
      const oldReply = conv.filter((m) => m.role === "assistant")[0];
      return oldReply && THREE_AUDIO.every((t) => (oldReply.text || "").includes(t)) && s.interruptDisabled === true;
    }, "old turn finished", 15000, 40);
    await sleep(200);
    const obsAfterOld = await observerState();
    const oldMessages = wsMessages(obsAfterOld, "reply.text").filter((m) => m.turn_id === oldTurnId);
    assert.deepEqual(oldMessages.map((m) => m.text), THREE_AUDIO, "old turn caption text order unchanged");
    assert.equal(oldMessages[0].text, oldTurnTexts[0].text, "first shown caption text is not rewritten");
    const oldAudio = wsMessages(obsAfterOld, "reply.audio").filter((m) => m.turn_id === oldTurnId);
    const oldAudioVoices = [...new Set(oldAudio.map((m) => m.voice_id))];
    assert.deepEqual(oldAudioVoices, [plan.initialVoice], "old turn keeps its frozen voice to the end: " + JSON.stringify(oldAudioVoices));
    assert.ok(oldAudio.length > 0, "old turn produced audio");
    const readyAfterOld = readyFrames(obsAfterOld).length;
    assert.equal(readyAfterOld, oldReadyBefore + 2, "no extra configuration frames after switch");
    const metaLogAfterOld = await flowMetaLog();
    const oldMetaValues = metaLogAfterOld.filter((e) => e.kind === "meta").map((e) => e.text);
    assert.ok(oldMetaValues.some((t) => t.includes("普绪喀")), "old turn meta retained 普绪喀");
    assert.equal(oldMetaValues.some((t) => t.includes(plan.finalName) && plan.finalName !== "普绪喀"), false,
      "old turn meta never marked with new role: " + JSON.stringify(oldMetaValues.slice(-8)));
    const captionDrops = metaLogAfterOld.filter((e) => e.kind === "current").map((e) => e.text);
    assert.ok(captionDrops.some((t) => t.includes(THREE_AUDIO[0]) || t.includes("语音会转成文字")), "first sentence caption appeared in current slot");
    const afterOldState = await pageState();
    const oldAssistant = (afterOldState.conversation || []).filter((m) => m.role === "assistant")[0];
    assert.equal(oldAssistant.roleName, "普绪喀", "old reply history attribution remains 普绪喀");

    // New round applies only the final selection once.  The fixture switches to
    // a fresh single sentence so the service's anti-repeat guard does not swap it.
    await server.set({ reply_script: "single" });
    const newInput = "这轮用新的角色说话。";
    const beforeNewCount = readyFrames(await observerState()).length;
    const sentNow = inputTexts(obsAfterOld).length;
    await fillInput(newInput);
    await pressEnter();
    await waitSentCount(sentNow + 1);
    const acceptedNew = await waitProviderText(server, newInput);
    assert.equal(acceptedNew.entry.role_id, plan.finalRole, "new turn provider sees final role");
    await waitState((s) => {
      const conv = s.conversation || [];
      const assistants = conv.filter((m) => m.role === "assistant");
      return assistants.length >= 2 && s.interruptDisabled === true ? s : null;
    }, "new turn finished", 15000, 40);
    await sleep(200);
    const obsNew = await observerState();
    const framesAfterNew = readyFrames(obsNew);
    assert.equal(framesAfterNew.length, beforeNewCount, "no configuration frame is sent after the new round starts");
    assert.equal(wsSentOf(obsNew, "input.text").every((m) => !("role" in m) && !("voice" in m)), true, "final choice arrives via ready only");
    const allReplyTexts = wsMessages(obsNew, "reply.text");
    const newTurn = allReplyTexts[allReplyTexts.length - 1];
    assert.ok(newTurn && newTurn.turn_id !== oldTurnId && (newTurn.text || "").length > 0, "new turn reply arrived");
    const newAudio = wsMessages(obsNew, "reply.audio").filter((m) => m.turn_id === newTurn.turn_id);
    const newVoices = [...new Set(newAudio.map((m) => m.voice_id))];
    assert.deepEqual(newVoices, [plan.finalVoice], "new turn uses final voice only: " + JSON.stringify(newVoices));
    const statsNew = await server.stats();
    const newSynthVoices = [...new Set(statsNew.synth.filter((x) => x.at >= acceptedNew.entry.at).map((x) => x.voice))];
    assert.ok(newSynthVoices.length >= 1, "new turn synthesized at least one sentence");
    assert.deepEqual(newSynthVoices, [plan.finalVoice], "synthesizer received final voice id for new turn");
    const finalState = await pageState();
    const assistants = finalState.conversation.filter((m) => m.role === "assistant");
    assert.equal(assistants[0].roleName, "普绪喀");
    assert.equal(assistants[assistants.length - 1].roleName, plan.finalName, "new reply attributed to final role");
    const metaLogNew = await flowMetaLog();
    assert.ok(metaLogNew.some((e) => e.kind === "meta" && e.text.includes(plan.finalName)), "new turn meta shows final role");
    const shot = await screenshot(`U027-run${run}-new-role`);
    return {
      variant: `initial=${plan.initialVoice}; switches=${plan.switches.map((x) => x.join(":")).join("->")}`,
      oldTurn: {
        roleName: "普绪喀", voice: plan.initialVoice, sentenceTexts: oldMessages.map((m) => m.text),
        captionChecksum: oldMessages.map((m) => m.text).join("|"), audioFrames: oldAudio.length,
        audioVoices: oldAudioVoices, meta: metaBeforeSwitch.flowMetaText,
      },
      switch: {
        readyFrames: switchFrames.map((f) => ({ role: f.role, voice: f.voice ?? null, audio_output: f.audio_output })),
        hint: { title: midState.toastTitleText, body: midState.toastBodyText },
      },
      newTurn: {
        roleId: plan.finalRole, roleName: plan.finalName, voice: plan.finalVoice,
        audioVoices: newVoices, synthVoices: newSynthVoices, audioFrames: newAudio.length,
        readyFramesAfterStart: framesAfterNew.length - beforeNewCount,
      },
      configEvents: { totalReadyFrames: framesAfterNew.length, duringSwitch: 2, afterNewTurnStart: 0 },
      screenshots: { state: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U029
async function caseU029(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ voices: "B,13,01", reply_script: "single", reply_gap_ms: "0", synth_seconds: "0.1" });
    await startPage(server);
    await waitIdle();
    await selectVoice("13");
    const chosen = await waitFor(async () => {
      const obs = await observerState();
      const frames = readyFrames(obs);
      return frames.some((f) => f.voice === "13") ? frames : null;
    }, "preference 13 applied", 5000, 40);
    assert.ok(chosen.some((f) => f.voice === "13"));
    const chosenState = await pageState();
    assert.equal(chosenState.settings.voice.psyche, "13", "voice 13 saved as the role preference");
    // Latest deployment drops voice 13.
    const remaining = run === 3 ? "B" : "B,01";
    await server.set({ voices: remaining });
    const bootBefore = (await server.stats()).bootstrap_requests;
    if (run === 2) {
      // Reinitialize via ending the session and starting a new conversation.
      await clickSelector("#menu-end");
      await waitFor(async () => (await pageState()).endPopoverVisible ? true : null, "end popover", 5000);
      await confirmEndAndGetTiming();
      await waitState((s) => s.letterCount <= 1 ? s : null, "ended", 4000);
      await dismissLetterIfOpen();
      await startNewSessionViaButton(server, bootBefore);
      await waitIdle();
    } else {
      await navigateUser(server);
      await waitIdle();
    }
    const statsAfterInit = await waitFor(async () => {
      const s = await server.stats();
      return s.bootstrap_requests > bootBefore ? s : null;
    }, "bootstrap refreshed after reinit", 8000, 40);
    const lastVoices = statsAfterInit.bootstrap_voice_lists[statsAfterInit.bootstrap_voice_lists.length - 1] || [];
    assert.equal(lastVoices.includes("13"), false, "latest available manifest no longer contains 13: " + JSON.stringify(lastVoices));
    const afterInit = await pageState();
    const initObs = await observerState();
    const lastSocket = initObs.sockets[initObs.sockets.length - 1].id;
    const socketFrames = (obs) => readyFrames(obs).filter((f) => f.socket === lastSocket);
    const initFrames = socketFrames(initObs);
    assert.equal(afterInit.settings.voice.psyche, "13", "saved preference 13 is still stored, not overwritten");
    const infoInit = await liveInfo();
    assert.equal(infoInit.current, null, "client does not silently choose another voice");
    assert.deepEqual(infoInit.list, run === 3 ? ["B"] : ["B", "01"], "available list excludes 13");
    const initFrame = initFrames[0] || {};
    assert.equal(initFrame.role, "psyche");
    assert.equal(initFrame.audio_output, false);
    assert.equal("voice" in initFrame, false, "initial ready after reinit omits the missing voice");
    assert.equal(initFrames.some((f) => f.voice === "13"), false, "missing voice 13 is never sent in any ready frame");
    const phrase = "上次的音色暂不可用";
    assert.ok((afterInit.toastTitleText || "").includes(phrase) || (afterInit.toastBodyText || "").includes(phrase)
      || (afterInit.srStatusText || "").includes(phrase),
      "visible stale-preference prompt: " + JSON.stringify({ t: afterInit.toastTitleText, b: afterInit.toastBodyText, sr: afterInit.srStatusText }));
    await openVoicePopover();
    const stalePop = await waitState((s) => s.voicePopoverVisible ? s : null, "voice popover after reinit", 4000);
    assert.ok((stalePop.voiceNoteText || "").includes(phrase), "voice popover note carries " + phrase + ": " + stalePop.voiceNoteText);
    assert.equal(stalePop.voiceNoteState, "stale");
    assert.equal(stalePop.voiceButtons.every((b) => b.pressed === false), true, "no voice is shown as already selected");
    const staleShot = await screenshot(`U029-run${run}-stale`);

    // Text continues to work while no voice is active.
    const msg1 = "我想聊聊今天。";
    await fillInput(msg1);
    await pressEnter();
    await waitSentCount(1);
    const accepted1 = await waitProviderText(server, msg1);
    assert.equal(accepted1.entry.role_id, "psyche");
    assert.equal(accepted1.entry.voice_output, false, "text turn runs without voice after stale preference");
    const reply1 = await waitAssistantCount(1);
    const obsText = await observerState();
    assert.equal(wsMessages(obsText, "session.error").length, 0, "no error when continuing with text");
    assert.equal(wsMessages(obsText, "reply.audio").length, 0, "no audio requested for missing voice");
    assert.equal(socketFrames(obsText).filter((f) => f.voice === "13").length, 0, "missing voice 13 never called");
    assert.equal(reply1.inputDisabled, false);

    // Explicit compatible choice takes effect.
    const choose = run === 2 ? "01" : "B";
    const readyBeforeSelect = socketFrames(await observerState()).length;
    await openVoicePopover();
    await clickSelector(`#voice-popover [data-voice="${choose}"]`);
    const afterSelect = await waitState((s) => s.settings && s.settings.voice && s.settings.voice.psyche === choose
      && s.voiceNoteState !== "stale" ? s : null, "explicit voice " + choose + " applied", 5000, 35);
    const obsSelect = await observerState();
    const selectFrames = socketFrames(obsSelect).slice(readyBeforeSelect);
    assert.equal(selectFrames.length, 1, "explicit selection emits one ready");
    assert.equal(selectFrames[0].role, "psyche");
    assert.equal(selectFrames[0].voice, choose);
    assert.equal(selectFrames[0].audio_output, false, "explicit selection keeps speech off until toggled");
    assert.equal(afterSelect.settings.voice.psyche, choose, "new preference saved only after explicit choice");
    assert.equal((await liveInfo()).current, choose, "live voiceId updated to explicit choice");
    const noteAfter = afterSelect.voiceNoteText || "";
    assert.equal(noteAfter.includes(phrase), false, "stale prompt cleared after explicit selection: " + noteAfter);
    assert.ok(afterSelect.voiceButtons.some((b) => b.id === choose && b.pressed), "chosen voice marked selected");

    await enableSpeak();
    const obsSpeak = await observerState();
    assert.ok(socketFrames(obsSpeak).some((f) => f.voice === choose && f.audio_output === true), "speak-on ready carries chosen voice");
    const msg2 = "再说一句试试。";
    await fillInput(msg2);
    await pressEnter();
    await waitSentCount(2);
    const accepted2 = await waitProviderText(server, msg2);
    assert.equal(accepted2.entry.role_id, "psyche");
    await waitState((s) => {
      const assistants = (s.conversation || []).filter((m) => m.role === "assistant");
      return assistants.length >= 2 && s.interruptDisabled === true ? s : null;
    }, "reply with newly chosen voice", 12000, 40);
    const obsFinal = await observerState();
    const audio = wsMessages(obsFinal, "reply.audio");
    const audioVoices = [...new Set(audio.map((m) => m.voice_id))];
    assert.deepEqual(audioVoices, [choose], "audio uses the newly chosen voice: " + JSON.stringify(audioVoices));
    const statsFinal = await server.stats();
    const synthVoices = [...new Set(statsFinal.synth.filter((x) => x.at >= accepted2.entry.at).map((x) => x.voice))];
    assert.ok(synthVoices.length >= 1 && synthVoices.every((v) => v === choose),
      "synth received chosen voice: " + JSON.stringify(synthVoices));
    const finalState = await pageState();
    const shot = await screenshot(`U029-run${run}-voice-${choose}`);
    return {
      variant: run === 1 ? "reload after 13 removed (B,01 left)" : (run === 2 ? "end + new conversation after 13 removed (B,01 left)" : "reload after 13 removed (only B left)"),
      savedPreference: { chosenInitial: "13", afterReinit: afterInit.settings.voice.psyche, afterExplicit: afterSelect.settings.voice.psyche },
      manifest: { latest: lastVoices, listAtReinit: infoInit.list, listAfterChoose: (await liveInfo()).list },
      stalePrompt: { toastTitle: afterInit.toastTitleText, toastBody: afterInit.toastBodyText, voiceNote: stalePop.voiceNoteText, sr: afterInit.srStatusText },
      initialReady: { role: initFrame.role, voice: initFrame.voice ?? null, hasVoice: "voice" in initFrame, audio_output: initFrame.audio_output },
      readyFramesBeforeChoose: initFrames.map((f) => ({ role: f.role, voice: f.voice ?? null, audio_output: f.audio_output })),
      sentFrames: { select: { role: selectFrames[0].role, voice: selectFrames[0].voice, audio_output: selectFrames[0].audio_output } },
      provider: { textOnly: accepted1.entry, withVoice: accepted2.entry },
      audioVoices, synthVoices,
      textContinued: { historyCount: (finalState.conversation || []).length, inputDisabled: finalState.inputDisabled },
      screenshots: { stale: staleShot, after: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U030
async function caseU030(run, baseDir) {
  const server = await startServer("normal", baseDir);
  try {
    await server.set({ reply_script: "single", reply_gap_ms: "0", synth_seconds: "0.1" });
    if (run === 1 || run === 2) {
      // Client sees stale bootstrap advertising 13 while only B is deployed:
      // the real transport rejects ready(voice=13) with VOICE_NOT_AVAILABLE.
      await server.set({ stale_voices: "13" });
    } else {
      await server.set({ voices: "B,13,01" });
    }
    await startPage(server);
    await waitIdle();
    const deployedBefore = (await server.stats()).deployed_voices;
    if (run === 1 || run === 3) {
      await selectVoice("B");
      await waitFor(async () => {
        const st = await pageState();
        return st.settings && st.settings.voice && st.settings.voice.psyche === "B" ? st : null;
      }, "saved B preference", 5000, 35);
    }
    const preSettings = await pageState();
    const savedBefore = preSettings.settings && preSettings.settings.voice && preSettings.settings.voice.psyche != null
      ? preSettings.settings.voice.psyche : undefined;
    if (run === 1 || run === 2) {
      assert.equal(savedBefore, run === 1 ? "B" : undefined, "saved preference baseline");
    }
    const obsBeforeBad = await observerState();
    const readyBeforeBad = readyFrames(obsBeforeBad).length;
    const bootBeforeBad = (await server.stats()).bootstrap_requests;
    const listBeforeBad = (await liveInfo()).list;
    assert.ok(listBeforeBad.includes("13"), "stale manifest offers 13 before rejection: " + JSON.stringify(listBeforeBad));
    if (run === 3) await server.set({ deny: "psyche:13" });
    await openVoicePopover();
    await clickSelector('#voice-popover [data-voice="13"]');
    const error = await waitFor(async () => {
      const obs = await observerState();
      const err = wsMessages(obs, "session.error").find((e) => e.code === "VOICE_NOT_AVAILABLE" || e.code === "VOICE_NOT_ALLOWED");
      return err ? err : null;
    }, "server voice rejection", 6000, 30);
    const expectedCode = run === 3 ? "VOICE_NOT_ALLOWED" : "VOICE_NOT_AVAILABLE";
    assert.equal(error.code, expectedCode, "rejection error type");
    assert.equal(error.voice, "13");
    if (run === 3) assert.equal(error.role, "psyche");
    // Rollback + refreshed manifest.
    const rolled = await waitFor(async () => {
      const st = await pageState();
      const info = await liveInfo();
      const stats = await server.stats();
      const refetched = stats.bootstrap_requests > bootBeforeBad;
      const sv = st.settings && st.settings.voice;
      const restoredPref = run === 1 || run === 3
        ? !!(sv && sv.psyche === "B")
        : !(sv && sv.psyche === "13");
      return restoredPref && refetched && info.current === "B" && info.list.includes("13") === false ? { state: st, info, stats } : null;
    }, "rollback and refreshed manifest", 6000, 35);
    const settledUi = await waitState((s) => !s.voiceButtons.some((b) => b.id === "13")
      && s.voiceButtons.some((b) => b.id === "B" && b.pressed)
      && (s.voiceRejectText != null || s.voiceNoteState === "rejected")
      ? s : null, "voice popover settled after refresh", 5000, 35);
    const afterRollback = settledUi;
    assert.equal(afterRollback.voiceNoteState, "rejected",
      "voice popover reflects rejected/rolled-back state: " + JSON.stringify({ note: afterRollback.voiceNoteText, state: afterRollback.voiceNoteState }));
    assert.ok((afterRollback.voiceNoteText || "").length > 0, "popover note explains rejection");
    if (run === 2) {
      assert.equal(afterRollback.settings.voice.psyche === "13", false, "rejected 13 is not left as saved preference");
      assert.equal(Object.prototype.hasOwnProperty.call(afterRollback.settings.voice || {}, "psyche"), false,
        "no prior preference: rejected value is not persisted as effective");
    } else {
      assert.equal(afterRollback.settings.voice.psyche, "B", "previous saved preference B preserved");
    }
    assert.equal(rolled.info.current, "B", "client rolled back to last usable voice B");
    assert.equal(rolled.info.list.includes("13"), false, "available list refreshed without rejected voice 13");
    assert.equal(afterRollback.voiceButtons.some((b) => b.id === "13"), false, "rejected voice removed from selectable list");
    assert.equal(afterRollback.voiceButtons.some((b) => b.id === "B" && b.pressed), true, "B shown as restored selection");
    assert.ok((afterRollback.voiceNoteText || "").length > 0, "notice explains rejection/rollback");
    assert.equal(rolled.stats.bootstrap_requests, bootBeforeBad + 1, "manifest refreshed exactly once");
    assert.equal(rolled.stats.deployed_voices.includes("13"), false, "server deployment no longer contains 13");
    const framesNow = readyFrames((await observerState())).length;
    await sleep(700);
    const framesLater = readyFrames((await observerState())).length;
    assert.equal(framesLater, framesNow, "no retry loop after rejection");
    assert.equal(framesNow, readyBeforeBad + 1, "only the rejected ready frame was sent (no corrective resend loop)");
    const rollbackShot = await screenshot(`U030-run${run}-rollback`);

    // Re-select a valid voice and continue chatting.
    let choose;
    if (run === 3) {
      choose = "01";
      await openVoicePopover();
      await clickSelector('#voice-popover [data-voice="01"]');
    } else if (run === 2) {
      choose = "B";
      await openVoicePopover();
      await clickSelector('#voice-popover [data-voice="B"]');
    } else {
      choose = "B";
      await openVoicePopover();
      await clickSelector('#voice-popover [data-voice="B"]');
    }
    const reselected = await waitFor(async () => {
      const st = await pageState();
      return st.settings && st.settings.voice && st.settings.voice.psyche === choose && st.voiceButtons.some((b) => b.id === choose && b.pressed)
        ? st : null;
    }, "re-select compatible voice " + choose, 5000, 35);
    assert.equal(reselected.settings.voice.psyche, choose);
    const errorsBeforeChat = (await server.stats()).provider.length;
    await enableSpeak();
    const msg = "重新选好了，继续聊。";
    await fillInput(msg);
    await pressEnter();
    await waitSentCount(1);
    const accepted = await waitProviderText(server, msg);
    assert.equal(accepted.entry.role_id, "psyche");
    await waitState((s) => {
      const assistants = (s.conversation || []).filter((m) => m.role === "assistant");
      return assistants.length >= 1 && s.interruptDisabled === true ? s : null;
    }, "reply after re-selection", 12000, 40);
    const obsFinal = await observerState();
    const audio = wsMessages(obsFinal, "reply.audio");
    const audioVoices = [...new Set(audio.map((m) => m.voice_id))];
    assert.deepEqual(audioVoices, [choose], "re-selected voice is actually applied");
    const finalErrors = wsMessages(obsFinal, "session.error").filter((e) => e.code === "VOICE_NOT_AVAILABLE" || e.code === "VOICE_NOT_ALLOWED");
    assert.equal(finalErrors.length, 1, "no repeated rejection after re-selecting");
    assert.equal(finalErrors[0].code, expectedCode);
    const shot = await screenshot(`U030-run${run}-reselect`);
    const finalState = await pageState();
    return {
      variant: run === 1 ? "VOICE_NOT_AVAILABLE with saved preference B" : (run === 2 ? "VOICE_NOT_AVAILABLE with no saved preference" : "VOICE_NOT_ALLOWED via server role validation"),
      deployedBefore,
      rejection: { type: error.code, message: error.message, voice: error.voice, role: error.role ?? null },
      before: { savedPreference: savedBefore ?? null, list: listBeforeBad, readyFrames: readyBeforeBad },
      afterRollback: {
        live: rolled.info, savedPreference: afterRollback.settings.voice.psyche ?? null,
        voiceNote: afterRollback.voiceNoteText, voiceNoteState: afterRollback.voiceNoteState,
        voiceButtons: afterRollback.voiceButtons,
      },
      refresh: { bootstrapRequestsDelta: rolled.stats.bootstrap_requests - bootBeforeBad, deployedAfter: rolled.stats.deployed_voices },
      retry: { readyFramesAfterError: framesNow, readyFramesLater: framesLater, delta: framesLater - framesNow },
      reselect: { voice: choose, savedPreference: finalState.settings.voice.psyche, audioVoices, rejectionEventsTotal: finalErrors.length },
      screenshots: { rollback: rollbackShot, after: shot },
    };
  } finally { await server.stop(); }
}

const RUNNERS = { U023: caseU023, U024: caseU024, U026: caseU026, U027: caseU027, U029: caseU029, U030: caseU030 };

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
          debug = { state: await pageState(), observer: await observerState(), sr: [] };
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
