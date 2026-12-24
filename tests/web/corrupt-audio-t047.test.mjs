import assert from "node:assert/strict";
import { test } from "node:test";
import {
  audioEnv, createSession, advance, tick, pushBlock, fireStateChange,
  pcmFrame, rawFrame, tone, silence,
} from "./audio-test-harness.mjs";

function receipts(h, turn) {
  return h.sent.filter((m) => m.type === "reply.playback" && m.turn_id === turn);
}

function prepareText(h, turn, sentences) {
  h.emit(turn, "turn.state", { state: "preparing", reason: "input" });
  h.emit(turn, "turn.state", { state: "streaming", reason: "model_stream" });
  for (const [id, text] of sentences) {
    h.emit(turn, "reply.text", { sentence_id: id, text, voice_style: "neutral" });
  }
  h.emit(turn, "turn.state", { state: "tts_preparing", reason: "tts_request" });
}

function simulateStarted(source) {
  const need = Math.ceil((source.startAt * 1000 + 6) - audioEnv.now);
  if (need > 0) advance(need);
  pushBlock({
    observedTo: source.startAt + 0.015,
    firstSignal: source.startAt + 0.005,
    tone: 0.5,
  });
  tick();
}

function finishSource(source) {
  const endMs = (source.startAt + source.buffer.duration + 0.015) * 1000;
  const need = Math.ceil(endMs - audioEnv.now) + 1;
  if (need > 0) advance(need);
  tick();
}

function assertNoSpeaking(h, label) {
  assert.notEqual(h.view().state, "speaking", `${label}: state must not stay speaking`);
  assert.equal(h.view().playback, null, `${label}: playback cleared`);
  assert.equal(h.view().mouthLevel, 0, `${label}: mouth cleared`);
}

async function nextTurnWorks(h, label) {
  const turn = "T2-" + label;
  const sentence = "next-" + label;
  const before = audioEnv.sources.length;
  h.emit(turn, "turn.state", { state: "preparing", reason: "input" });
  h.emit(turn, "reply.text", { sentence_id: sentence, text: "新的一轮。", voice_style: "neutral" });
  h.emit(turn, "turn.state", { state: "tts_preparing", reason: "tts_request" });
  h.emit(turn, "reply.audio", pcmFrame(sentence, 0, tone(1600), true));
  assert.equal(audioEnv.sources.length, before + 1, `${label}: next turn scheduled audio`);
  const source = audioEnv.sources.at(-1);
  simulateStarted(source);
  assert.equal(h.view().state, "speaking", `${label}: next turn speaks`);
  finishSource(source);
  assert.equal(h.view().state, "listening", `${label}: next turn ends`);
  assert.deepEqual(receipts(h, turn).map((m) => m.state), ["started", "ended"],
    `${label}: next turn receipts`);
}

