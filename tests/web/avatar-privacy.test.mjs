import assert from "node:assert/strict";
import test from "node:test";
import { closeRemoteSession, createUserClient } from "../../web/avatar-preview/user-ui.mjs";

const session = { session_id: "current", features: { session_close: true, archive_close: true } };

function backend(enabled, { deletion = 204, archive = 204 } = {}) {
  const calls = [];
  async function request(path, options) {
    calls.push([options.method ?? "GET", path, options.body]);
    if (path === "/api/archives/consent") {
      if (enabled instanceof Error) throw enabled;
      return { ok: true, json: async () => ({ enabled }) };
    }
    return { status: options.method === "DELETE" ? deletion : archive };
  }
  return { calls, request };
}

const close = ["DELETE", "/api/session/current", undefined];
const consent = ["GET", "/api/archives/consent", undefined];
const finish = ["POST", "/api/archives/current/close", undefined];

test("explicit end sends only the active session ID and closes an opted-in archive", async () => {
  const api = backend(true);
  assert.equal(await closeRemoteSession(session, api.request), "对话已结束。");
  assert.deepEqual(api.calls, [close, consent, finish]);
});

test("disabled or unknown consent never triggers archive writes or prevents session close", async () => {
  for (const enabled of [false, "false", null, new Error("offline")]) {
    const api = backend(enabled);
    const result = await closeRemoteSession(session, api.request);
    assert.deepEqual(api.calls, [close, consent]);
    if (enabled === false) assert.equal(result, "对话已结束。");
    else assert.match(result, /服务端关闭未确认/);
  }
});

test("close errors are visible and independently handled, including consent revoked mid-close", async () => {
  for (const failure of [{ deletion: 403 }, { archive: 500 }]) {
    const api = backend(true, failure);
    assert.match(await closeRemoteSession(session, api.request), /服务端关闭未确认/);
    assert.deepEqual(api.calls, [close, consent, finish]);
  }
  const revoked = backend(true, { archive: 404 });
  assert.equal(await closeRemoteSession(session, revoked.request), "对话已结束。");
});

test("no close APIs means local end only, with no network probes", async () => {
  const api = backend(true);
  assert.match(await closeRemoteSession({ session_id: "s", features: {} }, api.request), /已在本页结束/);
  assert.deepEqual(api.calls, []);
});

test("current transcript is transient, cleared on session replacement and ended only once", async (t) => {
  const nodes = new Map();
  function element() {
    return {
      dataset: {}, children: [], parentElement: {}, focus() {},
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      addEventListener(name, fn) { this[name] = fn; },
    };
  }
  const document = {
    body: element(), createElement: element,
    querySelector(id) {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
  };
  const reads = [];
  for (const key of ["document", "localStorage", "sessionStorage"]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get() {
        if (key === "document") return document;
        reads.push(key);
        throw new Error("storage blocked");
      },
    });
  }
  let ends = 0;
  const client = createUserClient({ onEnd() { ends++; } });
  const list = nodes.get("#user-current-messages");
  const entry = { type: "transcript", input_id: "1", text: "虚构的测试内容", is_final: true };
  client.begin({ session_id: "s1", features: {} });
  client.observe(entry, "handle");
  assert.equal(list.children.length, 1);
  client.begin({ session_id: "s2", features: {} });
  assert.equal(list.children.length, 0);
  client.observe(entry, "handle");
  client.view({ replyProgress: { turn: "t", current: 1, caption: "测试回复" } });
  assert.equal(list.children.length, 2);
  const button = nodes.get("#end-session");
  await Promise.all([button.click(), button.click()]);
  client.observe({ ...entry, input_id: "late" }, "handle");
  assert.equal(ends, 1);
  assert.equal(list.children.length, 0);
  assert.deepEqual(reads, []);
  assert.equal(nodes.get("#restart-session").disabled, false);
});
