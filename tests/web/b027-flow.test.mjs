// B027 flow regressions: editor revision ownership, reconnect replay, expiry
// recovery inputs and cross-reconnect reply deduplication (real connection.mjs +
// live-session.mjs + user-ui.mjs with only the transport/socket faked).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnection } from "../../web/avatar-preview/connection.mjs";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { closeRemoteSession } from "../../web/avatar-preview/user-ui.mjs";

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    this.listeners = new Map();
    this.throwOnSend = false;
    FakeSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  open() { this.readyState = FakeSocket.OPEN; this.emit("open"); }
  server(payload) { this.emit("message", { data: JSON.stringify(payload) }); }
  send(raw) {
    if (this.throwOnSend) throw new Error("transport write failed");
    this.sent.push(JSON.parse(raw));
  }
  close() { this.readyState = FakeSocket.CLOSED; this.emit("close"); }
}

const CATALOG = {
  version: 1,
  common: { v: "one", type: "str", session_id: "str" },
  types: {
    scene: { enum: ["default"] },
    str: { type: "string" },
    bool: { type: "boolean" },
    int: { type: "integer", minimum: 0 },
    one: { const: 1 },
  },
  events: {
    "turn.state": { from: ["server"], required: { turn_id: "str", state: "str" }, optional: { reason: "str", input_id: "str" } },
    transcript: { from: ["server"], required: { text: "str", is_final: "bool" }, optional: { input_id: "str" } },
    "reply.text": { from: ["server"], required: { turn_id: "str", sentence_id: "str", text: "str" }, optional: { voice_style: "str" } },
    "reply.delta": { from: ["server"], required: { turn_id: "str", seq: "int", text: "str" }, optional: { is_final: "bool" } },
    "session.error": { from: ["server"], required: { code: "str", message: "str" }, optional: { retryable: "bool", input_id: "str" } },
    "turn.cancel": { from: ["server"], required: { turn_id: "str", reason: "str" }, optional: {} },
  },
};

function installBroccoli() {
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket;
  globalThis.location = new URL("http://127.0.0.1:8422/web/avatar-preview/v4/index.html");
  const bootstraps = [];
  globalThis.fetch = async (url, init = {}) => {
    bootstraps.push({ url, page: init.headers && init.headers["X-Page-ID"] });
    const sid = "S" + bootstraps.length;
    return {
      ok: true,
      async json() { return { v: 1, session_id: sid, ws_path: "/ws/session", scene_id: "default", features: { tts: false, memory: false } }; },
    };
  };
  return bootstraps;
}

