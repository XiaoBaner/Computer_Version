import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";

async function connect(t, speech = true) {
  const sent = [];
  const stopped = [];
  const audio = [];
  let player;
  let view;
  const session = mount({ session_id: "session", scene_id: "default", features: { tts: true } }, (event) => {
    sent.push(event);
  }, {
    createPlayer(callbacks) {
      player = callbacks;
      return {
        queueAudio: (frame) => audio.push(frame),
        stopTurn: (turn) => stopped.push(turn),
        dispose() {},
      };
    },
    onView: (current) => { view = current; },
  });
  t.after(() => session.dispose());
  const receive = (type, fields) => session.applyEvent({ v: 1, session_id: "session", type, ...fields });
  session.ready();
  if (speech) await session.setVoice(true);
  return {
    session, player, sent, stopped, audio,
    view: () => view,
    state: (turn_id, state) => receive("turn.state", { turn_id, state, reason: "test" }),
    reply: (turn_id, sentence_id) => receive("reply.text", { turn_id, sentence_id, text: sentence_id, voice_style: "neutral" }),
    transcript: (input_id, text, is_final) => receive("transcript", { input_id, text, is_final }),
    frame: (turn_id, sentence_id) => receive("reply.audio", {
      turn_id, sentence_id, seq: 0, sample_rate: 22050, codec: "pcm_s16le", data: "AAA=", is_last: true,
    }),
  };
}

test("passive states during playback preserve the reply and apply after the last sentence", async (t) => {
  const app = await connect(t);
  app.state("old", "preparing");
  app.reply("old", "first");
  app.reply("old", "second");
  app.frame("old", "first");
  app.player.onPlayback("old", "first", "started", 1000);
  for (const state of ["listening", "waiting", "closing", "ready"]) {
    app.state("old", state);
    app.state("other", state);
    assert.equal(app.view().state, "speaking");
    assert.equal(app.session.getActiveTurn(), "old");
    assert.deepEqual(app.stopped, []);
  }
  app.player.onPlayback("old", "first", "ended", 1100);
  app.frame("old", "second");
  app.player.onPlayback("old", "second", "started", 1200);
  assert.equal(app.view().caption, "second");
  app.player.onPlayback("old", "second", "ended", 1300);
  assert.equal(app.view().state, "ready");
  assert.equal(app.session.getActiveTurn(), null);
  assert.ok(app.audio.every((frame) => frame.sample_rate === 22050));
  assert.deepEqual(app.stopped, []);
});

test("only a new preparing turn replaces an active reply and discards late audio", async (t) => {
  const app = await connect(t);
  app.state("old", "preparing");
  app.reply("old", "first");
  app.frame("old", "first");
  app.player.onPlayback("old", "first", "started", 1000);
  app.state("old", "preparing");
  app.state("other", "closing");
  assert.deepEqual(app.stopped, []);
  app.state("new", "preparing");
  assert.deepEqual(app.stopped, ["old"]);
  assert.equal(app.view().turn, "new");
  assert.equal(app.view().state, "preparing");
  assert.equal(app.view().mouth, "closed");
  app.state("passive", "ready");
  assert.equal(app.view().turn, "new");
  app.frame("old", "first");
  assert.equal(app.audio.length, 1);
});

test("six-sentence progress follows playback, ignores duplicate text and marks interruption", async (t) => {
  const app = await connect(t);
  app.state("turn", "preparing");
  for (let index = 1; index <= 6; index++) app.reply("turn", String(index));
  app.reply("turn", "2");
  assert.equal(app.view().replyProgress.received, 6);
  assert.equal(app.view().replyProgress.current, 0);
  app.player.onPlayback("turn", "1", "started", 1000);
  assert.equal(app.view().replyProgress.current, 1);
  app.player.onPlayback("turn", "1", "ended", 1100);
  app.player.onPlayback("turn", "2", "started", 1200);
  assert.equal(app.view().replyProgress.current, 2);
  app.session.interrupt();
  assert.equal(app.view().replyProgress.interrupted, true);
  assert.equal(app.view().replyProgress.current, 2);
  assert.equal(app.view().mouthLevel, 0);
  assert.equal(app.sent.at(-1).type, "turn.cancel");
});

test("real-time captions replace interim text and retain earlier final segments until the next input", async (t) => {
  const app = await connect(t, false);
  app.transcript("one", "我先", false);
  assert.equal(app.view().transcriptDraft, true);
  app.transcript("one", "我先说背景。", true);
  app.transcript("two", "后来", false);
  assert.equal(app.view().transcript, "我先说背景。\n后来");
  app.transcript("one", "迟到的中间结果", false);
  assert.equal(app.view().transcript, "我先说背景。\n后来");
  app.transcript("two", "后来才开始。", true);
  assert.equal(app.view().transcriptDraft, false);
  app.state("first-turn", "preparing");
  assert.equal(app.view().transcript, "我先说背景。\n后来才开始。");
  app.reply("first-turn", "字幕回复");
  assert.equal(app.view().replyProgress.current, 1);
  assert.equal(app.view().replyProgress.caption, "字幕回复");
  app.transcript("three", "这是下一轮", false);
  assert.equal(app.view().transcript, "这是下一轮");
  app.session.emit("input.text", { input_id: "typed", text: "键盘输入" });
  app.transcript("typed", "键盘输入", true);
  assert.equal(app.view().transcript, "键盘输入");
});
