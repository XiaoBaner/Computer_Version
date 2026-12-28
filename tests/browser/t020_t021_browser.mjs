// T020/T021 real-browser checks: production v4 page in headless Chrome/Edge via CDP.
// Real Flask app + WebSocket transport + live-session + real audio player/worklet
// are used; only the dialogue model and TTS model are deterministic fixtures.
//
// Usage: node tests/browser/t020_t021_browser.mjs [--case=both|t020|t021] [--runs=10]
//          [--root=<dir>] [--out=<file>] [--chrome=<path>]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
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
const cases = which === "both" ? ["t020", "t021"] : [which];
const root = resolve(args.root || join(here, "..", ".."));
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const SENTENCES = ["今天确实很辛苦。", "总算能休息一会儿了。", "你想先从哪儿说起？"];
const SECOND = "嗯，我在这儿。";

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "t020_t021_server.py")), "缺少 t020_t021_server.py");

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
        }, 10000);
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

function observePage() {
  const R = window.__t02 = { ws: { messages: [], sent: [], sockets: 0 }, draws: [], errors: [], views: [] };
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
        if (R.draws.length > 4000) R.draws.splice(0, 1000);
      }
    } catch (error) { /* ignore */ }
    return out;
  };
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { R.errors.push("rejection: " + String(event.reason)); });
}

let cdp;
let evaluate;

async function launchPage(browser) {
  await cdp.call("Page.navigate", { url: "about:blank" });
  // about:blank has no target-created context; navigate to the fixture origin next.
}

