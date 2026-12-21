import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { deriveUnifiedState } from "../../web/avatar-preview/v4/session-state.mjs";

function setup({ streaming = true, tts = false } = {}) {
  const sent = [];
  const views = [];
  const events = [];
  let pose;
  const session = mount(
    { session_id: "session", scene_id: "default", features: { tts } },
    (message) => { sent.push(message); return true; },
    {
      streaming,
      onView(view) { pose = view; views.push(view); },
      onEvent(event, result) { events.push([event, result]); },
      createPlayer() {
        return { queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {} };
      },
    },
  );
  const event = (type, fields) =>
    session.applyEvent({ v: 1, session_id: "session", type, turn_id: fields.turn_id, ...fields });
  return { session, event, sent, views, events, view: () => pose, player: null };
}

test("streaming option adds streaming:true to session.ready; legacy clients omit it", (t) => {
  const a = setup({ streaming: true });
  t.after(() => a.session.dispose());
  a.session.ready();
  assert.equal(a.sent.find((m) => m.type === "session.ready").streaming, true);

  const b = setup({ streaming: false });
  t.after(() => b.session.dispose());
  b.session.ready();
  assert.equal("streaming" in b.sent.find((m) => m.type === "session.ready"), false);
});

test("reply.delta accumulates in seq order and exposes streaming text", (t) => {
  const { session, event, view } = setup();
  t.after(() => session.dispose());
  session.ready();
  event("turn.state", { turn_id: "T1", state: "preparing", reason: "input" });
  event("reply.delta", { turn_id: "T1", seq: 0, text: "你", is_final: false });
  event("reply.delta", { turn_id: "T1", seq: 1, text: "好。", is_final: false });
  assert.equal(view().streamText, "你好。");
  assert.equal(view().streaming, true);
  // duplicate seq is ignored
  event("reply.delta", { turn_id: "T1", seq: 1, text: "坏", is_final: false });
  // out-of-order gap is ignored without corrupting the stream
  event("reply.delta", { turn_id: "T1", seq: 5, text: "跳", is_final: false });
  assert.equal(view().streamText, "你好。");
  event("reply.delta", { turn_id: "T1", seq: 2, text: "今天不错。", is_final: false });
  event("reply.delta", { turn_id: "T1", seq: 3, text: "", is_final: true });
  assert.equal(view().streamText, "你好。今天不错。");
  assert.equal(view().streaming, false);
});

test("new turn resets stream text and cancelled turn drops late deltas", (t) => {
  const { session, event, view, events } = setup();
  t.after(() => session.dispose());
  session.ready();
  event("turn.state", { turn_id: "T1", state: "preparing", reason: "input" });
  event("reply.delta", { turn_id: "T1", seq: 0, text: "第一轮", is_final: false });
  assert.equal(view().streamText, "第一轮");
  event("turn.state", { turn_id: "T2", state: "preparing", reason: "input" });
  assert.equal(view().streamText, "");
  assert.equal(view().streaming, false);
  event("turn.state", { turn_id: "T2", state: "streaming", reason: "model_stream" });
  event("turn.cancel", { turn_id: "T2", reason: "barge_in" });
  event("reply.delta", { turn_id: "T2", seq: 0, text: "迟到", is_final: false });
  assert.equal(view().streamText, "");
  assert.equal(events.some(([e, result]) => e.type === "reply.delta" && result === "drop_cancelled"), true);
});

test("server-emitted streaming states drive unified state vocabulary", () => {
  const base = { connected: true };
  assert.equal(deriveUnifiedState({ ...base, state: "streaming" }), "TEXT_STREAMING");
  assert.equal(deriveUnifiedState({ ...base, state: "tts_preparing" }), "TTS_PREPARING");
  assert.equal(deriveUnifiedState({ ...base, state: "speaking" }), "SPEAKING");
  assert.equal(deriveUnifiedState({ ...base, state: "interrupting" }), "INTERRUPTING");
  assert.equal(deriveUnifiedState({ ...base, state: "cancelling" }), "CANCELLING");
  // legacy states still project as before
  assert.equal(deriveUnifiedState({ ...base, state: "preparing" }), "THINKING");
  assert.equal(deriveUnifiedState({ ...base, state: "ready", transcriptDraft: true }), "ASR_PARTIAL");
});
