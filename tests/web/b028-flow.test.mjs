// B028 unit regressions: interaction modes, capability negotiation, error copy
// and dialog streaming reconciliation (U015/U017/U018/U019/U021/U022 helpers).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { deriveUnifiedState, stateLabel } from "../../web/avatar-preview/v4/session-state.mjs";
import {
  INTERACTION_MODES, MODE_LABELS, MODE_INSTRUCTIONS, modeForInstruction,
  supportedModes, allModesSupported, feedbackForErrorCode,
} from "../../web/avatar-preview/v4/modes.mjs";

test("B028 pipeline failure labels use the exact 03.3 copy", () => {
  assert.equal(stateLabel("TTS_UNAVAILABLE"), "语音失败，已转文字");
  assert.equal(stateLabel("ASR_ERROR"), "没听清，可以重新说或打字");
  assert.equal(stateLabel("MODEL_ERROR"), "暂时无法回复，重试");
  assert.equal(deriveUnifiedState({ connected: true, state: "ready" }, { errorCode: "TTS_UNAVAILABLE" }), "TTS_UNAVAILABLE");
  assert.equal(deriveUnifiedState({ connected: true, state: "ready" }, { errorCode: "ASR_UNAVAILABLE" }), "ASR_ERROR");
  assert.equal(deriveUnifiedState({ connected: true, state: "ready" }, { errorCode: "AUDIO_GAP" }), "ASR_ERROR");
  assert.equal(deriveUnifiedState({ connected: true, state: "ready" }, { errorCode: "MODEL_TIMEOUT" }), "MODEL_ERROR");
  assert.equal(deriveUnifiedState({ connected: true, state: "ready" }, { errorCode: "MODEL_ERROR" }), "MODEL_ERROR");
  assert.equal(deriveUnifiedState({ connected: true, state: "ready" }, {}), "IDLE");
});

test("B028 three modes expose the exact visible instruction and label", () => {
  assert.deepEqual(INTERACTION_MODES, ["listen", "organize", "rehearse"]);
  assert.deepEqual(MODE_LABELS, { listen: "先听我说", organize: "梳理思路", rehearse: "练习表达" });
  assert.deepEqual(MODE_INSTRUCTIONS, {
    listen: "这次聊天，先听我说，别主动提问或给建议。",
    organize: "这次聊天，帮我梳理思路。",
    rehearse: "这次聊天，陪我练习表达。",
  });
  for (const [mode, instruction] of Object.entries(MODE_INSTRUCTIONS)) {
    assert.equal(modeForInstruction(instruction), mode);
    assert.equal(modeForInstruction("  " + instruction + "  "), mode);
  }
  assert.equal(modeForInstruction("这次聊天，先听我说"), null);
  assert.equal(modeForInstruction("陪我练习表达。"), null);
  assert.equal(modeForInstruction(""), null);
  assert.equal(modeForInstruction(null), null);
});

test("B028 mode shortcuts require connected dialogue confirming all three modes", () => {
  const full = { ready: true, interaction_modes: ["listen", "organize", "rehearse"] };
  assert.deepEqual(supportedModes(full), ["listen", "organize", "rehearse"]);
  assert.equal(allModesSupported(full, true), true);
  assert.equal(allModesSupported(full, false), false, "offline closes shortcuts even if cached capability lists modes");
  assert.equal(allModesSupported({ ready: false, interaction_modes: ["listen", "organize", "rehearse"] }, true), false,
    "unready dialogue does not open shortcuts");
  assert.equal(allModesSupported({ ready: true }, true), false, "legacy backend without interaction_modes");
  assert.equal(allModesSupported({ ready: true, interaction_modes: ["listen", "organize"] }, true), false,
    "partial mode support does not enable the shortcut bar");
  assert.equal(allModesSupported({ ready: true, interaction_modes: "listen,organize,rehearse" }, true), false,
    "malformed capability list is ignored");
  assert.equal(allModesSupported(null, true), false);
  assert.deepEqual(supportedModes({ interaction_modes: ["rehearse", "bogus", "listen"] }), ["listen", "rehearse"]);
  assert.deepEqual(supportedModes(null), []);
});

test("B028 feedbackForErrorCode maps local failures to actionable copy", () => {
  assert.equal(feedbackForErrorCode("TTS_UNAVAILABLE"), "语音失败，已转文字");
  assert.equal(feedbackForErrorCode("TTS_AUDIO_FAILED"), "语音失败，已转文字");
  assert.equal(feedbackForErrorCode("AUDIO_SUSPENDED"), "语音失败，已转文字");
  assert.equal(feedbackForErrorCode("ASR_UNAVAILABLE"), "没听清，可以重新说或打字");
  assert.equal(feedbackForErrorCode("AUDIO_GAP"), "没听清，可以重新说或打字");
  assert.equal(feedbackForErrorCode("ASR_ERROR"), "没听清，可以重新说或打字");
  assert.equal(feedbackForErrorCode("MODEL_TIMEOUT"), "暂时无法回复，重试");
  assert.equal(feedbackForErrorCode("MODEL_ERROR"), "暂时无法回复，重试");
  assert.equal(feedbackForErrorCode(""), "");
  assert.equal(feedbackForErrorCode("SOMETHING_ELSE"), "");
});