async function runBadFrame(kind) {
  const h = await createSession();
  try {
    const T = "T-bad-" + kind;
    const S1 = "s1-" + kind;
    const S2 = "s2-" + kind;
    prepareText(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
    const frame = kind === "rate"
      ? pcmFrame(S1, 0, tone(800), true, 44100)
      : rawFrame(S1, 0, [0x01, 0x00, 0x01], true, 16000);
    h.emit(T, "reply.audio", frame);
    const view = h.view();
    assert.equal(view.noticeCode, "AUDIO_INVALID", `${kind}: visible local error code`);
    assert.match(view.notice, /字幕/, `${kind}: notice explains subtitle fallback`);
    assert.equal(view.caption, "第一句。\n第二句。", `${kind}: full captions retained`);
    assert.deepEqual(view.replyProgress.lines.map((l) => l.status), ["failed", "failed"],
      `${kind}: both lines marked failed`);
    assert.ok(view.replyProgress.lines.every((l) => l.errorCode === "AUDIO_INVALID"),
      `${kind}: per-line error code`);
    assert.equal(audioEnv.sources.length, 0, `${kind}: no source scheduled`);
    assert.equal(receipts(h, T).filter((m) => m.state === "started").length, 0,
      `${kind}: started was not fabricated`);
    assertNoSpeaking(h, kind);
    // Later valid audio for the failed turn is ignored and cannot revive it.
    h.emit(T, "reply.audio", pcmFrame(S2, 0, tone(800), true));
    advance(100);
    tick();
    assert.equal(audioEnv.sources.length, 0, `${kind}: late audio for failed turn ignored`);
    assertNoSpeaking(h, kind);
    await nextTurnWorks(h, kind);
  } finally {
    h.session.dispose();
  }
}

test("T047 illegal sample rate falls back to complete captions with visible error", async () => {
  for (let run = 0; run < 10; run += 1) await runBadFrame("rate");
});

test("T047 odd trailing PCM byte falls back to complete captions with visible error", async () => {
  for (let run = 0; run < 10; run += 1) await runBadFrame("odd");
});

test("T047 all-silent audio never fabricates started and falls back with sources cleared", async () => {
  for (let run = 0; run < 10; run += 1) {
    const h = await createSession();
    try {
      const T = "T-silent-" + run;
      const S1 = "s1-silent-" + run;
      const S2 = "s2-silent-" + run;
      prepareText(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
      h.emit(T, "reply.audio", pcmFrame(S1, 0, silence(1600), true));
      assert.equal(audioEnv.sources.length, 1, "silent frame scheduled for validation");
      const source = audioEnv.sources[0];
      pushBlock({ observedTo: source.startAt + 0.03, firstSignal: null, lastSignal: null, tone: 0.5 });
      finishSource(source);
      const view = h.view();
      assert.equal(view.noticeCode, "TTS_SILENT", "silent error code visible");
      assert.match(view.notice, /字幕/, "silent notice explains subtitle fallback");
      assert.equal(view.caption, "第一句。\n第二句。", "silent turn shows full captions");
      assert.deepEqual(view.replyProgress.lines.map((l) => l.status), ["failed", "failed"]);
      assert.equal(source.stopped, true, "silent source stopped");
      assert.equal(source.disconnected, true, "silent source disconnected");
      assert.equal(source.onended, null, "no fake ended callback invented");
      assert.equal(receipts(h, T).filter((m) => m.state === "started").length, 0,
        "all-silent audio never reports started");
      assert.equal(receipts(h, T).filter((m) => m.state === "ended").length, 0,
        "all-silent audio never reports ended");
      assertNoSpeaking(h, "silent");
      await nextTurnWorks(h, "silent-" + run);
    } finally {
      h.session.dispose();
    }
  }
});

test("T047 suspended AudioContext stops playback, shows full captions and keeps real started only", async () => {
  for (let run = 0; run < 10; run += 1) {
    const h = await createSession();
    try {
      const T = "T-suspended-" + run;
      const S1 = "s1-suspended-" + run;
      const S2 = "s2-suspended-" + run;
      prepareText(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
      h.emit(T, "reply.audio", pcmFrame(S1, 0, tone(1600), true));
      const source = audioEnv.sources[0];
      simulateStarted(source);
      assert.equal(h.view().state, "speaking", "really playing before suspend");
      assert.deepEqual(receipts(h, T).map((m) => m.state), ["started"]);
      fireStateChange("suspended");
      const view = h.view();
      assert.equal(view.noticeCode, "AUDIO_SUSPENDED", "suspend error code visible");
      assert.match(view.notice, /字幕/, "suspend notice explains subtitle fallback");
      assert.equal(view.caption, "第一句。\n第二句。", "suspend shows full captions");
      assert.deepEqual(view.replyProgress.lines.map((l) => l.status), ["failed", "failed"]);
      assert.equal(source.stopped, true, "suspended source stopped");
      assert.equal(source.disconnected, true, "suspended source disconnected");
      const states = receipts(h, T).map((m) => m.state);
      assert.equal(states.filter((s) => s === "started").length, 1, "only the real started receipt");
      assert.equal(states.includes("ended"), false, "no ended fabricated after suspend");
      assertNoSpeaking(h, "suspended");
      advance(400);
      tick();
      assert.equal(states.filter((s) => s === "started").length, 1,
        "late tick does not fabricate another start");
      assertNoSpeaking(h, "suspended-late");
      // Browser resumes the same unlocked context: the next turn can speak.
      fireStateChange("running");
      await nextTurnWorks(h, "suspended-" + run);
    } finally {
      h.session.dispose();
    }
  }
});
