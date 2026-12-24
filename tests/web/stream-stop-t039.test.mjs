import assert from "node:assert/strict";
import { test } from "node:test";
import {
  audioEnv, createSession, advance, tick, pushBlock, pcmFrame, tone,
} from "./audio-test-harness.mjs";

const STAGES = ["generating", "reviewing", "queuing", "first_chunk", "between", "last_frame"];

function interruptedTransitions(views) {
  let previous = null;
  let count = 0;
  for (const view of views) {
    if (view.state !== previous) {
      if (view.state === "interrupted") count += 1;
      previous = view.state;
    }
  }
  return count;
}

function playbackReceipts(sent, turn) {
  return sent.filter((m) => m.type === "reply.playback" && m.turn_id === turn);
}

function startTurn(h, turn) {
  h.emit(turn, "turn.state", { state: "preparing", reason: "input" });
  h.emit(turn, "turn.state", { state: "streaming", reason: "model_stream" });
}

function simulateStarted(source, { observedAhead = 0.015, signalAhead = 0.005 } = {}) {
  const need = Math.ceil((source.startAt * 1000 + signalAhead * 1000 + 1) - audioEnv.now);
  if (need > 0) advance(need);
  pushBlock({
    observedTo: source.startAt + observedAhead,
    firstSignal: source.startAt + signalAhead,
    tone: 0.5,
  });
  const tickNeed = Math.ceil((source.startAt + signalAhead) * 1000 - audioEnv.now);
  if (tickNeed > 0) advance(tickNeed);
  tick();
}

function finishSentence(source, observedAhead = 0.015) {
  const endMs = (source.startAt + source.buffer.duration + 0.015) * 1000;
  const need = Math.ceil(endMs - audioEnv.now) + 1;
  if (need > 0) advance(need);
  // The browser fires onended when the buffer finishes naturally.
  source.onended?.();
  tick();
}

async function nextTurnWorks(h, stage) {
  const turn = "T2-" + stage;
  const sentence = "s2-" + stage;
  const before = audioEnv.sources.length;
  h.emit(turn, "turn.state", { state: "preparing", reason: "input" });
  h.emit(turn, "reply.text", { sentence_id: sentence, text: "新的一轮。", voice_style: "neutral" });
  h.emit(turn, "turn.state", { state: "tts_preparing", reason: "tts_request" });
  h.emit(turn, "reply.audio", pcmFrame(sentence, 0, tone(1600), true));
  assert.equal(audioEnv.sources.length, before + 1, `${stage}: next turn scheduled audio`);
  const source = audioEnv.sources.at(-1);
  simulateStarted(source);
  assert.equal(h.view().state, "speaking", `${stage}: next turn starts speaking`);
  assert.ok(h.view().mouthLevel > 0, `${stage}: next turn opens mouth`);
  const receipts = playbackReceipts(h.sent, turn);
  assert.deepEqual(receipts.map((m) => m.state), ["started"], `${stage}: next turn started once`);
  finishSentence(source);
  assert.equal(h.view().state, "listening", `${stage}: next turn ends cleanly`);
  assert.equal(h.view().mouthLevel, 0, `${stage}: next turn mouth closes`);
  const all = playbackReceipts(h.sent, turn).map((m) => m.state);
  assert.deepEqual(all, ["started", "ended"], `${stage}: next turn receipts`);
  assert.equal(source.stopped, false, `${stage}: next turn source was not stopped`);
}

