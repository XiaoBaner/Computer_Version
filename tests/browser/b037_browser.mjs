// B037 real-browser leg: A016 file gate/pickFile with real createImageBitmap
// decoding in headless Chrome, and A018 photo-entry preflight click/retry/
// timeout flow against the real bindPhotoUpload + photoModelStatus modules.
//
// The harness page is served from a local stdlib HTTP server and loads the
// production ES modules directly. /ready responses are deterministically
// injected in-page (recorded in fetchSpy) to exercise every error enum.
//
// Usage: node tests/browser/b037_browser.mjs [--root=<dir>] [--out=<file>]
//          [--runtime=<dir>] [--chrome=<path>]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  VALID_JPEG, VALID_PNG, VALID_WEBP, ANIMATED_WEBP, ANIMATED_PNG,
  makePaddedPng, makeCorruptBodyPng,
} from "../web/b037-fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const root = resolve(args.root || join(here, "..", ".."));
const runtimeRoot = resolve(args.runtime || join(tmpdir(), "psyche-b037-runtime"));
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));
assert.ok(chrome && existsSync(chrome), "need local Chrome/Edge");
assert.ok(existsSync(join(root, "tests", "browser", "b037_server.py")), "missing b037_server.py");
assert.ok(existsSync(join(root, "web", "avatar-preview", "v4", "photo-upload.mjs")), "missing product module");

async function waitFor(check, label, timeout = 12000, interval = 25) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = String((error && error.message) || error); }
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

const A016_CASES = [
  { label: "valid-jpeg", sample: "valid.jpg", name: "photo.jpg", type: "image/jpeg", ok: true },
  { label: "valid-png", sample: "valid.png", name: "photo.png", type: "image/png", ok: true },
  { label: "valid-webp", sample: "valid.webp", name: "photo.webp", type: "image/webp", ok: true },
  { label: "8mib-valid", sample: "big.png", name: "big.png", type: "image/png", ok: true, note: /160×160/ },
  { label: "8mib-plus-1", sample: "big_over.png", name: "big.png", type: "image/png", ok: false, code: "size_over_limit" },
  { label: "empty-0b", empty: true, name: "empty.jpg", type: "image/jpeg", ok: false, code: "empty_file" },
  { label: "invalid-jpeg", sample: "bad.jpg", name: "bad.jpg", type: "image/jpeg", ok: false, code: "invalid_encoding" },
  { label: "invalid-png", sample: "bad.png", name: "bad.png", type: "image/png", ok: false, code: "invalid_encoding" },
  { label: "invalid-webp", sample: "bad.webp", name: "bad.webp", type: "image/webp", ok: false, code: "invalid_encoding" },
  { label: "corrupt-body-decode", sample: "corrupt.png", name: "corrupt.png", type: "image/png", ok: false, code: "decode_failed" },
  { label: "disguised-text-jpg", sample: "text.bin", name: "photo.jpg", type: "image/jpeg", ok: false, code: "invalid_encoding" },
  { label: "disguised-gif-png", sample: "gif.bin", name: "fake.png", type: "image/png", ok: false, code: "invalid_encoding" },
  { label: "disguised-png-as-jpg", sample: "valid.png", name: "fake.jpg", type: "image/jpeg", ok: false, code: "type_mismatch" },
  { label: "animated-webp", sample: "anim.webp", name: "anim.webp", type: "image/webp", ok: false, code: "animated_not_allowed" },
  { label: "animated-png", sample: "anim.png", name: "anim.png", type: "image/png", ok: false, code: "animated_not_allowed" },
];
const totalPlanned = A016_CASES.length + 1;

await mkdir(runtimeRoot, { recursive: true });
const work = await mkdtemp(join(runtimeRoot, "b037-"));
const sampleDir = join(work, "samples");
const profile = join(work, "chrome-profile");
await mkdir(sampleDir, { recursive: true });
await mkdir(profile, { recursive: true });

const bigPng = makePaddedPng(VALID_PNG, 8 * 1024 * 1024);
const sampleFiles = {
  "valid.jpg": VALID_JPEG,
  "valid.png": VALID_PNG,
  "valid.webp": VALID_WEBP,
  "big.png": bigPng,
  "big_over.png": new Uint8Array([...bigPng, 0]),
  "bad.jpg": VALID_JPEG.slice(0, 40),
  "bad.png": VALID_PNG.slice(0, 30),
  "bad.webp": VALID_WEBP.slice(0, 20),
  "corrupt.png": makeCorruptBodyPng(VALID_PNG),
  "text.bin": new TextEncoder().encode("this is not an image, only disguised as .jpg"),
  "gif.bin": new TextEncoder().encode("GIF89a" + "\0".repeat(20)),
  "anim.webp": ANIMATED_WEBP,
  "anim.png": ANIMATED_PNG,
};
for (const [name, bytes] of Object.entries(sampleFiles)) {
  await writeFile(join(sampleDir, name), bytes);
}