function recorder() {
  const frames = [];
  return {
    frames,
    mount(_data, send) {
      return {
        ready() { send({ type: "session.ready", audio_output: false }); },
        emit(type, fields) { return send({ type, ...fields }); },
        applyEvent() {}, disconnect() {}, dispose() {},
      };
    },
  };
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test("submit rolls back the pending entry when the transport send throws", async (t) => {
  const bootstraps = installBroccoli();
  const rec = recorder();
  const statuses = [];
  const unconfirmed = [];
  const conn = createConnection({
    catalog: CATALOG, mount: rec.mount,
    onStatus(state, message) { statuses.push([state, message]); },
    onUnconfirmed(texts, entries) { unconfirmed.push([texts, entries]); },
  });
  t.after(() => conn.dispose());
  await conn.open();
  await tick();
  const s0 = FakeSocket.instances[0];
  s0.open();
  s0.throwOnSend = true;
  assert.equal(conn.submit("  没发出去的话  ", { scene_id: "default", object_id: "o1" }), false, "throwing transport reports failure");
  assert.equal(s0.sent.some((m) => m.type === "input.text"), false, "nothing reached the socket");
  s0.throwOnSend = false;
  s0.close();
  assert.equal(statuses.at(-1)[0], "offline");
  assert.equal(statuses.at(-1)[1], "连接中断，正在重连。", "offline message matches the reconnect prompt");
  await tick(380);
  const s1 = FakeSocket.instances[1];
  s1.open();
  s1.server({ v: 1, type: "turn.state", session_id: "S1", turn_id: "T0", state: "ready", reason: "reconnected" });
  assert.equal(s1.sent.some((m) => m.type === "input.text"), false, "a failed submit is not replayed later");
  assert.deepEqual(unconfirmed, [], "no unsent recovery is reported for a rolled-back submit");
});

test("reconnect replays pending text once, with the original input id and context, only after the server accepts the socket", async (t) => {
  installBroccoli();
  const rec = recorder();
  const conn = createConnection({ catalog: CATALOG, mount: rec.mount, onStatus() {} });
  t.after(() => conn.dispose());
  await conn.open();
  await tick();
  const s0 = FakeSocket.instances[0];
  s0.open();
  const meta = { scene_id: "default", discovered: ["room.tea", "desk.memo"], object_id: "room.cat", environment: "scene=default;music=off" };
  assert.equal(conn.submit("重连后要补发的原话", meta), true);
  const original = s0.sent.find((m) => m.type === "input.text");
  assert.ok(original && original.input_id, "first send carries an anonymous input id");
  s0.close();
  await tick(380);
  const s1 = FakeSocket.instances[1];
  assert.equal(s1, FakeSocket.instances[1]);
  s1.open();
  assert.equal(s1.sent.some((m) => m.type === "input.text"), false, "pending text waits for the server to accept the session");
  s1.server({ v: 1, type: "turn.state", session_id: "S1", turn_id: "T0", state: "ready", reason: "reconnected" });
  const replayed = s1.sent.filter((m) => m.type === "input.text");
  assert.equal(replayed.length, 1, "replayed exactly once");
  assert.equal(replayed[0].input_id, original.input_id, "original input id preserved");
  assert.deepEqual(
    { scene_id: replayed[0].scene_id, discovered: replayed[0].discovered, object_id: replayed[0].object_id, environment: replayed[0].environment },
    { scene_id: meta.scene_id, discovered: meta.discovered, object_id: meta.object_id, environment: meta.environment },
    "context snapshot preserved verbatim",
  );
  // A duplicate confirmation for the same input id must not create another replay.
  s1.server({ v: 1, type: "transcript", session_id: "S1", input_id: original.input_id, text: "重连后要补发的原话", is_final: true });
  s1.server({ v: 1, type: "transcript", session_id: "S1", input_id: original.input_id, text: "重连后要补发的原话", is_final: true });
  assert.equal(s1.sent.filter((m) => m.type === "input.text").length, 1, "duplicate confirmation does not resend");
});

test("SESSION_EXPIRED reports every pending entry and never replays them onto the next session", async (t) => {
  const bootstraps = installBroccoli();
  const rec = recorder();
  const unconfirmed = [];
  const conn = createConnection({
    catalog: CATALOG, mount: rec.mount, onStatus() {},
    onUnconfirmed(texts, entries) { unconfirmed.push({ texts, entries }); },
  });
  t.after(() => conn.dispose());
  await conn.open();
  await tick();
  const s0 = FakeSocket.instances[0];
  s0.open();
  assert.equal(conn.submit("第一条未确认", { scene_id: "default", object_id: "o1" }), true);
  assert.equal(conn.submit("第二条未确认", { scene_id: "default", environment: "e2" }), true);
  const first = s0.sent.filter((m) => m.type === "input.text");
  assert.equal(first.length, 2);
  s0.close();
  await tick(380);
  const s1 = FakeSocket.instances[1];
  s1.open();
  assert.equal(s1.sent.some((m) => m.type === "input.text"), false, "expired reconnect attempt gets no old text");
  s1.server({ v: 1, type: "session.error", session_id: "S1", code: "SESSION_EXPIRED", message: "会话已失效", retryable: true });
  await tick(20);
  assert.equal(unconfirmed.length, 1, "recovery callback fires once");
  assert.deepEqual(unconfirmed[0].texts, ["第一条未确认", "第二条未确认"], "all pending entries listed in order");
  assert.deepEqual(unconfirmed[0].entries.map((e) => e.text), ["第一条未确认", "第二条未确认"]);
  assert.equal(unconfirmed[0].entries[0].context.object_id, "o1");
  assert.equal(unconfirmed[0].entries[1].context.environment, "e2");
  assert.equal(bootstraps.length, 2, "a fresh bootstrap initializes the new session");
  assert.notEqual(bootstraps[1].page, bootstraps[0].page, "new page instance id on expiry recovery");
  const s2 = FakeSocket.instances[2];
  assert.ok(s2, "new session socket opened");
  s2.open();
  s2.server({ v: 1, type: "turn.state", session_id: "S2", turn_id: "G1", state: "ready", reason: "reconnected" });
  assert.equal(s2.sent.some((m) => m.type === "input.text"), false, "no old text is auto-sent across sessions");
  assert.equal(s1.sent.some((m) => m.type === "input.text"), false, "expired socket never received old text");
});

test("live-session deduplicates replayed reply sentences and final transcripts across disconnect/ready", (t) => {
  const events = [];
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: false } },
    () => true,
    {
      createPlayer() { return { queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {} }; },
      onEvent(event, result) { events.push([event.type, event.sentence_id || event.input_id || "", result]); },
    },
  );
  t.after(() => session.dispose());
  session.ready();
  const send = (type, fields) => session.applyEvent({ v: 1, session_id: "S", type, ...fields });
  send("turn.state", { turn_id: "T1", state: "preparing", reason: "input" });
  send("reply.text", { turn_id: "T1", sentence_id: "s1", text: "第一句。", voice_style: "neutral" });
  send("transcript", { input_id: "i1", text: "用户原话", is_final: true });
  session.disconnect();
  session.ready();
  send("reply.text", { turn_id: "T1", sentence_id: "s1", text: "第一句。", voice_style: "neutral" });
  send("transcript", { input_id: "i1", text: "用户原话", is_final: true });
  const handledReplies = events.filter(([type, , result]) => type === "reply.text" && result === "handle");
  const handledTranscripts = events.filter(([type, , result]) => type === "transcript" && result === "handle");
  assert.equal(handledReplies.length, 1, "duplicate reply sentence handled once across reconnect");
  assert.equal(handledTranscripts.length, 1, "duplicate final transcript handled once across reconnect");
  send("reply.text", { turn_id: "T1", sentence_id: "s2", text: "第二句。", voice_style: "neutral" });
  assert.equal(events.filter(([type, id, result]) => type === "reply.text" && id === "s2" && result === "handle").length, 1,
    "new sentence still handled after reconnect");
});

test("closeRemoteSession reports failure and unsupported closing distinctly", async () => {
  const ok = await closeRemoteSession({ session_id: "S X", features: { session_close: true } }, async () => ({ ok: true, status: 204 }));
  assert.equal(ok, "对话已结束。");
  const failed = await closeRemoteSession({ session_id: "S1", features: { session_close: true } }, async () => ({ ok: false, status: 500 }));
  assert.equal(failed, "本页已结束，服务端关闭未确认。");
  const unsupported = await closeRemoteSession({ session_id: "S1", features: { session_close: false, archive_close: false } }, async () => ({ ok: true, status: 204 }));
  assert.equal(unsupported, "已在本页结束。");
  const partial = await closeRemoteSession({ session_id: "S1", features: { session_close: true, archive_close: true } }, async (url) => {
    if (url === "/api/archives/consent") return { ok: true, async json() { return { enabled: true }; } };
    if (url.includes("/api/archives/")) return { ok: false, status: 500 };
    return { ok: true, status: 204 };
  });
  assert.equal(partial, "本页已结束，服务端关闭未确认。", "archive closure failure is not reported as complete");
});
