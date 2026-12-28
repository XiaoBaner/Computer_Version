// T051/T052 real-browser checks: production v4 page in headless Chrome via CDP.
// Real Flask app + WebSocket transport + live-session + real audio player/worklet
// are used; only the dialogue model and TTS model are deterministic fixtures.
// Chrome runs with the production document-user-activation autoplay policy:
// programmatic clicks are refused, a trusted CDP mouse click recovers.
//
// Usage: node tests/browser/t051_t052_browser.mjs [--case=t051|t052|both]
//          [--runs=10] [--root=<dir>] [--out=<file>] [--chrome=<path>]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const runs = Number(args.runs || 10);
const which = args.case || "both";
const cases = which === "both"
  ? ["t051", "t052-mute", "t052-quiet", "t052-end"]
  : which === "t052" ? ["t052-mute", "t052-quiet", "t052-end"]
    : which === "t051" ? ["t051"] : [which];
const root = resolve(args.root || join(here, "..", ".."));
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const FIRST_T051_INPUT = "你好";
const SECOND_T051_INPUT = "今天有点累，想找人说说话。";
const FIRST_T051_REPLY = "我在这儿，你可以慢慢说。";
const SECOND_T051_REPLY = "今天确实累了，先歇一会儿。";
const FIRST_T052_INPUT = "今天事情有点多，先听我说，别问问题。";
const FIRST_T052_REPLY = "我听你说，你慢慢讲。";
const MUTED_T052_INPUT = "今天有点累。";
const MUTED_T052_REPLY = "今天确实累了。";
const QUIET_INPUT = "我想自己静静。";
const QUIET_REPLY = ["好，我在这儿。", "你想说的时候再叫我。"];

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "t051_t052_server.py")), "缺少 t051_t052_server.py");

function tonePcmBase64(durationS = 0.12, frequency = 330) {
  const count = Math.floor(16000 * durationS);
  const bytes = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    const value = Math.round(9000 * Math.sin(2 * Math.PI * frequency * i / 16000));
    bytes.writeInt16LE(value, i * 2);
  }
  return bytes.toString("base64");
}
const LATE_PCM = tonePcmBase64();

async function waitFor(check, label, timeout = 20000) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(30);
  }
  throw new Error("Timed out waiting for " + label);
}

async function openCdp(endpoint) {
  const ws = new WebSocket(endpoint);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    if (packet.id) {
      const callback = pending.get(packet.id);
      if (callback) callback(packet);
    } else if (packet.method) {
      for (const fn of listeners.get(packet.method) || []) fn(packet.params);
    }
  });
  return {
    call(method, params = {}) {
      return new Promise((resolveCall, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("DevTools request timed out: " + method));
        }, 15000);
        pending.set(id, ({ result, error }) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(new Error(error.message));
          else resolveCall(result);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    close: () => ws.close(),
  };
}

function observePage() {
  const R = window.__t05 = {
    ws: { messages: [], sent: [], sockets: 0 }, draws: [], errors: [], views: [],
    audio: { sources: [], nodes: [], seq: 0 }, micRequests: 0, dialogs: 0,
    stateChanges: [],
  };
  document.addEventListener("DOMContentLoaded", () => {
    const el = document.getElementById("state-text");
    if (!el) return;
    new MutationObserver(() => {
      R.stateChanges.push({ at: performance.now(), text: el.textContent, stack: String(new Error().stack || "").slice(0, 600) });
    }).observe(el, { childList: true, characterData: true, subtree: true });
  });
  const original = window.WebSocket;
  window.WebSocket = class extends original {
    constructor(...args) {
      super(...args);
      R.ws.sockets += 1;
      this.addEventListener("message", ({ data }) => {
        try { R.ws.messages.push({ at: performance.now(), m: JSON.parse(data) }); } catch (error) { /* ignore */ }
      });
    }
    send(payload) {
      try { R.ws.sent.push({ at: performance.now(), m: JSON.parse(payload) }); } catch (error) { /* ignore */ }
      return super.send(payload);
    }
  };
  const replace = Element.prototype.replaceChildren;
  Element.prototype.replaceChildren = function (...nodes) {
    const out = replace.apply(this, nodes);
    try {
      if (this.id === "flow-current") {
        R.draws.push({ at: performance.now(), text: this.textContent || "" });
        if (R.draws.length > 6000) R.draws.splice(0, 2000);
      }
    } catch (error) { /* ignore */ }
    return out;
  };
  const patchSources = (Ctor) => {
    if (!Ctor || !Ctor.prototype?.createBufferSource || Ctor.prototype.__t05patched) return;
    const origCreate = Ctor.prototype.createBufferSource;
    Ctor.prototype.__t05patched = true;
    Ctor.prototype.createBufferSource = function (...args) {
      const source = origCreate.apply(this, args);
      const rec = {
        id: ++R.audio.seq, createdAt: performance.now(), started: false,
        startAt: null, stopped: false, ended: false, disconnected: false,
        stopCalls: 0, disconnectCalls: 0, speech: false,
      };
      R.audio.nodes.push(rec);
      // Ambient sound-room sources also go through createBufferSource; only the
      // player's speech graph connects to the AudioWorkletNode meter.
      const origConnect = source.connect.bind(source);
      source.connect = (...connectArgs) => {
        try {
          const dest = connectArgs[0];
          if (dest && (dest instanceof AudioWorkletNode
              || String(dest?.constructor?.name || "") === "AudioWorkletNode")) rec.speech = true;
        } catch (error) { /* ignore */ }
        return origConnect(...connectArgs);
      };
      const origStart = source.start.bind(source);
      source.start = (...startArgs) => {
        rec.started = true;
        rec.startAt = performance.now();
        if (rec.speech) R.audio.sources.push(rec);
        return origStart(...startArgs);
      };
      const origStop = source.stop.bind(source);
      source.stop = (...stopArgs) => {
        rec.stopCalls += 1;
        rec.stopped = true;
        try { return origStop(...stopArgs); } catch (error) { return undefined; }
      };
      const origDisconnect = source.disconnect.bind(source);
      source.disconnect = (...discArgs) => {
        rec.disconnected = true;
        rec.disconnectCalls += 1;
        try { return origDisconnect(...discArgs); } catch (error) { return undefined; }
      };
      source.addEventListener?.("ended", () => { rec.ended = true; });
      return source;
    };
  };
  patchSources(window.AudioContext);
  patchSources(window.webkitAudioContext);
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    navigator.mediaDevices.getUserMedia = async () => {
      R.micRequests += 1;
      throw new Error("test microphone is not available");
    };
  }
  window.alert = () => { R.dialogs += 1; };
  window.confirm = () => { R.dialogs += 1; return false; };
  window.prompt = () => { R.dialogs += 1; return null; };
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { R.errors.push("rejection: " + String(event.reason)); });
}