async function runStage(stage) {
  const h = await createSession();
  try {
    const T = "T1-" + stage;
    const S1 = "s1-" + stage;
    startTurn(h, T);
    if (stage === "generating") {
      h.emit(T, "reply.delta", { seq: 0, text: "第一", is_final: false });
    } else if (stage === "reviewing") {
      h.emit(T, "reply.delta", { seq: 0, text: "第一句", is_final: false });
      h.emit(T, "turn.state", { state: "streaming", reason: "review" });
    } else if (stage === "queuing") {
      h.emit(T, "reply.delta", { seq: 0, text: "第一句。", is_final: true });
      h.emit(T, "reply.text", { sentence_id: S1, text: "第一句。", voice_style: "neutral" });
      h.emit(T, "turn.state", { state: "tts_preparing", reason: "tts_request" });
    } else if (stage === "first_chunk") {
      h.emit(T, "reply.text", { sentence_id: S1, text: "第一句。", voice_style: "neutral" });
      h.emit(T, "turn.state", { state: "tts_preparing", reason: "tts_request" });
      h.emit(T, "reply.audio", pcmFrame(S1, 0, tone(800), false));
      assert.equal(audioEnv.sources.length, 1, `${stage}: first chunk scheduled a source`);
      assert.equal(audioEnv.sources[0].started, true);
      assert.equal(audioEnv.sources[0].stopped, false);
    } else if (stage === "between") {
      h.emit(T, "reply.text", { sentence_id: S1, text: "第一句。", voice_style: "neutral" });
      h.emit(T, "turn.state", { state: "tts_preparing", reason: "tts_request" });
      h.emit(T, "reply.audio", pcmFrame(S1, 0, tone(1600), true));
      const source = audioEnv.sources.at(-1);
      simulateStarted(source);
      assert.equal(h.view().state, "speaking");
      finishSentence(source);
      assert.equal(h.view().state, "listening");
      assert.deepEqual(playbackReceipts(h.sent, T).map((m) => m.state), ["started", "ended"]);
      // The second sentence is queued (text arrived, no audio yet): the gap.
      h.emit(T, "reply.text", { sentence_id: "s2-" + stage, text: "第二句。", voice_style: "neutral" });
    } else if (stage === "last_frame") {
      h.emit(T, "reply.text", { sentence_id: S1, text: "第一句。", voice_style: "neutral" });
      h.emit(T, "turn.state", { state: "tts_preparing", reason: "tts_request" });
      h.emit(T, "reply.audio", pcmFrame(S1, 0, tone(800), false));
      h.emit(T, "reply.audio", pcmFrame(S1, 1, tone(800), true));
      assert.equal(audioEnv.sources.length, 2, `${stage}: both chunks scheduled`);
      simulateStarted(audioEnv.sources[0]);
      assert.ok(h.view().mouthLevel > 0, `${stage}: speaking before stop`);
    }

    const oldSources = [...audioEnv.sources];
    const receiptsBefore = playbackReceipts(h.sent, T).length;
    // One user stop; a repeated click must not send another cancel.
    h.session.interrupt("user_stop");
    h.session.interrupt("user_stop");
    assert.equal(
      h.sent.filter((m) => m.type === "turn.cancel" && m.turn_id === T).length, 1,
      `${stage}: exactly one cancel frame`,
    );
    assert.equal(h.view().state, "interrupted", `${stage}: terminal state interrupted`);
    assert.equal(h.view().mouthLevel, 0, `${stage}: mouth cleared`);
    assert.equal(h.view().playback, null, `${stage}: playback cleared`);
    const scheduledAtStop = stage === "first_chunk" || stage === "last_frame";
    for (const source of oldSources) {
      if (scheduledAtStop) {
        assert.equal(source.stopped, true, `${stage}: scheduled source stopped`);
      }
      assert.equal(source.disconnected, true, `${stage}: source disconnected`);
    }

    // Server-side cancel echo, terminal state and late frames must not revive T.
    h.session.applyEvent({ v: 1, session_id: "S", turn_id: T, type: "turn.cancel", reason: "user_stop" });
    h.emit(T, "turn.state", { state: "interrupted", reason: "user_stop" });
    h.emit(T, "reply.text", { sentence_id: "late-" + stage, text: "迟到。", voice_style: "neutral" });
    h.emit(T, "reply.audio", pcmFrame(S1, 2, tone(800), true));
    h.emit(T, "reply.audio", pcmFrame("late-" + stage, 0, tone(800), true));
    advance(300);
    tick();
    assert.equal(audioEnv.sources.length, oldSources.length,
      `${stage}: late audio scheduled no new source`);
    assert.equal(h.view().state, "interrupted", `${stage}: late events kept terminal state`);
    assert.equal(h.view().mouthLevel, 0, `${stage}: late audio did not reopen mouth`);
    assert.equal(playbackReceipts(h.sent, T).length, receiptsBefore,
      `${stage}: late audio produced no receipts`);
    assert.equal(interruptedTransitions(h.views), 1,
      `${stage}: terminal transition happened once`);

    await nextTurnWorks(h, stage);
  } finally {
    h.session.dispose();
  }
}

for (const stage of STAGES) {
  test(`T039 stop during ${stage} cancels once without late sources and does not block next turn`, async () => {
    for (let run = 0; run < 10; run += 1) await runStage(stage);
  });
}