const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b037_server.py"), "--samples", sampleDir], {
  cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
let serverErr = "";
server.stderr.on("data", (chunk) => { serverErr += String(chunk); });
const port = await new Promise((resolvePort, reject) => {
  let buffer = "";
  const timer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); reject(new Error(serverErr)); }, 15000);
  server.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    const match = buffer.match(/^PORT (\d+)$/m);
    if (match) { clearTimeout(timer); resolvePort(Number(match[1])); }
  });
  server.once("exit", (code) => { clearTimeout(timer); reject(new Error("b037 server exited " + code + "\n" + serverErr)); });
});
const origin = "http://127.0.0.1:" + port;

const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-gpu", "--disable-extensions", "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
  "--window-size=1280,720", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
let cdp = null;
let evaluate = null;
try {
  const debugPort = await waitFor(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevTools", 15000);
  const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
  cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  await cdp.call("Page.navigate", { url: origin + "/b037.html" });
  await waitFor(async () => evaluate("!!window.__b037Ready"), "b037 module harness ready", 12000);

  async function clickTrigger() {
    const info = await evaluate(`(() => {
      const el = document.getElementById('photo-trigger');
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, disabled: el.disabled };
    })()`);
    assert.ok(info.w > 0 && info.h > 0, "photo trigger must be visible");
    assert.equal(info.disabled, false, "photo trigger must be clickable");
    const common = { x: info.x, y: info.y, button: "left", clickCount: 1, pointerType: "mouse" };
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
    await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
  }
  async function getState() { return evaluate("window.__b037.state()"); }
  async function waitState(predicate, label, timeout = 6000) {
    return waitFor(async () => {
      const state = await getState();
      return predicate(state) ? state : null;
    }, label, timeout);
  }

  // ---------------------------------------------------------------- A016
  const a016Evidence = [];
  for (let index = 0; index < A016_CASES.length; index += 1) {
    const testCase = A016_CASES[index];
    try {
      await evaluate("window.__b037.closeWizard()");
      await evaluate("window.__b037.setPolicy('ready')");
      const payload = testCase.empty
        ? { empty: true, name: testCase.name, type: testCase.type }
        : { sample: testCase.sample, name: testCase.name, type: testCase.type };
      const picked = await evaluate(`window.__b037.pickSample(${JSON.stringify(payload)})`);
      assert.equal(picked.open, true, "wizard opened for " + testCase.label);
      if (testCase.ok) {
        assert.equal(picked.error, false, testCase.label + " should pass: " + JSON.stringify(picked));
        assert.equal(picked.code, null, testCase.label);
        assert.ok(picked.note.startsWith("已选择："), testCase.label + " note=" + picked.note);
        if (testCase.note) assert.match(picked.note, testCase.note);
        assert.equal(picked.startDisabled, true, "start needs consent after selection");
      } else {
        assert.equal(picked.error, true, testCase.label + " should fail: " + JSON.stringify(picked));
        assert.equal(picked.code, testCase.code, testCase.label + " note=" + picked.note);
        assert.ok(picked.note.length > 0, testCase.label + " shows a concrete error");
      }
      const evidence = { label: testCase.label, bytes: picked.bytes, error: picked.error, code: picked.code, note: picked.note };
      a016Evidence.push(evidence);
      results.push({ case: "A016", run: index + 1, variant: testCase.label, ok: true, evidence });
      console.log(`A016 ${index + 1}/${A016_CASES.length} ${testCase.label}: ok`);
    } catch (error) {
      results.push({ case: "A016", run: index + 1, variant: testCase.label, ok: false, error: String((error && error.stack) || error) });
      console.log(`A016 ${index + 1}/${A016_CASES.length} ${testCase.label}: FAIL ${error.message}`);
    }
  }
  await evaluate("window.__b037.closeWizard()");
  const a016State = await getState();
  assert.equal(a016State.calls.length, A016_CASES.length, "one same-origin /ready preflight per opened dialog");
  assert.ok(a016State.calls.every((c) => c.pathname === "/ready" && c.origin === a016State.origin));
  assert.equal(a016State.externalRequests.length, 0, "no cross-site requests during file gate");
  assert.ok(a016State.allRequests.every((r) => r.sameOrigin));
  assert.equal(a016State.applied, 0, "file gate never applies/saves an avatar");

  // ---------------------------------------------------------------- A018
  // Fresh page instance so preflight retry attempts start at 1.
  await cdp.call("Page.navigate", { url: origin + "/b037.html?a018=1" });
  await waitFor(async () => evaluate("location.search.includes('a018') && !!window.__b037Ready"), "b037 harness reloaded", 12000);
  const a018Evidence = {};
  try {
    const phases = [
      { n: 1, policy: "missing", reason: "missing_local_models", message: /缺失/, timeoutMs: null },
      { n: 2, policy: "mismatch", reason: "model_hash_mismatch", message: /哈希校验失败/, timeoutMs: null },
      { n: 3, policy: "corrupt_body", reason: "readiness_corrupt", message: /损坏|矛盾/, timeoutMs: null },
    ];
    for (const phase of phases) {
      await evaluate(`window.__b037.setPolicy(${JSON.stringify(phase.policy)})`);
      await clickTrigger();
      const state = await waitState((s) => s.notices.length >= phase.n, phase.policy + " notice");
      const notice = state.notices[phase.n - 1];
      assert.equal(state.trigger.disabled, false, phase.policy + ": entry must stay clickable for in-place retry");
      assert.equal(state.trigger.state, "unavailable");
      assert.equal(state.trigger.reason, phase.reason);
      assert.equal(state.trigger.ariaDisabled, null);
      assert.equal(state.dialogOpen, false, phase.policy + ": failed preflight must not allow generation");
      assert.equal(state.calls.length, phase.n);
      assert.equal(state.applied, 0);
      assert.equal(notice.kind, "photo-models-unavailable");
      assert.equal(notice.reason, phase.reason);
      assert.equal(notice.attempt, phase.n);
      assert.equal(notice.timeoutMs, phase.timeoutMs);
      assert.match(notice.message, phase.message);
      assert.ok(!/python\s+tools|setup_photo_fit\.py/.test(notice.message), "user-visible preflight message must not expose deployment commands");
      assert.ok(state.calls.every((c) => c.pathname === "/ready" && c.origin === state.origin));
      a018Evidence[phase.policy] = {
        reason: notice.reason, attempt: notice.attempt, triggerState: state.trigger.state,
        triggerDisabled: state.trigger.disabled, dialogOpen: state.dialogOpen, calls: state.calls.length,
        noticeKind: notice.kind, message: notice.message,
      };
      console.log(`A018 phase ${phase.n} ${phase.policy}: ok`);
    }

    // Timeout covers reading the response body; must finish <= 3s + 100ms scheduling tolerance.
    await evaluate("window.__b037.setPolicy('timeout_body')");
    await clickTrigger();
    const timeoutState = await waitState((s) => s.notices.length >= 4, "timeout notice", 6000);
    const timeoutNotice = timeoutState.notices[3];
    const elapsedMs = Math.round((timeoutNotice.at - timeoutState.lastClickAt) * 10) / 10;
    assert.equal(timeoutNotice.kind, "photo-models-unavailable");
    assert.equal(timeoutNotice.reason, "ready_timeout");
    assert.equal(timeoutNotice.timeoutMs, 3000);
    assert.equal(timeoutNotice.attempt, 4);
    assert.ok(elapsedMs <= 3100, "preflight timeout elapsed " + elapsedMs + "ms exceeds 3000+100ms tolerance");
    assert.ok(elapsedMs >= 2900, "preflight timeout did not actually wait: " + elapsedMs + "ms");
    assert.equal(timeoutState.dialogOpen, false, "timed out preflight must not allow generation");
    assert.equal(timeoutState.trigger.disabled, false, "timed out entry must stay clickable");
    assert.equal(timeoutState.trigger.reason, "ready_timeout");
    assert.equal(timeoutState.calls.length, 4);
    assert.equal(timeoutState.calls[3].aborted, true, "timed out fetch/body read must be aborted");
    a018Evidence.timeout = {
      reason: timeoutNotice.reason, timeoutMs: timeoutNotice.timeoutMs, elapsedMs,
      aborted: timeoutState.calls[3].aborted, triggerDisabled: timeoutState.trigger.disabled,
      dialogOpen: timeoutState.dialogOpen, attempt: timeoutNotice.attempt,
    };
    console.log(`A018 phase 4 timeout_body: ok (${elapsedMs}ms)`);

    // In-place retry with a real-ready payload restores the clickable generation path.
    await evaluate("window.__b037.setPolicy('ready')");
    await clickTrigger();
    const readyState = await waitState((s) => s.dialogOpen && s.modelsText.includes("已就绪") && s.calls.length >= 5, "ready dialog", 5000);
    assert.equal(readyState.trigger.disabled, false);
    assert.equal(readyState.trigger.state, "ready");
    assert.equal(readyState.trigger.reason, null);
    assert.equal(readyState.trigger.ariaDisabled, null);
    assert.equal(readyState.trigger.title, "");
    assert.equal(readyState.dialogOpen, true, "retry after failures opens generation wizard");
    assert.equal(readyState.dialogExists, true);
    assert.equal(readyState.modelsError, "false");
    assert.match(readyState.modelsText, /本地视觉模型已就绪/);
    assert.equal(readyState.calls.length, 5, "attempts are in-place retries, one same-origin preflight each");
    assert.equal(readyState.notices.length, 4, "success does not emit failure notice");
    assert.equal(readyState.applied, 0, "preflight alone never applies an avatar");
    assert.ok(readyState.calls.every((c) => c.pathname === "/ready" && c.origin === readyState.origin));
    const picked = await evaluate(`window.__b037.pickSample(${JSON.stringify({ sample: "valid.png", name: "ok.png", type: "image/png" })})`);
    assert.equal(picked.error, false, "generation input ready after recovery: " + JSON.stringify(picked));
    assert.equal(picked.startDisabled, true, "consent still required before generation");
    const consent = await evaluate("window.__b037.acceptConsent()");
    assert.equal(consent.open, true);
    assert.equal(consent.startDisabled, false, "generation action becomes available after recovery");
    const finalState = await getState();
    assert.equal(finalState.externalRequests.length, 0, "no external model/CDN fallback requests");
    assert.equal(finalState.allRequests.filter((r) => !r.sameOrigin).length, 0);
    const resources = await evaluate("performance.getEntriesByType('resource').map((e) => e.name)");
    assert.ok(resources.length > 0, "module resources were loaded");
    assert.ok(resources.every((url) => { try { return new URL(url).origin === origin; } catch (error) { return false; } }),
      "all loaded page resources stay same-origin: " + JSON.stringify(resources));
    assert.ok(finalState.calls.length === 5);
    assert.deepEqual(finalState.notices.map((n) => n.attempt), [1, 2, 3, 4]);
    a018Evidence.ready = {
      triggerState: readyState.trigger.state, triggerDisabled: readyState.trigger.disabled,
      dialogOpen: readyState.dialogOpen, modelsText: readyState.modelsText, calls: readyState.calls.length,
      notices: finalState.notices.length, externalRequests: finalState.externalRequests.length,
      resourceCount: resources.length, resourceOrigins: [...new Set(resources.map((u) => new URL(u).origin))],
      pickedNote: picked.note, startDisabledBeforeConsent: picked.startDisabled,
      startDisabledAfterConsent: consent.startDisabled, attempts: finalState.notices.map((n) => n.attempt),
      urls: finalState.calls.map((c) => c.url),
    };
    await evaluate("window.__b037.closeWizard()");
    results.push({ case: "A018", run: 1, variant: "preflight five-phase click/retry/timeout", ok: true, evidence: a018Evidence });
    console.log("A018 run 1/1: ok");
  } catch (error) {
    results.push({ case: "A018", run: 1, variant: "preflight five-phase click/retry/timeout", ok: false, error: String((error && error.stack) || error), evidence: a018Evidence });
    console.log("A018 run 1/1: FAIL " + error.message);
  }
} catch (error) {
  fatal = String((error && error.stack) || error);
} finally {
  try { cdp?.close(); } catch (error) {}
  try { browser.kill(); } catch (error) {}
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
  try { server.kill(); } catch (error) {}
  try { spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
  await sleep(250);
  await rm(work, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  harness: { page: "tests/browser/b037_page.html", server: "tests/browser/b037_server.py", chrome, python },
  totalPlanned, total: results.length,
  passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ total: summary.total, planned: totalPlanned, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== totalPlanned) process.exit(1);