let cdp;
let evaluate;

async function currentSnapshot() {
  return evaluate(`(() => {
    const R = window.__t05;
    if (!R) return null;
    return {
      ws_messages: R.ws.messages.map((x) => ({ at: x.at, ...x.m })),
      ws_sent: R.ws.sent.map((x) => ({ at: x.at, ...x.m })),
      draws: R.draws,
      errors: R.errors.slice(),
      views: R.views.slice(-240),
      audio: { sources: R.audio.sources.map((s) => ({ ...s })), nodes: R.audio.nodes.length },
      micRequests: R.micRequests,
      dialogs: R.dialogs,
      sockets: R.ws.sockets,
      dom: document.getElementById('flow-current')?.textContent || '',
      stateText: document.getElementById('state-text')?.textContent || '',
      stateChanges: R.stateChanges.slice(-40),
      speakPressed: document.getElementById('v4-speak')?.getAttribute('aria-pressed'),
      speakDisabled: document.getElementById('v4-speak')?.disabled,
      inputDisabled: document.getElementById('v4-input')?.disabled,
      sendDisabled: document.getElementById('v4-send')?.disabled,
      toastRefusal: document.body.textContent.includes('浏览器未允许播放语音'),
    };
  })()`);
}

async function getStats(origin) {
  const response = await fetch(origin + "/__test/stats");
  assert.equal(response.status, 200);
  return response.json();
}

async function control(origin, path, body = {}) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch (error) { /* ignore */ }
  return { status: response.status, data };
}

async function waitStats(origin, predicate, label, timeout = 12000) {
  return waitFor(async () => {
    const stats = await getStats(origin);
    return predicate(stats) ? stats : null;
  }, label, timeout);
}

