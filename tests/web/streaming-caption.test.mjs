import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { captionPatch, captionText, dialogueCue, effectiveAudioState } from "../../web/avatar-preview/v4/dialogue-motion.mjs";
import { decideHalfDuplex } from "../../web/avatar-preview/v4/half-duplex.mjs";

const first = "我在听。";
const second = "我们慢慢来。";
const both = first + second;

// Use the real queue, fallback, interruption and view publisher. Only audio
// output is stubbed so tests can choose when each queued sentence starts.
async function dialogue(t) {
  let player, view, previous = null;
  const packets = [], stopped = [], changes = [];
  const session = mount({ session_id: "chat", features: { tts: true } }, () => true, {
    streaming: true,
    createPlayer(callbacks) {
      player = callbacks;
      return {
        queueAudio(packet) { packets.push(packet.sentence_id); },
        stopTurn(id) { stopped.push(id); },
        stopSentence() {}, dispose() {},
      };
    },
    onView(next) {
      view = next;
      const turn = next.turn || next.replyProgress?.turn || null;
      const text = captionText(next, previous);
      const patch = captionPatch(previous, turn, text);
      if (patch) {
        changes.push({ turn, ...patch });
        previous = { turn, text };
      }
    },
  });
  t.after(() => session.dispose());
  session.ready();
  await session.setVoice(true);
  const event = (type, fields, turn = "A") =>
    session.applyEvent({ v: 1, type, session_id: "chat", turn_id: turn, ...fields });
  const state = (state, turn) => event("turn.state", { state }, turn);
  const delta = (seq, text, turn) => event("reply.delta", { seq, text, is_final: text === "" }, turn);
  const line = (sentence_id, text, turn) => event("reply.text", { sentence_id, text, voice_style: "gentle" }, turn);
  const audio = (sentence_id, turn) => event("reply.audio", {
    sentence_id, seq: 0, sample_rate: 24000, data: "AAAAAA==", is_last: true,
  }, turn);
  state("preparing");
  state("streaming");
  return {
    session, player, packets, changes, stopped, state, line, delta, audio, event,
    view: () => view, text: () => previous.text, cue: () => dialogueCue(view, true),
  };
}

function queueTwo(h) {
  h.delta(0, first);
  h.line("s1", first);
  h.state("tts_preparing");
  h.delta(1, second);
  h.line("s2", second);
  h.delta(2, "");
}

function micGate(view, options = {}) {
  return decideHalfDuplex({
    mode: "auto", connected: true, speechOn: true, micOn: true,
    permission: "granted", asrAvailable: true, turnState: effectiveAudioState(view), ...options,
  }).suppressAudio;
}

test("auto listen keeps echo suppression across queued speech until the final playback receipt", async t => {
  const h = await dialogue(t);
  queueTwo(h);
  h.audio("s1");
  h.player.onPlayback("A", "s1", "started", 100);
  assert.equal(micGate(h.view()), true);
  h.player.onPlayback("A", "s1", "ended", 350);
  assert.equal(h.view().state, "listening", "replay is between sentences");
  assert.equal(h.cue(), "pause");
  assert.equal(effectiveAudioState(h.view()), "tts_preparing");
  assert.equal(micGate(h.view()), true);
  assert.equal(micGate(h.view(), { mode: "manual" }), false);
  assert.equal(micGate(h.view(), { forceListen: true }), false);
  h.audio("s2");
  assert.equal(micGate(h.view()), true);
  h.player.onPlayback("A", "s2", "started", 850);
  assert.equal(micGate(h.view()), true);
  h.player.onPlayback("A", "s2", "ended", 1200);
  assert.equal(micGate(h.view()), false);
});

test("interruption or TTS failure in a sentence gap releases auto listen", async t => {
  for (const action of ["interrupt", "failure"]) {
    const h = await dialogue(t);
    queueTwo(h);
    h.audio("s1");
    h.player.onPlayback("A", "s1", "started", 100);
    h.player.onPlayback("A", "s1", "ended", 350);
    assert.equal(micGate(h.view()), true);
    if (action === "interrupt") h.session.interrupt();
    else h.player.onError("A", "s2", "语音等待超时");
    assert.equal(micGate(h.view()), false, action);
  }
});