function setupStream() {
  const sent = [];
  const views = [];
  const events = [];
  let pose;
  const session = mount(
    { session_id: "session-b028", scene_id: "default", features: { tts: true } },
    (message) => { sent.push(message); return true; },
    {
      streaming: true,
      onView(view) { pose = view; views.push(view); },
      onEvent(event, result) { events.push([event, result]); },
      createPlayer() { return { queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {} }; },
    },
  );
  const event = (type, fields) => session.applyEvent({ v: 1, session_id: "session-b028", type, ...fields });
  return { session, event, views, events, view: () => pose };
}

test("B028 streaming client dedupes repeated approved sentences and keeps exact line order", (t) => {
  const { session, event, view, events } = setupStream();
  t.after(() => session.dispose());
  session.ready();
  event("turn.state", { turn_id: "T1", state: "preparing", reason: "greeting" });
  event("reply.text", { turn_id: "T1", sentence_id: "s1", text: "你好。", voice_style: "neutral" });
  event("reply.text", { turn_id: "T1", sentence_id: "s2", text: "今天想从哪件事聊起？", voice_style: "neutral" });
  event("turn.state", { turn_id: "T1", state: "ready", reason: "stream_complete" });

  event("turn.state", { turn_id: "T2", state: "preparing", reason: "input" });
  const t2ReplyEvents = () => events.filter(([e]) => e.type === "reply.text" && e.turn_id === "T2").length;
  event("reply.delta", { turn_id: "T2", seq: 0, text: "第一句已经审核。", is_final: false });
  event("reply.delta", { turn_id: "T2", seq: 0, text: "第一句已经审核。", is_final: false });
  assert.equal(view().streamText, "第一句已经审核。", "duplicate delta seq ignored");
  event("reply.text", { turn_id: "T2", sentence_id: "a1", text: "第一句已经审核。", voice_style: "gentle" });
  const shownOnce = view().replyProgress.lines.map((line) => ({ text: line.text, status: line.status }));
  assert.deepEqual(shownOnce, [{ text: "第一句已经审核。", status: "shown" }]);
  event("reply.text", { turn_id: "T2", sentence_id: "a1", text: "第一句已经审核。", voice_style: "gentle" });
  event("reply.text", { turn_id: "T2", sentence_id: "a1", text: "第一句已经审核。", voice_style: "gentle" });
  // A duplicate transport frame for the same key is dropped before onEvent.
  assert.equal(t2ReplyEvents(), 1, "duplicate reply.text not forwarded twice");
  event("reply.delta", { turn_id: "T2", seq: 1, text: "第二句也是审核过的。", is_final: false });
  assert.equal(view().streamText, "第一句已经审核。第二句也是审核过的。");
  event("reply.delta", { turn_id: "T2", seq: 1, text: "第二句也是审核过的。", is_final: false });
  assert.equal(view().streamText, "第一句已经审核。第二句也是审核过的。", "duplicate second delta ignored");
  event("reply.text", { turn_id: "T2", sentence_id: "a2", text: "第二句也是审核过的。", voice_style: "gentle" });
  event("reply.text", { turn_id: "T2", sentence_id: "a2", text: "第二句也是审核过的。", voice_style: "gentle" });
  assert.deepEqual(view().replyProgress.lines.map((line) => line.text), ["第一句已经审核。", "第二句也是审核过的。"]);
  assert.deepEqual(view().replyProgress.lines.map((line) => line.status), ["shown", "shown"]);
  event("turn.state", { turn_id: "T2", state: "ready", reason: "stream_complete" });
  assert.equal(view().streamText, "", "terminal state clears delta text");
  assert.deepEqual(view().replyProgress.lines.map((line) => line.text), ["第一句已经审核。", "第二句也是审核过的。"]);
});

test("B028 streaming client ignores duplicate final transcript and keeps draft separate from history", (t) => {
  const { session, event, view, events } = setupStream();
  t.after(() => session.dispose());
  session.ready();
  event("turn.state", { turn_id: "T1", state: "listening", reason: "voice_started", input_id: "seg-1" });
  event("transcript", { input_id: "seg-1", text: "今天的风", is_final: false });
  assert.equal(view().transcript, "今天的风");
  assert.equal(view().transcriptDraft, true);
  assert.equal(events.filter(([e]) => e.type === "transcript" && e.is_final).length, 0);
  event("transcript", { input_id: "seg-1", text: "今天的风很大", is_final: true });
  assert.equal(view().transcript, "今天的风很大");
  assert.equal(view().transcriptDraft, false);
  const finalEvents = events.filter(([e]) => e.type === "transcript" && e.is_final);
  assert.equal(finalEvents.length, 1);
  event("transcript", { input_id: "seg-1", text: "今天的风很大", is_final: true });
  // Duplicate final transcript for a sealed segment is dropped by the client reducer.
  assert.equal(events.filter(([e]) => e.type === "transcript" && e.is_final).length, 1, "duplicate final transcript dropped");
  assert.equal(view().transcript, "今天的风很大");
});