async function trustedClick(selector) {
  const rect = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x, y, w: r.width, h: r.height, disabled: !!el.disabled,
      hit: hit ? (hit.tagName + '#' + hit.id + '.' + String(hit.className || '').slice(0, 80)) : null,
      hitInside: !!(hit && (hit === el || el.contains(hit) || hit.contains(el))),
    };
  })()`);
  assert.ok(rect && rect.w > 0 && rect.h > 0 && !rect.disabled, "clickable element: " + selector + " " + JSON.stringify(rect));
  assert.equal(rect.hitInside, true, "element is the topmost hit target for " + selector + ": " + JSON.stringify(rect));
  const x = Math.round(rect.x), y = Math.round(rect.y);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(40);
}

async function submitText(text) {
  await evaluate(`(() => {
    const input = document.getElementById('v4-input');
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('dock').requestSubmit();
    return true;
  })()`);
}

async function startServer(mode) {
  const serverTmp = await mkdtemp(join(root, ".psyche-b007-srv-"));
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "t051_t052_server.py"), mode], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, PSYCHE_B007_TMP: serverTmp },
  });
  let serverErr = "";
  server.stderr.on("data", (chunk) => {
    serverErr += String(chunk);
    if (args.debug) process.stderr.write("[server:" + mode + "] " + String(chunk));
  });
  server.stdout.on("data", (chunk) => {
    if (args.debug) process.stderr.write("[server-out:" + mode + "] " + String(chunk));
  });
  const timer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); }, 20000);
  const port = await new Promise((resolvePort, reject) => {
    let buffer = "";
    server.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const match = buffer.match(/^PORT (\d+)$/m);
      if (match) resolvePort(Number(match[1]));
    });
    server.once("exit", (code) => reject(new Error("fixture server exited " + code + "\n" + serverErr)));
  });
  clearTimeout(timer);
  return { server, port, origin: "http://127.0.0.1:" + port, serverTmp };
}

async function stopServer(server, serverTmp) {
  try { server.kill(); } catch (error) { /* ignore */ }
  await sleep(60);
  try { server.kill("SIGKILL"); } catch (error) { /* ignore */ }
  if (serverTmp) await rm(serverTmp, { recursive: true, force: true }).catch(() => {});
}

async function hookAvatar() {
  const patched = await evaluate(`(() => {
    const av = window.__psycheAvatar;
    if (!av || av.__t05patched) return false;
    av.__t05patched = true;
    const orig = av.setView;
    av.setView = function (view) {
      try {
        if (view) window.__t05.views.push({
          at: performance.now(), mouth: view.mouth, mouthLevel: view.mouthLevel,
          expression: view.expression, state: view.state, playback: view.playback,
          notice: view.notice, noticeCode: view.noticeCode,
          caption: view.caption, status: view.replyProgress && view.replyProgress.status,
          turn: view.replyProgress && view.replyProgress.turn,
          lines: view.replyProgress && Array.isArray(view.replyProgress.lines)
            ? view.replyProgress.lines.map((line) => ({ text: line.text, status: line.status, errorCode: line.errorCode })) : null,
        });
      } catch (error) { /* ignore */ }
      return orig.call(this, view);
    };
    return true;
  })()`);
  assert.equal(patched, true, "avatar hook installed");
}

async function dismissSceneryDialog() {
  // The page no longer auto-opens the scenery modal (B026).  If a modal does
  // appear, pick the original room through its normal listener with an
  // untrusted click so no user activation is granted (T051 autoplay refusal).
  const deadline = performance.now() + 600;
  let dismissed = false;
  while (performance.now() < deadline) {
    const state = await evaluate(`(() => {
      const dialog = document.getElementById('scenery-choice');
      if (!dialog || !dialog.open) return 'waiting';
      const keep = dialog.querySelector('.keep-room');
      if (keep) keep.click(); else dialog.close();
      return 'dismissed';
    })()`);
    if (state === "dismissed") { dismissed = true; break; }
    await sleep(30);
  }
  if (dismissed) {
    await waitFor(() => evaluate("(() => { const d = document.getElementById('scenery-choice'); return !d || !d.open; })()"),
      "scenery dialog closed");
  }
}

async function openPage(origin, label) {
  await cdp.call("Page.navigate", { url: origin + "/" });
  await waitFor(() => evaluate("!!(window.__t05 && document.getElementById('flow-prev'))"), label + ": page shell");
  await dismissSceneryDialog();
  await waitFor(() => evaluate(`(() => {
    const R = window.__t05;
    if (!R) return false;
    const ready = R.ws.messages.some((x) => x.m.type === 'turn.state' && x.m.state === 'ready');
    const shown = R.ws.sent.filter((x) => x.m.type === 'reply.playback' && x.m.state === 'shown').length >= 2;
    return ready && shown;
  })()`), label + ": greeting complete");
  await waitFor(() => evaluate("!!(window.__psycheAvatar && !document.getElementById('v4-speak').disabled)"), label + ": dock ready");
  await hookAvatar();
}

function messages(snapshot, type, predicate = () => true) {
  return snapshot.ws_messages.filter((m) => m.type === type && predicate(m));
}
function sent(snapshot, type, predicate = () => true) {
  return snapshot.ws_sent.filter((m) => m.type === type && predicate(m));
}

function lateAudioFrame(sessionId, turnId, sentenceId, seq = 0) {
  return {
    v: 1, type: "reply.audio", session_id: sessionId, turn_id: turnId,
    sentence_id: sentenceId, seq, sample_rate: 16000, codec: "pcm_s16le",
    data: LATE_PCM, is_last: true,
  };
}

async function runT051(run) {
  const { server, serverTmp, origin } = await startServer("t051");
  try {
    await openPage(origin, "t051");
    // 1. Programmatic click has no user activation: browser refuses autoplay.
    await evaluate("document.getElementById('v4-speak').click()");
    await waitFor(() => evaluate("!document.getElementById('v4-speak').disabled"),
      "speak button recovers after autoplay refusal", 6000);
    await sleep(80);
    let snap = await currentSnapshot();
    assert.equal(snap.audio.sources.length, 0, "refused autoplay scheduled no source");
    assert.equal(snap.speakPressed, "false", "refused autoplay keeps speech off");
    assert.equal(sent(snap, "session.ready", (m) => m.audio_output === true).length, 0,
      "refused autoplay never tells server audio_output=true");
    assert.equal(snap.toastRefusal, true, "refusal toast is shown once, no loop dialog");
    assert.equal(snap.dialogs, 0, "no blocking dialogs");
    assert.equal(snap.errors.length, 0, "no page errors after refusal");

    // 2. First turn is accepted once; captions readable; nothing pretends to play.
    await submitText(FIRST_T051_INPUT);
    const first = await waitFor(async () => {
      const s = await currentSnapshot();
      const text = messages(s, "reply.text", (m) => m.text === FIRST_T051_REPLY)[0];
      return text ? { turn: text.turn_id, sentence: text.sentence_id } : null;
    }, "first turn caption");
    await waitFor(async () => {
      const s = await currentSnapshot();
      return messages(s, "turn.state", (m) => m.turn_id === first.turn && m.state === "ready").length > 0
        && s.dom.includes(FIRST_T051_REPLY);
    }, "first turn ready with readable caption");
    await sleep(120);
    snap = await currentSnapshot();
    assert.equal(snap.dom.includes(FIRST_T051_REPLY), true, "first turn caption readable");
    assert.equal(snap.audio.sources.length, 0, "first turn never scheduled audio");
    assert.equal(messages(snap, "reply.audio", (m) => m.turn_id === first.turn).length, 0, "first turn no PCM frames");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === first.turn && ["started", "ended"].includes(m.state)).length, 0,
      "first turn never reports started/ended");
    assert.equal(snap.views.some((v) => v.playback && String(v.playback).includes(first.turn)), false,
      "first turn never owns playback");
    assert.equal(lastViewClosed(snap), true,
      "avatar mouth never opens for refused/audio-off output");
    let stats = await getStats(origin);
    assert.equal(stats.synth.length, 0, "first turn with refused audio synthesized zero");
    assert.deepEqual(stats.provider.map((c) => c.text), [FIRST_T051_INPUT], "first input accepted exactly once");
    const firstSynth = stats.synth.length;

    // 3. One real trusted gesture recovers audio for the next turn only.
    await trustedClick("#v4-speak");
    await waitFor(() => evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'true'"),
      "trusted gesture enables speech", 8000);
    await waitFor(async () => {
      const s = await currentSnapshot();
      return sent(s, "session.ready", (m) => m.audio_output === true).length === 1;
    }, "server sees audio_output=true exactly once");
    await sleep(260);
    snap = await currentSnapshot();
    assert.equal(snap.audio.sources.length, 0, "enabling speech does not replay old turn");
    assert.equal(sent(snap, "reply.playback",
      (m) => m.turn_id === first.turn && ["started", "ended"].includes(m.state)).length, 0,
      "old turn produced no delayed playback receipt");
    assert.equal(snap.dom.includes(FIRST_T051_REPLY), true, "old caption remains, not replaced by replay");

    // 4. Second turn actually speaks; old turn stays silent.
    await submitText(SECOND_T051_INPUT);
    const second = await waitFor(async () => {
      const s = await currentSnapshot();
      const text = messages(s, "reply.text", (m) => m.text === SECOND_T051_REPLY)[0];
      return text ? { turn: text.turn_id, sentence: text.sentence_id } : null;
    }, "second turn caption");
    await waitFor(async () => {
      const s = await currentSnapshot();
      const started = sent(s, "reply.playback", (m) => m.turn_id === second.turn && m.sentence_id === second.sentence && m.state === "started");
      return started.length > 0;
    }, "second turn real playback started", 12000);
    await waitFor(async () => {
      const s = await currentSnapshot();
      return messages(s, "turn.state", (m) => m.turn_id === second.turn && m.state === "ready").length > 0
        && sent(s, "reply.playback", (m) => m.turn_id === second.turn && m.sentence_id === second.sentence && m.state === "ended").length > 0
        && s.dom.includes(SECOND_T051_REPLY);
    }, "second turn played and completed", 15000);
    await sleep(100);
    snap = await currentSnapshot();
    stats = await getStats(origin);
    assert.ok(snap.audio.sources.length >= 1, "second turn created real audio source(s)");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === first.turn && ["started", "ended"].includes(m.state)).length, 0,
      "old turn still never started/ended");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === second.turn && m.state === "started").length, 1,
      "second turn started exactly once");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === second.turn && m.state === "ended").length, 1,
      "second turn ended exactly once");
    assert.ok(stats.synth.some((c) => c.text === SECOND_T051_REPLY), "second sentence reached real TTS adapter");
    assert.equal(stats.synth.some((c) => c.text === FIRST_T051_REPLY), false, "first sentence never synthesized");
    assert.equal(stats.synth.length, firstSynth + 1, "only new turn used synthetic adapter");
    assert.deepEqual(stats.provider.map((c) => c.text), [FIRST_T051_INPUT, SECOND_T051_INPUT],
      "each user input accepted exactly once");
    assert.equal(snap.micRequests, 0, "no microphone request");
    assert.equal(snap.dialogs, 0, "no popup loop");
    assert.deepEqual(snap.errors, [], "no page errors");
    assert.equal(snap.inputDisabled, false, "input remains usable");
    return {
      case: "t051", run, first, second,
      sources: snap.audio.sources,
      synth: stats.synth,
      provider: stats.provider,
      firstTurnMessages: messages(snap, "reply.text", (m) => m.turn_id === first.turn),
      secondTurnReceipts: sent(snap, "reply.playback", (m) => m.turn_id === second.turn),
      views: snap.views.filter((v) => v.playback || v.mouth !== "closed").slice(-40),
      dom: snap.dom, micRequests: snap.micRequests, dialogs: snap.dialogs, errors: snap.errors,
    };
  } finally {
    await stopServer(server, serverTmp);
  }
}

async function setupT052(origin, label) {
  await openPage(origin, label);
  await trustedClick("#v4-speak");
  await waitFor(() => evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'true'"),
    label + ": trusted gesture enables speech");
  await waitFor(async () => {
    const s = await currentSnapshot();
    return sent(s, "session.ready", (m) => m.audio_output === true).length === 1;
  }, label + ": audio_output=true sent");
  await submitText(FIRST_T052_INPUT);
  const first = await waitFor(async () => {
    const s = await currentSnapshot();
    const text = messages(s, "reply.text", (m) => m.text === FIRST_T052_REPLY)[0];
    return text ? { turn: text.turn_id, sentence: text.sentence_id } : null;
  }, label + ": first turn text");
  await waitFor(async () => {
    const s = await currentSnapshot();
    return sent(s, "reply.playback", (m) => m.turn_id === first.turn && m.sentence_id === first.sentence && m.state === "started").length > 0;
  }, label + ": first turn audio started", 12000);
  await sleep(60);
  return first;
}

function activeSource(source) { return source.started && !source.stopped && !source.ended; }
function lastViewClosed(snap) {
  const view = snap.views.at(-1);
  return !!view && view.mouth === "closed" && !(view.mouthLevel > 0);
}
function closedSince(snap, since) {
  return snap.views.filter((v) => v.at >= since).every((v) => v.mouth === "closed" && !(v.mouthLevel > 0));
}

async function runT052Mute(run) {
  const { server, serverTmp, origin } = await startServer("t052");
  try {
    const first = await setupT052(origin, "t052-mute");
    let snap = await currentSnapshot();
    const sessionId = snap.ws_sent.find((m) => m.session_id)?.session_id
      || snap.ws_messages.find((m) => m.session_id)?.session_id;
    assert.ok(sessionId, "session id captured");
    let stats = await getStats(origin);
    const synthBefore = stats.synth.length;
    assert.equal(stats.synth.some((c) => c.text === FIRST_T052_REPLY), true, "first turn synthesized");

    // 1. User mutes while old audio is playing.
    const actionAt = await evaluate("performance.now()");
    await trustedClick("#v4-speak");
    await waitFor(() => evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'false'"),
      "mute applied");
    await waitFor(async () => {
      const s = await currentSnapshot();
      return sent(s, "session.ready", (m) => m.audio_output === false).length >= 1;
    }, "server sees mute");
    await sleep(180);
    snap = await currentSnapshot();
    assert.ok(snap.audio.sources.length >= 1, "old audio had real sources");
    assert.equal(snap.audio.sources.every((s) => s.stopped || s.ended), true, "mute stopped/ended every old source");
    assert.equal(snap.audio.sources.every((s) => s.disconnected), true, "mute disconnected every old source");
    assert.equal(lastViewClosed(snap), true, "mute closes mouth");
    assert.equal(snap.dom.includes(FIRST_T052_REPLY), true, "muted old caption remains readable");

    // 2. Late old PCM and duplicate old receipt must not play or revive anything.
    const beforeLate = await evaluate("performance.now()");
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, first.turn, first.sentence, 9) });
    await sleep(220);
    const afterLate = await currentSnapshot();
    assert.equal(afterLate.audio.sources.length, snap.audio.sources.length, "mute: late old PCM schedules no source");
    assert.equal(sent(afterLate, "reply.playback", (m) => m.turn_id === first.turn && m.at > beforeLate && ["started", "ended"].includes(m.state)).length, 0,
      "mute: late old PCM creates no playback receipt");
    assert.equal(closedSince(afterLate, beforeLate), true, "mute: late PCM keeps mouth closed");
    // Duplicate old shown receipt is harmless (server already finished turn); input remains consistent.
    await control(origin, "/__test/inject", { frame: { v: 1, type: "turn.state", session_id: sessionId, turn_id: first.turn, state: "ready", reason: "late" } });
    await sleep(80);

    // 3. New turn while muted: captions only, zero new synthesis, zero new sources.
    await submitText(MUTED_T052_INPUT);
    const muted = await waitFor(async () => {
      const s = await currentSnapshot();
      const text = messages(s, "reply.text", (m) => m.text === MUTED_T052_REPLY)[0];
      return text ? { turn: text.turn_id, sentence: text.sentence_id } : null;
    }, "muted new turn text");
    await waitFor(async () => {
      const s = await currentSnapshot();
      return messages(s, "turn.state", (m) => m.turn_id === muted.turn && m.state === "ready").length > 0
        && s.dom.includes(MUTED_T052_REPLY);
    }, "muted new turn ready");
    await sleep(160);
    snap = await currentSnapshot();
    stats = await getStats(origin);
    assert.equal(stats.synth.length, synthBefore, "mute: new synthesis zero");
    assert.equal(messages(snap, "reply.audio", (m) => m.turn_id === muted.turn).length, 0, "mute: no PCM for muted new turn");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === muted.turn && ["started", "ended"].includes(m.state)).length, 0,
      "mute: muted new turn never started/ended");
    assert.equal(snap.audio.sources.length, afterLate.audio.sources.length, "mute: no new source for muted turn");
    assert.equal(snap.speakPressed, "false", "mute intent preserved");
    assert.equal(snap.dom.includes(MUTED_T052_REPLY), true, "muted caption readable");

    // 4. Reconnect event arrives late along with old PCM; no replay and input usable.
    const connectionsBefore = stats.connections;
    const drop = await control(origin, "/__test/drop");
    assert.equal(drop.status, 200, "drop control worked");
    await waitFor(async () => {
      const s = await currentSnapshot();
      const st = await getStats(origin);
      return s.sockets >= 2 && st.connections > connectionsBefore;
    }, "reconnected socket", 10000);
    await waitFor(() => evaluate("!document.getElementById('v4-input').disabled"), "input enabled after reconnect");
    const preInject = await currentSnapshot();
    const statsPre = await getStats(origin);
    const beforeReconnectLate = await evaluate("performance.now()");
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, first.turn, first.sentence, 10) });
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, muted.turn, muted.sentence, 0) });
    await sleep(260);
    snap = await currentSnapshot();
    stats = await getStats(origin);
    assert.equal(snap.audio.sources.length, preInject.audio.sources.length, "mute reconnect: late old PCM schedules no source");
    assert.equal(stats.synth.length, statsPre.synth.length, "mute reconnect: no new synthesis");
    assert.equal(sent(snap, "reply.playback", (m) => m.at > beforeReconnectLate && ["started", "ended"].includes(m.state)).length, 0,
      "mute reconnect: no delayed playback receipts");
    assert.equal(closedSince(snap, beforeReconnectLate), true, "mute reconnect: mouth closed");
    assert.equal(snap.errors.length, 0, "mute: no page errors");
    assert.equal(snap.dialogs, 0, "mute: no dialogs");
    assert.equal(snap.micRequests, 0, "mute: no mic request");
    assert.equal(snap.inputDisabled, false, "mute: input usable after reconnect");
    return {
      case: "t052-mute", run, first, muted, sessionId,
      synthBefore, synthAfter: stats.synth.length,
      sources: snap.audio.sources, errors: snap.errors,
      captions: snap.dom, micRequests: snap.micRequests, dialogs: snap.dialogs,
    };
  } finally {
    await stopServer(server, serverTmp);
  }
}

async function runT052Quiet(run) {
  const { server, serverTmp, origin } = await startServer("t052");
  try {
    const first = await setupT052(origin, "t052-quiet");
    let snap = await currentSnapshot();
    const sessionId = snap.ws_sent.find((m) => m.session_id)?.session_id
      || snap.ws_messages.find((m) => m.session_id)?.session_id;
    assert.ok(sessionId, "session id captured");
    const statsBefore = await getStats(origin);
    const synthBefore = statsBefore.synth.length;

    // 1. Quiet while old audio is playing: old turn stops, new confirmation is text-only.
    const actionAt = await evaluate("performance.now()");
    await submitText(QUIET_INPUT);
    const quietTurn = await waitFor(async () => {
      const s = await currentSnapshot();
      const texts = messages(s, "reply.text", (m) => QUIET_REPLY.includes(m.text));
      return texts.length >= 2 ? texts[0].turn_id : null;
    }, "quiet confirmation text");
    await waitFor(async () => {
      const s = await currentSnapshot();
      const quietTexts = messages(s, "reply.text", (m) => m.turn_id === quietTurn);
      return quietTexts.length >= 2
        && messages(s, "turn.state", (m) => m.turn_id === quietTurn && m.state === "ready").length > 0
        && QUIET_REPLY.every((t) => s.dom.includes(t));
    }, "quiet turn ready and visible", 10000);
    await sleep(240);
    snap = await currentSnapshot();
    let stats = await getStats(origin);
    const quietTexts = messages(snap, "reply.text", (m) => m.turn_id === quietTurn);
    assert.deepEqual(quietTexts.map((m) => m.text), QUIET_REPLY, "quiet exact fixed text in order");
    assert.equal(quietTexts.every((m) => m.voice_silent === true), true, "quiet sentences marked voice_silent");
    assert.equal(QUIET_REPLY.join("").includes("？"), false, "quiet confirmation has no question");
    assert.equal(messages(snap, "reply.audio", (m) => m.turn_id === quietTurn).length, 0, "quiet turn has zero PCM");
    assert.equal(stats.synth.length, synthBefore, "quiet turn synthesized zero");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === quietTurn && ["started", "ended"].includes(m.state)).length, 0,
      "quiet turn never started/ended");
    const quietSources = snap.audio.sources.filter((src) => src.started && !src.stopped && !src.ended);
    assert.deepEqual(quietSources, [], "quiet leaves no active source");
    assert.equal(snap.audio.sources.every((src) => src.disconnected), true, "quiet disconnected old sources");
    assert.equal(lastViewClosed(snap), true, "quiet closes mouth");
    assert.ok(messages(snap, "turn.cancel", (m) => m.turn_id === first.turn && m.reason === "new_input").length >= 1,
      "old turn canceled for quiet");

    // 2. Late old PCM after quiet: no replay/highlight/mouth.
    const sourceCount = snap.audio.sources.length;
    const beforeQuietLate = await evaluate("performance.now()");
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, first.turn, first.sentence, 7) });
    await sleep(220);
    snap = await currentSnapshot();
    assert.equal(snap.audio.sources.length, sourceCount, "quiet: late old PCM schedules no source");
    assert.equal(sent(snap, "reply.playback", (m) => m.turn_id === first.turn && m.at > beforeQuietLate && ["started", "ended"].includes(m.state)).length, 0,
      "quiet: late old PCM makes no playback receipt");
    assert.equal(closedSince(snap, beforeQuietLate), true, "quiet: late old PCM keeps mouth closed");
    assert.ok(snap.dom.includes(QUIET_REPLY[0]) && snap.dom.includes(QUIET_REPLY[1]), "quiet confirmation remains visible");

    // 3. Reconnect + late old PCM for both old and quiet turns: no history replay.
    const connectionsBefore = stats.connections;
    const drop = await control(origin, "/__test/drop");
    assert.equal(drop.status, 200, "drop control worked");
    await waitFor(async () => {
      const s = await currentSnapshot();
      const st = await getStats(origin);
      return s.sockets >= 2 && st.connections > connectionsBefore;
    }, "reconnected socket", 10000);
    await waitFor(() => evaluate("!document.getElementById('v4-input').disabled"), "input enabled after reconnect");
    const preInject = await currentSnapshot();
    const statsPre = await getStats(origin);
    const lateQuietSentence = quietTexts[0].sentence_id;
    const beforeQuietReconnectLate = await evaluate("performance.now()");
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, first.turn, first.sentence, 8) });
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, quietTurn, lateQuietSentence, 0) });
    await sleep(260);
    snap = await currentSnapshot();
    stats = await getStats(origin);
    assert.equal(snap.audio.sources.length, preInject.audio.sources.length, "quiet reconnect: late old PCM schedules no source");
    assert.equal(stats.synth.length, statsPre.synth.length, "quiet reconnect: no new synthesis");
    assert.equal(sent(snap, "reply.playback", (m) => m.at > beforeQuietReconnectLate && ["started", "ended"].includes(m.state)).length, 0,
      "quiet reconnect: late events make no playback receipt");
    assert.equal(closedSince(snap, beforeQuietReconnectLate), true, "quiet reconnect: mouth closed");
    assert.ok(snap.dom.includes(QUIET_REPLY[0]), "quiet reconnect: quiet text not replaced by old content");
    assert.equal(snap.errors.length, 0, "quiet: no page errors");
    assert.equal(snap.dialogs, 0, "quiet: no dialogs");
    assert.equal(snap.micRequests, 0, "quiet: no mic request");
    assert.equal(snap.inputDisabled, false, "quiet: input usable after reconnect");
    return {
      case: "t052-quiet", run, first, quietTurn, sessionId,
      synthBefore, synthAfter: stats.synth.length,
      sources: snap.audio.sources, errors: snap.errors,
      quietTexts, captions: snap.dom, micRequests: snap.micRequests, dialogs: snap.dialogs,
    };
  } finally {
    await stopServer(server, serverTmp);
  }
}

async function runT052End(run) {
  const { server, serverTmp, origin } = await startServer("t052");
  try {
    const first = await setupT052(origin, "t052-end");
    let snap = await currentSnapshot();
    const sessionId = snap.ws_sent.find((m) => m.session_id)?.session_id
      || snap.ws_messages.find((m) => m.session_id)?.session_id;
    assert.ok(sessionId, "session id captured");
    let stats = await getStats(origin);
    const synthBefore = stats.synth.length;
    const connectionsBefore = stats.connections;
    const socketsBefore = snap.sockets;
    const sourcesBefore = snap.audio.sources.length;
    assert.ok(sourcesBefore >= 1, "old audio had real sources");

    // 1. End conversation from the real menu/popover with a trusted click.
    const actionAt = await evaluate("performance.now()");
    await trustedClick("#menu-end");
    await waitFor(() => evaluate("(() => { const p = document.getElementById('end-popover'); return p && !p.hidden && !!p.querySelector('[data-end-confirm]'); })()"),
      "end popover open");
    await trustedClick("[data-end-confirm]");
    await waitFor(() => evaluate("document.getElementById('state-text').textContent === '已结束' && document.getElementById('v4-input').disabled"),
      "conversation ended UI", 10000);
    await sleep(320);
    snap = await currentSnapshot();
    assert.equal(snap.stateText, "已结束", "state shows ended");
    assert.equal(snap.inputDisabled, true, "input disabled after end");
    assert.equal(snap.sendDisabled, true, "send disabled after end");
    assert.equal(snap.speakDisabled, true, "speak disabled after end");
    assert.equal(snap.speakPressed, "false", "speech intent off after end");
    assert.equal(snap.audio.sources.length, sourcesBefore, "end created no new source");
    assert.equal(snap.audio.sources.every((src) => src.stopped || src.ended), true, "end stopped/ended every old source");
    assert.equal(snap.audio.sources.every((src) => src.disconnected), true, "end disconnected every old source");
    assert.equal(lastViewClosed(snap), true, "end closes mouth");

    // 2. Late old PCM, dropped socket and late server events cannot reopen anything.
    await control(origin, "/__test/inject", { frame: lateAudioFrame(sessionId, first.turn, first.sentence, 5) }).catch(() => {});
    await control(origin, "/__test/drop").catch(() => {});
    await evaluate(`(() => {
      const input = document.getElementById('v4-input');
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
      setter.call(input, '结束后不应发送。');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('dock').requestSubmit();
      return true;
    })()`);
    await sleep(450);
    snap = await currentSnapshot();
    stats = await getStats(origin);
    assert.equal(snap.audio.sources.length, sourcesBefore, "end: late old PCM creates no source");
    assert.equal(stats.synth.length, synthBefore, "end: no new synthesis");
    assert.equal(stats.connections, connectionsBefore, "end: no reconnect after drop");
    assert.equal(snap.sockets, socketsBefore, "end: page opened no new socket");
    assert.equal(sent(snap, "reply.playback", (m) => ["started", "ended"].includes(m.state) && m.at > (snap.ws_sent.at(-1)?.at || Infinity)).length, 0,
      "end: no late playback receipts");
    assert.equal(snap.inputDisabled, true, "end: input stays disabled");
    assert.equal(snap.stateText, "已结束", "end: state stays ended");
    assert.equal(snap.errors.length, 0, "end: no page errors");
    assert.equal(snap.dialogs, 0, "end: no dialogs");
    assert.equal(snap.micRequests, 0, "end: no mic request");
    return {
      case: "t052-end", run, first, sessionId,
      synthBefore, synthAfter: stats.synth.length,
      connectionsBefore, connectionsAfter: stats.connections,
      sources: snap.audio.sources, errors: snap.errors,
      captions: snap.dom, micRequests: snap.micRequests, dialogs: snap.dialogs,
    };
  } finally {
    await stopServer(server, serverTmp);
  }
}

const runners = {
  t051: runT051,
  "t052-mute": runT052Mute,
  "t052-quiet": runT052Quiet,
  "t052-end": runT052End,
};

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-t051-t052-browser-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-extensions", "--disable-background-timer-throttling",
  "--autoplay-policy=document-user-activation-required",
  "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
try {
  const debugPort = await waitFor(async () => {
    try {
      return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0];
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }, "DevTools", 15000);
  const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
  cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + observePage + ")()" });
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  for (const name of cases) {
    for (let run = 1; run <= runs; run += 1) {
      try {
        const evidence = await runners[name](run);
        results.push({ case: name, run, ok: true, evidence });
        console.log(`${name} run ${run}/${runs}: ok`);
      } catch (error) {
        let debug = null;
        try { debug = await currentSnapshot(); } catch (debugError) { debug = String(debugError); }
        results.push({ case: name, run, ok: false, error: String(error && error.stack || error), debug });
        console.log(`${name} run ${run}/${runs}: FAIL ${error.message}`);
      }
    }
  }
} catch (error) {
  fatal = String(error && error.stack || error);
} finally {
  try { cdp?.close(); } catch (error) { /* ignore */ }
  try { browser.kill(); } catch (error) { /* ignore */ }
}
const failed = results.filter((r) => !r.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  cases, runs, total: results.length, passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ total: summary.total, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== cases.length * runs) process.exit(1);