test("text ahead of audio never rewinds or reanimates on first start, gap, second start or finish", async t => {
  const h = await dialogue(t);
  h.delta(0, "我在");
  assert.equal(h.text(), "我在");
  assert.equal(h.cue(), "writing");
  h.delta(1, "听。");
  h.line("s1", first);
  h.state("tts_preparing");
  h.delta(2, second);
  h.line("s2", second);
  h.delta(3, "");
  assert.equal(h.text(), both);
  assert.equal(h.cue(), "buffering");
  assert.equal(h.view().replyProgress.received, 2);
  assert.equal(h.view().caption, "", "queued speech has not reached the playback caption yet");
  const updates = h.changes.length;
  h.state("speaking");
  h.audio("s1");
  h.audio("s2");
  assert.deepEqual(h.packets, ["s1"]);
  assert.equal(h.text(), both);
  h.player.onPlayback("A", "s1", "started", 100);
  assert.equal(h.view().replyProgress.caption, first);
  assert.equal(h.cue(), "speaking");
  assert.equal(h.text(), both, "audio focus cannot erase sentence two");
  h.player.onPlayback("A", "s1", "ended", 350);
  assert.deepEqual(h.packets, ["s1", "s2"]);
  assert.equal(h.cue(), "pause");
  assert.equal(h.text(), both);
  h.player.onPlayback("A", "s2", "started", 420);
  assert.equal(h.view().replyProgress.caption, second);
  assert.equal(h.cue(), "speaking");
  assert.equal(h.text(), both, "audio focus cannot erase sentence one");
  h.player.onPlayback("A", "s2", "ended", 820);
  assert.equal(h.cue(), "finished");
  h.state("ready");
  assert.equal(h.view().streamText, "", "final text survives resetting the delta buffer");
  assert.equal(h.text(), both);
  assert.equal(h.changes.length, updates, "playback callbacks cannot create append or replace patches");
});

test("a new delta during playback appends only its unseen tail, including through playback deferral", async t => {
  const h = await dialogue(t);
  h.delta(0, first);
  h.line("s1", first);
  h.audio("s1");
  h.player.onPlayback("A", "s1", "started", 100);
  const updates = h.changes.length;
  h.delta(1, "我们");
  h.delta(1, "重复包");
  h.delta(2, "慢慢来。");
  h.line("s2", second);
  h.delta(3, "");
  h.audio("s2");
  h.state("ready");
  assert.equal(h.cue(), "speaking", "ready waits for the player to drain");
  assert.equal(h.text(), both);
  h.player.onPlayback("A", "s1", "ended", 350);
  h.player.onPlayback("A", "s2", "started", 420);
  h.player.onPlayback("A", "s2", "ended", 820);
  assert.equal(h.text(), both);
  assert.deepEqual(h.changes.slice(updates), [
    { turn: "A", append: true, value: "我们" },
    { turn: "A", append: true, value: "慢慢来。" },
  ]);
});

test("voice fallback shows every sentence once even when failure publishes multiple intermediate views", async t => {
  const h = await dialogue(t);
  queueTwo(h);
  const updates = h.changes.length;
  h.player.onError("A", "s1", "语音等待超时");
  assert.equal(h.cue(), "degraded");
  assert.deepEqual(h.view().replyProgress.lines.map(line => line.status), ["failed", "failed"]);
  assert.equal(h.text(), both);
  h.player.onPlayback("A", "s2", "started", 350);
  h.state("ready");
  assert.equal(h.view().playback, null);
  assert.equal(h.text(), both);
  assert.equal(h.changes.length, updates);
});

test("interrupt preserves visible text for that turn only and rejects late text and audio", async t => {
  const h = await dialogue(t);
  queueTwo(h);
  h.audio("s1");
  h.player.onPlayback("A", "s1", "started", 100);
  h.session.interrupt();
  assert.deepEqual(h.stopped, ["A"]);
  assert.equal(h.view().streamText, "");
  assert.equal(h.cue(), "interrupted");
  assert.equal(h.text(), both);
  h.state("preparing", "B");
  assert.equal(h.text(), "");
  h.state("streaming", "B");
  h.delta(0, "新的回答。", "B");
  h.delta(3, "上一轮迟到的文字");
  h.audio("s2");
  h.player.onPlayback("A", "s2", "started", 420);
  assert.equal(h.text(), "新的回答。");
  assert.equal(h.view().turn, "B");
  assert.equal(h.view().playback, null);
});

test("interrupt before any sentence can be queued retains just the visible delta until the next turn", async t => {
  const h = await dialogue(t);
  h.delta(0, first);
  h.session.interrupt();
  assert.equal(h.view().replyProgress, null);
  assert.equal(h.text(), first);
  h.state("preparing", "B");
  assert.equal(h.text(), "");
});

test("legacy text-only replies remain cumulative even without reply.delta", async t => {
  const h = await dialogue(t);
  await h.session.setVoice(false);
  h.line("s1", first);
  assert.equal(h.text(), first);
  h.line("s2", second);
  h.line("s2", second);
  h.state("ready");
  assert.equal(h.text(), both);
  assert.deepEqual(h.packets, []);
  assert.deepEqual(h.changes.at(-1), { turn: "A", append: true, value: second });
});
