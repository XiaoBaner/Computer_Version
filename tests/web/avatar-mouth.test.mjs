import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { composeAvatarPose } from "../../web/avatar-preview/reflex.mjs";

test("mouth opens gradually, holds through small volume changes and closes on interruption", async (t) => {
  let callbacks;
  let pose;
  let change;
  let views = 0;
  const session = mount({ session_id: "session", scene_id: "default", features: { tts: true } }, () => true, {
    createPlayer(options) {
      callbacks = options;
      return { queueAudio() {}, stopTurn() {}, dispose() {} };
    },
    onView(view, update) {
      pose = view;
      change = update;
      views += 1;
    },
  });
  t.after(() => session.dispose());

  const event = (type, fields) =>
    session.applyEvent({ v: 1, session_id: "session", type, turn_id: "turn", ...fields });
  session.ready();
  await session.setVoice(true);
  event("turn.state", { state: "preparing", reason: "input" });
  event("reply.text", { sentence_id: "sentence", text: "你好", voice_style: "neutral" });
  const beforeAudio = views;
  event("reply.audio", {
    sentence_id: "sentence", seq: 0, is_last: false, sample_rate: 24000, codec: "pcm_s16le", data: "AAA=",
  });
  assert.equal(views, beforeAudio);

  let time = 1000;
  callbacks.onPlayback("turn", "sentence", "started", time);
  const initialOpening = pose.mouthLevel;
  time += 16;
  callbacks.onLevel("turn", "sentence", 0.65, time);
  assert.equal(change, "mouth");
  assert.equal(pose.mouth, "slightly_open");
  assert.ok(pose.mouthLevel > initialOpening && pose.mouthLevel < 1);
  const intermediateOpening = pose.mouthLevel;

  for (const level of [0.65, 0.46, 0.51, 0.46, 0.51]) {
    time += 16;
    callbacks.onLevel("turn", "sentence", level, time);
    assert.equal(pose.mouth, "wide");
  }
  assert.ok(pose.mouthLevel > intermediateOpening && pose.mouthLevel < 1);
  callbacks.onLevel("turn", "sentence", 0, time + 16);
  assert.ok(pose.mouthLevel > 0);

  session.interrupt();
  assert.equal(pose.mouth, "closed");
  assert.equal(pose.mouthLevel, 0);
  callbacks.onLevel("turn", "sentence", 0.7, time + 32);
  assert.equal(pose.mouth, "closed");
  assert.equal(pose.mouthLevel, 0);
});

test("eyes keep the same forward gaze during speech and the pause between sentences", async (t) => {
  let playerEvents;
  let view;
  const session = mount({ session_id: "test", scene_id: "default", features: { tts: true } }, () => true, {
    createPlayer(options) {
      playerEvents = options;
      return { queueAudio() {}, stopTurn() {}, dispose() {} };
    },
    onView(current) { view = current; },
  });
  t.after(() => session.dispose());
  session.ready();
  await session.setVoice(true);
  const apply = (type, fields) => session.applyEvent({ v: 1, session_id: "test", turn_id: "reply", type, ...fields });
  apply("turn.state", { state: "preparing", reason: "input" });
  apply("reply.text", { sentence_id: "one", text: "你好。", voice_style: "neutral" });
  apply("reply.text", { sentence_id: "two", text: "今天想聊什么？", voice_style: "neutral" });
  const local = { expression: "attentive", eyelid: "half", gazeX: 0.7, gazeY: 0.3 };

  playerEvents.onPlayback("reply", "one", "started", 1000);
  assert.equal(composeAvatarPose(view, local).eyeExpression, "neutral");
  playerEvents.onPlayback("reply", "one", "ended", 2000);
  assert.equal(view.state, "listening");
  const between = composeAvatarPose(view, local);
  assert.equal(between.eyeExpression, "neutral");
  assert.equal(between.eyelid, "half");
  assert.equal(between.gazeX, 0);
  assert.equal(between.gazeY, 0);

  playerEvents.onPlayback("reply", "two", "started", 2100);
  playerEvents.onPlayback("reply", "two", "ended", 3000);
  const after = composeAvatarPose(view, local);
  assert.equal(after.eyeExpression, "attentive");
  assert.equal(after.gazeX, 0.7);
});