async function runCase(mode, run) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "t020_t021_server.py"), mode], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); });
  const serverTimer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); }, 20000);
  const port = await new Promise((resolvePort, reject) => {
    let buffer = "";
    server.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const match = buffer.match(/^PORT (\d+)$/m);
      if (match) resolvePort(Number(match[1]));
    });
    server.once("exit", (code) => reject(new Error("fixture server exited " + code + "\n" + serverErr)));
  });
  clearTimeout(serverTimer);
  const origin = "http://127.0.0.1:" + port;
  try {
    await cdp.call("Page.navigate", { url: origin + "/" });
    await waitFor(() => evaluate("!!(window.__t02 && document.getElementById('flow-prev'))"), "page shell");
    // Wait for the greeting turn to finish before interacting.
    await waitFor(() => evaluate(`(() => {
      const R = window.__t02;
      const ready = R.ws.messages.some((x) => x.m.type === 'turn.state' && x.m.state === 'ready');
      const shown = R.ws.sent.some((x) => x.m.type === 'reply.playback' && x.m.state === 'shown');
      return ready && shown;
    })()`), "greeting complete");
    await waitFor(() => evaluate("!!(window.__psycheAvatar && !document.getElementById('v4-speak').disabled)"), "dock ready");
    // Record avatar pose (mouth / expression / playback) every time the page pushes a view.
    const patched = await evaluate(`(() => {
      const av = window.__psycheAvatar;
      if (!av || av.__t02patched) return false;
      av.__t02patched = true;
      const orig = av.setView;
      av.setView = function (view) {
        try {
          if (view) window.__t02.views.push({
            at: performance.now(), mouth: view.mouth, mouthLevel: view.mouthLevel,
            jawLevel: view.jawLevel, expression: view.expression, state: view.state,
            playback: view.playback, notice: view.notice,
            status: view.replyProgress && view.replyProgress.status,
            turn: view.replyProgress && view.replyProgress.turn,
            lines: view.replyProgress && Array.isArray(view.replyProgress.lines)
              ? view.replyProgress.lines.map((line) => ({ text: line.text, status: line.status })) : null,
          });
        } catch (error) { /* ignore */ }
        return orig.call(this, view);
      };
      return true;
    })()`);
    assert.equal(patched, true, "avatar hook installed");

    // Click the real speak button with a user gesture -> audio_output=true.
    await evaluate("document.getElementById('v4-speak').click()", true);
    await waitFor(() => evaluate("window.__t02.ws.sent.some((x) => x.m.type === 'session.ready' && x.m.audio_output === true)"), "voice enabled");
    await waitFor(() => evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'true'"), "speak label on");

    // Submit the first message via the real dock form.
    const submit = async (text) => evaluate(`(() => {
      const input = document.getElementById('v4-input');
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
      setter.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('dock').requestSubmit();
      return true;
    })()`);
    await submit(mode === "t020" ? "今天忙了一整天。" : "今天真的有点累。");

    const textMessages = () => evaluate(`window.__t02.ws.messages.filter((x) => x.m.type === 'reply.text').map((x) => ({ at: x.at, ...x.m }))`);
    const sentMessages = () => evaluate(`window.__t02.ws.sent.map((x) => ({ at: x.at, ...x.m }))`);
    const targetTurn = await waitFor(async () => {
      const list = await textMessages();
      const first = list.find((m) => m.text === SENTENCES[0]);
      return first ? first.turn_id : null;
    }, "target turn");
    const sentenceIds = await waitFor(async () => {
      const list = (await textMessages()).filter((m) => m.turn_id === targetTurn);
      if (list.length < 3) return null;
      const ordered = SENTENCES.map((text) => list.find((m) => m.text === text));
      if (ordered.some((m) => !m)) return null;
      return ordered.map((m) => m.sentence_id);
    }, "three reply.text sentences");

    let evidence;
    if (mode === "t020") {
      await waitFor(async () => {
        const sent = (await sentMessages()).filter((m) => m.type === "reply.playback" && m.turn_id === targetTurn && m.state === "shown");
        return sentenceIds.every((id) => sent.some((m) => m.sentence_id === id));
      }, "three shown receipts");
      await waitFor(async () => {
        const ready = await evaluate(`window.__t02.ws.messages.some((x) => x.m.type === 'turn.state' && x.m.state === 'ready' && x.m.turn_id === ${JSON.stringify(targetTurn)})`);
        const dom = await evaluate("document.getElementById('flow-current').textContent");
        return ready && dom === SENTENCES.join("");
      }, "turn ready and all three visible");
      await sleep(80);
      const snapshot = await evaluate(`(() => {
        const view = window.__t02.views.slice().reverse().find((v) => v.lines && v.lines.length === 3);
        const snap = window.__psycheTelemetry.snapshot();
        return {
          dom: document.getElementById('flow-current').textContent,
          meta: document.getElementById('flow-meta').textContent,
          inputDisabled: document.getElementById('v4-input').disabled,
          sendDisabled: document.getElementById('v4-send').disabled,
          lastLinesView: view || null,
          turn: snap.turns.find((t) => t.turnId === ${JSON.stringify(targetTurn)}) || null,
          sentences: snap.sentences.filter((s) => s.turnId === ${JSON.stringify(targetTurn)}),
          conversation: window.__psycheConversation(),
          draws: window.__t02.draws,
          text: window.__t02.ws.messages.filter((x) => x.m.type === 'reply.text' && x.m.turn_id === ${JSON.stringify(targetTurn)}).map((x) => ({ at: x.at, sentence_id: x.m.sentence_id, text: x.m.text, voice_style: x.m.voice_style })),
          audio: window.__t02.ws.messages.filter((x) => x.m.type === 'reply.audio' && x.m.turn_id === ${JSON.stringify(targetTurn)}).map((x) => ({ at: x.at, sentence_id: x.m.sentence_id, seq: x.m.seq, is_last: x.m.is_last, bytes: x.m.data ? x.m.data.length : 0 })),
          sent: window.__t02.ws.sent.filter((x) => x.m.type === 'reply.playback' && x.m.turn_id === ${JSON.stringify(targetTurn)}).map((x) => ({ at: x.at, ...x.m })),
          errors: window.__t02.errors.slice(),
        };
      })()`);

      assert.deepEqual(snapshot.text.filter((m) => m.text).map((m) => m.text), SENTENCES, "three sentences delivered in order");
      assert.equal(snapshot.dom, SENTENCES.join(""), "DOM shows all three sentences");
      for (const sentence of SENTENCES) {
        assert.equal(snapshot.dom.split(sentence).length - 1, 1, "each sentence visible once: " + sentence);
      }
      assert.ok(snapshot.lastLinesView, "replyProgress lines captured");
      assert.deepEqual(snapshot.lastLinesView.lines.map((l) => l.text), SENTENCES, "lines in order");
      assert.deepEqual(snapshot.lastLinesView.lines.map((l) => l.status), ["failed", "failed", "failed"], "all three lines are text-terminal failed");
      assert.match(snapshot.meta, /仅字幕/, "meta marks text-only");
      assert.deepEqual(snapshot.audio, [], "no audio frames for failed turn");
      assert.equal(snapshot.sent.filter((m) => m.state === "started").length, 0, "nothing started playing");
      assert.equal(snapshot.sent.filter((m) => m.state === "ended").length, 0, "nothing ended playing");
      for (const id of sentenceIds) {
        const receipts = snapshot.sent.filter((m) => m.sentence_id === id);
        assert.equal(receipts.length, 1, "one receipt per sentence");
        assert.equal(receipts[0].state, "shown", "receipt is shown");
        // Receipt must not be sent before the sentence has been drawn to the caption.
        const text = SENTENCES[sentenceIds.indexOf(id)];
        const firstDraw = snapshot.draws.find((d) => d.text.includes(text));
        assert.ok(firstDraw, "sentence drawn before receipt: " + text);
        assert.ok(firstDraw.at <= receipts[0].at, `draw@${firstDraw.at} <= receipt@${receipts[0].at} for ${text}`);
      }
      assert.equal(snapshot.turn.errorCode, "TTS_UNAVAILABLE", "telemetry records the TTS error");
      assert.ok((snapshot.turn.audioFrames || 0) === 0, "telemetry audioFrames is 0");
      assert.equal(snapshot.turn.firstAudioAt ?? null, null, "telemetry has no firstAudioAt");
      assert.equal(snapshot.sentences.length, 3, "three sentence records");
      for (const sentence of snapshot.sentences) {
        assert.deepEqual(sentence.counts, { shown: 1 }, "telemetry counts only shown once");
        assert.equal(sentence.started, null, "telemetry never started");
        assert.equal(sentence.ended, null, "telemetry never ended");
        assert.notEqual(sentence.missing.shown, "not_received", "telemetry has shown time");
      }
      // Immediately usable input: send a second message right away.
      assert.equal(snapshot.inputDisabled, false, "input enabled after captions");
      assert.equal(snapshot.sendDisabled, false, "send enabled after captions");
      await submit("那我先歇一会儿。");
      const secondTurn = await waitFor(async () => {
        const list = await textMessages();
        const found = list.find((m) => m.text === SECOND && m.turn_id !== targetTurn);
        return found ? found.turn_id : null;
      }, "second turn accepted");
      await waitFor(async () => {
        const sent = await sentMessages();
        const secondIds = (await textMessages()).filter((m) => m.turn_id === secondTurn).map((m) => m.sentence_id);
        return secondIds.length > 0 && secondIds.every((id) => sent.some((m) => m.type === "reply.playback" && m.turn_id === secondTurn && m.sentence_id === id && ["shown", "ended"].includes(m.state)));
      }, "second turn delivered");
      const second = await evaluate(`(() => {
        const snap = window.__psycheTelemetry.snapshot();
        return {
          text: window.__t02.ws.messages.filter((x) => x.m.type === 'reply.text' && x.m.turn_id === ${JSON.stringify("")}).length,
          conversation: window.__psycheConversation(),
          inputDisabled: document.getElementById('v4-input').disabled,
          inputValue: document.getElementById('v4-input').value,
          secondTurn: ${JSON.stringify(secondTurn)},
          secondText: window.__t02.ws.messages.filter((x) => x.m.type === 'reply.text' && x.m.turn_id === ${JSON.stringify(secondTurn)}).map((x) => x.m.text),
          secondTurns: snap.turns.filter((t) => t.turnId === ${JSON.stringify(secondTurn)}),
        };
      })()`);
      assert.deepEqual(second.secondText, [SECOND], "second turn answered");
      assert.equal(second.inputDisabled, false, "input still enabled");
      assert.deepEqual(snapshot.errors, [], "no page errors");
      evidence = {
        mode, targetTurn, sentenceIds,
        ...snapshot,
        draws: snapshot.draws.slice(-40),
        secondTurn: second.secondTurn, secondText: second.secondText,
        secondConversation: second.conversation,
      };
    } else {
      // T021: sentence 1 plays fully; sentence 2 fails mid-synthesis; late PCM for
      // sentence 3 is injected over the real socket after the TTS_UNAVAILABLE error.
      await waitFor(async () => {
        const sent = await sentMessages();
        const messages = await evaluate("window.__t02.ws.messages.map((x) => ({ at: x.at, ...x.m }))");
        const ready = messages.some((m) => m.type === "turn.state" && m.state === "ready" && m.turn_id === targetTurn);
        const error = messages.some((m) => m.type === "session.error" && m.code === "TTS_UNAVAILABLE" && m.turn_id === targetTurn);
        const late = messages.some((m) => m.type === "reply.audio" && m.turn_id === targetTurn && m.sentence_id === sentenceIds[2]);
        const ended0 = sent.some((m) => m.type === "reply.playback" && m.turn_id === targetTurn && m.sentence_id === sentenceIds[0] && m.state === "ended");
        const shownAll = sentenceIds.every((id) => sent.some((m) => m.type === "reply.playback" && m.turn_id === targetTurn && m.sentence_id === id && m.state === "shown") ||
          sent.some((m) => m.type === "reply.playback" && m.turn_id === targetTurn && m.sentence_id === id && m.state === "ended"));
        return ready && error && late && ended0 && shownAll;
      }, "old turn ended with late PCM");
      await sleep(160);
      const snapshot = await evaluate(`(() => {
        const messages = window.__t02.ws.messages.map((x) => ({ at: x.at, ...x.m }));
        const sent = window.__t02.ws.sent.filter((x) => x.m.type === 'reply.playback' && x.m.turn_id === ${JSON.stringify(targetTurn)}).map((x) => ({ at: x.at, ...x.m }));
        const snap = window.__psycheTelemetry.snapshot();
        const ready = messages.find((m) => m.type === 'turn.state' && m.state === 'ready' && m.turn_id === ${JSON.stringify(targetTurn)});
        const views = window.__t02.views;
        return {
          dom: document.getElementById('flow-current').textContent,
          meta: document.getElementById('flow-meta').textContent,
          lastLinesView: views.slice().reverse().find((v) => v.lines && v.lines.length === 3) || null,
          messages,
          sent,
          readyAt: ready ? ready.at : null,
          turn: snap.turns.find((t) => t.turnId === ${JSON.stringify(targetTurn)}) || null,
          sentences: snap.sentences.filter((s) => s.turnId === ${JSON.stringify(targetTurn)}),
          conversation: window.__psycheConversation(),
          views,
          errors: window.__t02.errors.slice(),
        };
      })()`);
      const audio = snapshot.messages.filter((m) => m.type === "reply.audio" && m.turn_id === targetTurn)
        .map((m) => ({ at: m.at, sentence_id: m.sentence_id, seq: m.seq, is_last: m.is_last, bytes: m.data ? m.data.length : 0 }));
      const started = snapshot.sent.filter((m) => m.state === "started");
      const ended = snapshot.sent.filter((m) => m.state === "ended");
      const shown = snapshot.sent.filter((m) => m.state === "shown");
      assert.deepEqual(snapshot.dom, SENTENCES.join(""), "DOM shows all three sentences");
      assert.ok(snapshot.lastLinesView, "replyProgress lines captured");
      assert.deepEqual(snapshot.lastLinesView.lines.map((l) => l.text), SENTENCES, "lines in order");
      assert.deepEqual(snapshot.lastLinesView.lines.map((l) => l.status), ["ended", "failed", "failed"], "sentence states: ended, failed, failed");
      assert.ok(audio.some((m) => m.sentence_id === sentenceIds[0]), "sentence 1 audio arrived");
      assert.ok(audio.some((m) => m.sentence_id === sentenceIds[1]), "sentence 2 partial audio arrived");
      assert.ok(audio.some((m) => m.sentence_id === sentenceIds[2]), "sentence 3 late PCM arrived");
      assert.equal(started.length, 1, "only sentence 1 ever started");
      assert.equal(started[0].sentence_id, sentenceIds[0], "started sentence is the first");
      assert.equal(ended.length, 1, "only sentence 1 ended");
      assert.equal(ended[0].sentence_id, sentenceIds[0], "ended sentence is the first");
      assert.ok(shown.some((m) => m.sentence_id === sentenceIds[1]), "sentence 2 shown as captions");
      assert.ok(shown.some((m) => m.sentence_id === sentenceIds[2]), "sentence 3 shown as captions");
      assert.equal(shown.some((m) => m.sentence_id === sentenceIds[0]), false, "sentence 1 ended, not shown");
      // Sentence 3 late PCM never owns a playback view or revives the old mouth.
      const s3Key = JSON.stringify([targetTurn, sentenceIds[2]]);
      assert.equal(snapshot.views.some((v) => v.playback === s3Key), false, "sentence 3 never becomes playback");
      const lateAt = audio.find((m) => m.sentence_id === sentenceIds[2]).at;
      const afterLate = snapshot.views.filter((v) => v.at > lateAt);
      assert.equal(afterLate.some((v) => v.playback === s3Key), false, "late PCM never becomes sentence 3 playback");
      const oldTurnAgain = snapshot.sent.filter((m) => m.at > lateAt && m.sentence_id === sentenceIds[2] && ["started", "ended"].includes(m.state));
      assert.deepEqual(oldTurnAgain, [], "late PCM never starts/ends sentence 3");
      const readyAtCheck = snapshot.readyAt;
      assert.equal(snapshot.views.some((v) => readyAtCheck && v.at > readyAtCheck && v.playback && String(v.playback).includes(targetTurn)), false,
        "old turn playback never revives after ready");
      // History has all three sentences once, in order.
      const assistant = snapshot.conversation.filter((c) => c.role === "assistant" && c.turnId === targetTurn).map((c) => c.text);
      assert.deepEqual(assistant, [SENTENCES.join("")], "history contains all three sentences once");
      assert.equal(snapshot.sentences.length, 3, "three sentence records");
      for (const [index, sentence] of snapshot.sentences.entries()) {
        const sid = sentence.sentenceId;
        if (sid === sentenceIds[0]) {
          assert.equal(sentence.counts.started, 1);
          assert.equal(sentence.counts.ended, 1);
        } else {
          assert.equal(sentence.counts.started ?? 0, 0, "later sentence never started");
          assert.equal(sentence.counts.ended ?? 0, 0, "later sentence never ended");
          assert.equal(sentence.counts.shown, 1, "later sentence shown once");
        }
      }
      // After old turn ready, old mouth must stay closed until the next turn opens it.
      const readyAt = snapshot.readyAt;
      assert.ok(readyAt > 0, "old turn ready time captured");
      // Explicitly toggle voice off, then on again for the next round.
      await evaluate("document.getElementById('v4-speak').click()", true);
      await waitFor(() => evaluate(`(() => { const list = window.__t02.ws.sent.filter((x) => x.m.type === 'session.ready'); return list.length > 0 && list[list.length - 1].m.audio_output === false; })()`), "voice off");
      await waitFor(() => evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'false'"), "speak label off");
      await sleep(120);
      const offViews = await evaluate(`window.__t02.views.filter((v) => v.at > ${readyAt} && v.playback).map((v) => v.playback)`);
      assert.deepEqual(offViews, [], "no playback while old turn ready / voice off");
      await evaluate("document.getElementById('v4-speak').click()", true);
      await waitFor(() => evaluate(`(() => { const list = window.__t02.ws.sent.filter((x) => x.m.type === 'session.ready'); return list.length > 0 && list[list.length - 1].m.audio_output === true; })()`), "voice on again");
      await waitFor(() => evaluate("document.getElementById('v4-speak').getAttribute('aria-pressed') === 'true'"), "speak label on again");
      await submit("今天还是有点累。");
      const secondTurn = await waitFor(async () => {
        const list = await textMessages();
        const found = list.find((m) => m.text === SECOND && m.turn_id !== targetTurn);
        return found ? found.turn_id : null;
      }, "second turn accepted");
      const secondSentenceId = await waitFor(async () => {
        const list = await textMessages();
        const found = list.find((m) => m.text === SECOND && m.turn_id === secondTurn);
        return found ? found.sentence_id : null;
      }, "second sentence id");
      await waitFor(async () => {
        const sent = await sentMessages();
        const startedSecond = sent.some((m) => m.type === "reply.playback" && m.turn_id === secondTurn && m.sentence_id === secondSentenceId && m.state === "started");
        const endedSecond = sent.some((m) => m.type === "reply.playback" && m.turn_id === secondTurn && m.sentence_id === secondSentenceId && m.state === "ended");
        const ready = await evaluate(`window.__t02.ws.messages.some((x) => x.m.type === 'turn.state' && x.m.state === 'ready' && x.m.turn_id === ${JSON.stringify(secondTurn)})`);
        const dom = await evaluate("document.getElementById('flow-current').textContent");
        return startedSecond && endedSecond && ready && dom === SECOND;
      }, "second turn played once and completed", 25000);
      await sleep(80);
      const second = await evaluate(`(() => {
        const snap = window.__psycheTelemetry.snapshot();
        const views = window.__t02.views;
        return {
          conversation: window.__psycheConversation(),
          turn: snap.turns.find((t) => t.turnId === ${JSON.stringify(secondTurn)}) || null,
          sentences: snap.sentences.filter((s) => s.turnId === ${JSON.stringify(secondTurn)}),
          sent: window.__t02.ws.sent.filter((x) => x.m.type === 'reply.playback' && x.m.turn_id === ${JSON.stringify(secondTurn)}).map((x) => ({ at: x.at, ...x.m })),
          audio: window.__t02.ws.messages.filter((x) => x.m.type === 'reply.audio' && x.m.turn_id === ${JSON.stringify(secondTurn)}).map((x) => ({ at: x.at, sentence_id: x.m.sentence_id, seq: x.m.seq, is_last: x.m.is_last, bytes: x.m.data ? x.m.data.length : 0 })),
          views: views.filter((v) => v.at > ${readyAt}),
          dom: document.getElementById('flow-current').textContent,
          inputDisabled: document.getElementById('v4-input').disabled,
          errors: window.__t02.errors.slice(),
          targetTurn: ${JSON.stringify(targetTurn)},
          sentenceIds: ${JSON.stringify(sentenceIds)},
        };
      })()`);
      const secondStarted = second.sent.filter((m) => m.state === "started");
      const secondEnded = second.sent.filter((m) => m.state === "ended");
      assert.equal(secondStarted.length, 1, "second turn sound started exactly once");
      assert.equal(secondEnded.length, 1, "second turn sound ended exactly once");
      assert.equal(secondStarted[0].sentence_id, secondSentenceId);
      assert.ok(second.audio.some((m) => m.sentence_id === secondSentenceId), "second turn audio frames arrived");
      assert.equal(second.dom, SECOND, "second sentence visible");
      assert.equal(second.inputDisabled, false, "input enabled after second turn");
      // Mouth opened for the second turn's own playback and closed afterwards;
      // no view ever resurrects the old turn's playback.
      assert.equal(second.views.some((v) => v.playback && String(v.playback).includes(second.targetTurn)), false, "old turn playback never returns");
      const secondKey = JSON.stringify([secondTurn, secondSentenceId]);
      assert.ok(second.views.some((v) => v.playback === secondKey && ["slightly_open", "wide"].includes(v.mouth)),
        "mouth opens with the second turn's own playback");
      const lastMouth = second.views[second.views.length - 1].mouth;
      assert.equal(lastMouth, "closed", "mouth closes after second turn");
      assert.deepEqual(second.errors, [], "no page errors");
      evidence = {
        mode, targetTurn, sentenceIds, dom: snapshot.dom, meta: snapshot.meta,
        text: snapshot.messages.filter((m) => m.type === "reply.text" && m.turn_id === targetTurn),
        errorsSeen: snapshot.messages.filter((m) => m.type === "session.error"),
        audio, sent: snapshot.sent, readyAt, turn: snapshot.turn,
        sentences: snapshot.sentences,
        conversation: snapshot.conversation,
        lines: snapshot.lastLinesView,
        views: snapshot.views.filter((v) => v.playback || v.lines).slice(-60),
        secondTurn, secondSentenceId, secondSentenceText: SECOND,
        secondSent: second.sent, secondAudio: second.audio, secondTurnRecord: second.turn,
        secondSentences: second.sentences, secondConversation: second.conversation,
        secondViews: second.views.filter((v) => v.playback || v.lines || v.mouth !== "closed").slice(-60),
        secondDom: second.dom,
      };
    }
    return evidence;
  } finally {
    try { server.kill(); } catch (error) { /* ignore */ }
    await sleep(80);
    try { server.kill("SIGKILL"); } catch (error) { /* ignore */ }
  }
}

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-t020-browser-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-extensions", "--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required",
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
  for (const mode of cases) {
    for (let run = 1; run <= runs; run += 1) {
      try {
        const evidence = await runCase(mode, run);
        results.push({ case: mode, run, ok: true, evidence });
        console.log(`${mode} run ${run}/${runs}: ok`);
      } catch (error) {
        let debug = null;
        try {
          debug = await evaluate(`(() => { const R = window.__t02 || {}; return {
            messages: (R.ws ? R.ws.messages : []).map((x) => ({ at: Math.round(x.at), type: x.m.type, state: x.m.state, code: x.m.code, turn: x.m.turn_id, sentence: x.m.sentence_id, text: x.m.text, seq: x.m.seq, isLast: x.m.is_last })),
            sent: (R.ws ? R.ws.sent : []).map((x) => ({ at: Math.round(x.at), type: x.m.type, state: x.m.state, turn: x.m.turn_id, sentence: x.m.sentence_id, audio: x.m.audio_output })),
            views: (R.views || []).filter((v) => v.playback || v.lines || v.mouth !== 'closed').slice(-25).map((v) => ({ at: Math.round(v.at), mouth: v.mouth, playback: v.playback, state: v.state, status: v.status, lines: v.lines })),
            dom: document.getElementById('flow-current') ? document.getElementById('flow-current').textContent : null,
            meta: document.getElementById('flow-meta') ? document.getElementById('flow-meta').textContent : null,
            errors: R.errors || [],
            conversation: window.__psycheConversation ? window.__psycheConversation() : null,
          }; })()`);
        } catch (debugError) { debug = String(debugError); }
        results.push({ case: mode, run, ok: false, error: String(error && error.stack || error), debug });
        console.log(`${mode} run ${run}/${runs}: FAIL ${error.message}`);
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
