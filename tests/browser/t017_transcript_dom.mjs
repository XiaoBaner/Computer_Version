// T017 real-browser check: production v4 page in headless Chrome/Edge via CDP.
// The real Flask app + WebSocket transport + ASR stream segmentation are used;
// only the ASR model is a deterministic fixture. Audio frames are fed through
// the page's real WebSocket so the DOM renders the server's transcript events.
//
// Usage: node tests/browser/t017_transcript_dom.mjs [--runs=10] [--root=<dir>] [--out=<file>] [--chrome=<path>]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
const runs = Number(args.runs || 10);
const root = resolve(args.root || join(here, "..", ".."));
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "t017_server.py")), "缺少 t017_server.py");

const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "t017_server.py")], {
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

async function waitFor(check, label, timeout = 12000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await check();
    if (value) return value;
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
        }, 8000);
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
  const original = window.WebSocket;
  window.__t017 = { messages: [], sent: [], socket: null };
  window.WebSocket = class extends original {
    constructor(...args) {
      super(...args);
      window.__t017.socket = this;
      this.addEventListener("message", ({ data }) => {
        try {
          window.__t017.messages.push(JSON.parse(data));
        } catch (error) { /* ignore non-JSON */ }
      });
    }
    send(payload) {
      try {
        window.__t017.sent.push(JSON.parse(payload));
      } catch (error) { /* ignore non-JSON */ }
      return super.send(payload);
    }
  };
  window.__t017Dom = () => {
    const prev = document.getElementById("flow-prev");
    const state = document.getElementById("state-text");
    return {
      prev: prev ? prev.textContent : null,
      draft: !!(prev && prev.classList.contains("draft")),
      state: state ? state.textContent : null,
    };
  };
  window.__t017SendAudio = (seq, tMs, voiced = true) => {
    const holder = window.__t017;
    const ready = holder.sent.find((message) => message.type === "session.ready");
    if (!ready || !holder.socket || holder.socket.readyState !== 1) return false;
    if (!holder.silence) holder.silence = btoa(String.fromCharCode(...new Uint8Array(640)));
    if (!holder.voiced) {
      const frame = new Uint8Array(640);
      for (let index = 0; index < frame.length; index += 2) frame[index + 1] = 0x10;
      holder.voiced = btoa(String.fromCharCode(...frame));
    }
    holder.socket.send(JSON.stringify({
      v: 1, type: "input.audio", session_id: ready.session_id,
      seq, t_ms: tMs, sample_rate: 16000, codec: "pcm_s16le",
      data: voiced ? holder.voiced : holder.silence,
    }));
    return true;
  };
}

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-t017-browser-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-extensions", "--disable-background-timer-throttling", "--window-size=1280,900",
  "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

let cdp;
const results = [];
let failure = null;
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
  const version = await cdp.call("Browser.getVersion");

  const evaluate = async (expression) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  const dom = () => evaluate("window.__t017Dom()");
  const sendAudio = (seq, tMs, voiced = true) => evaluate(`window.__t017SendAudio(${seq}, ${tMs}, ${voiced})`);
  const messageLog = () => evaluate("window.__t017.messages");

  for (let run = 1; run <= runs; run += 1) {
    await cdp.call("Page.navigate", { url: origin + "/" });
    await waitFor(() => evaluate("!!(window.__t017 && window.__t017.sent.some((m) => m.type === 'session.ready'))"), "session.ready");
    await waitFor(async () => (await evaluate("!!document.getElementById('flow-prev') && document.getElementById('state-text')?.textContent !== '连接中…'")), "page ready");
    await sleep(150);

    const steps = [];
    assert.equal(await sendAudio(0, 0), true, `run ${run}: first frame sent`);
    const draft = await waitFor(async () => {
      const view = await dom();
      return view.prev === "你：今天的风" && view.draft === true && view.state === "识别中" ? view : null;
    }, `run ${run}: partial draft`);
    steps.push({ step: "partial", ...draft });

    assert.equal(await sendAudio(1, 20), true, `run ${run}: second frame sent`);
    assert.equal(await sendAudio(2, 40), true, `run ${run}: third frame sent`);
    const final = await waitFor(async () => {
      const view = await dom();
      return view.prev === "你：今天的风很大" && view.draft === false ? view : null;
    }, `run ${run}: final replaces draft`, 8000);
    steps.push({ step: "final", ...final });

    assert.equal(await sendAudio(3, 60), true, `run ${run}: fourth frame sent`);
    const otherDraft = await waitFor(async () => {
      const view = await dom();
      return view.prev === "你：今天的风很大\n另一路" && view.draft === true && view.state === "识别中" ? view : null;
    }, `run ${run}: second route draft`, 8000);
    steps.push({ step: "other-draft", ...otherDraft });

    assert.equal(await sendAudio(5, 100, false), true, `run ${run}: gap frame sent`);
    const cancelled = await waitFor(async () => {
      const view = await dom();
      return view.draft === false && view.prev === "你：今天的风很大" ? view : null;
    }, `run ${run}: cancelled draft cleared`, 8000);
    steps.push({ step: "cancelled", ...cancelled });

    const messages = await messageLog();
    const transcripts = messages.filter((message) => message.type === "transcript");
    const finals = transcripts.filter((message) => message.is_final && message.text === "今天的风很大");
    const snapshots = steps.map((item) => item.prev);
    assert.equal(snapshots.some((text) => String(text).includes("true")), false, `run ${run}: never 你：true`);
    assert.equal(finals.length, 1, `run ${run}: one final for the utterance`);
    assert.equal(transcripts.some((message) => message.text === "true"), false, `run ${run}: no boolean transcript`);
    assert.equal(draft.prev, "你：今天的风", `run ${run}: draft shows original text`);
    assert.equal(final.prev, "你：今天的风很大", `run ${run}: final shows original text`);
    assert.equal(cancelled.prev, "你：今天的风很大", `run ${run}: cancelled draft removed, final retained`);
    results.push({
      run, pass: true, steps,
      finalCount: finals.length,
      transcriptEvents: transcripts.map((message) => ({
        input_id: message.input_id, text: message.text, is_final: message.is_final,
      })),
    });
  }
  console.log(JSON.stringify({
    case: "T017", level: "BROWSER", browser: version.product, protocolVersion: version.protocolVersion,
    root, origin, runs, passed: results.length, results,
  }, null, 2));
  if (args.out) {
    await mkdir(dirname(resolve(args.out)), { recursive: true });
    await writeFile(args.out, JSON.stringify({
      case: "T017", level: "BROWSER", browser: version.product, protocolVersion: version.protocolVersion,
      root, runs, passed: results.length, results,
    }, null, 2));
  }
} catch (error) {
  failure = error;
  try {
    const state = await cdp.call("Runtime.evaluate", {
      expression: "JSON.stringify({dom: window.__t017Dom ? window.__t017Dom() : null, messages: (window.__t017?.messages || []).slice(-12), sent: (window.__t017?.sent || []).slice(-8)})",
      returnByValue: true,
    });
    console.error("page state: " + state.result.value);
  } catch (probeError) { /* ignore */ }
  console.error("T017 FAILED after " + results.length + " passed runs: " + (error && error.stack || error));
  console.error("server stderr tail:\n" + serverErr.slice(-2000));
  process.exitCode = 1;
} finally {
  try { cdp?.close(); } catch (error) { /* ignore */ }
  try { browser.kill(); } catch (error) { /* ignore */ }
  try { server.kill(); } catch (error) { /* ignore */ }
  await sleep(300);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
if (failure) process.exit(1);
