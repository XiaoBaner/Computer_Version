// T066 client-side evidence: when a correction starts a new turn while the old
// sentence is still playing, the old source is stopped and late old PCM frames
// never schedule another source, never revive the old caption/mouth, and only
// the new correction answer (周五) owns playback.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  audioEnv, createSession, advance, tick, pushBlock, pcmFrame, tone,
} from "./audio-test-harness.mjs";

function simulateStarted(source) {
  const need = Math.ceil((source.startAt * 1000 + 5 + 1) - audioEnv.now);
  if (need > 0) advance(need);
  pushBlock({
    observedTo: source.startAt + 0.015,
    firstSignal: source.startAt + 0.005,
    tone: 0.5,
  });
  const tickNeed = Math.ceil((source.startAt + 0.005) * 1000 - audioEnv.now);
  if (tickNeed > 0) advance(tickNeed);
  tick();
}

function receipts(sent, turn) {
  return sent.filter((m) => m.type === "reply.playback" && m.turn_id === turn).map((m) => m.state);
}

async function runOnce(run) {
  const h = await createSession();
  try {
    const oldTurn = "old-" + run;
    const oldSentence = "s1-old-" + run;
    const newTurn = "new-" + run;
    const newSentence = "s1-new-" + run;
    const lateSentence = "s-late-" + run;

    h.emit(oldTurn, "turn.state", { state: "preparing", reason: "input" });
    h.emit(oldTurn, "reply.text", { sentence_id: oldSentence, text: "明天是周四，汇报在下午。", voice_style: "neutral" });
    h.emit(oldTurn, "reply.audio", pcmFrame(oldSentence, 0, tone(2400), false));
    assert.equal(audioEnv.sources.length, 1, "old sentence scheduled one source");
    const oldSource = audioEnv.sources[0];
    simulateStarted(oldSource);
    assert.equal(h.view().state, "speaking", "old turn speaking before correction");
    assert.ok(h.view().playback?.includes(oldTurn), "old playback owns the avatar");
    assert.deepEqual(receipts(h.sent, oldTurn), ["started"], "old started once");

    // Server cancels old turn because a new input replaced it.
    h.emit(oldTurn, "turn.cancel", { reason: "new_input" });
    h.emit(oldTurn, "turn.state", { state: "interrupted", reason: "new_input" });
    assert.equal(oldSource.stopped, true, "old source stopped immediately");
    assert.equal(oldSource.disconnected, true, "old source disconnected");
    assert.equal(h.view().mouthLevel, 0, "old mouth closed");
    assert.equal(h.view().playback, null, "old playback cleared");

    // New correction turn; old late audio arrives before and after new audio.
    h.emit(newTurn, "turn.state", { state: "preparing", reason: "new_input" });
    h.emit(newTurn, "reply.text", { sentence_id: newSentence, text: "好，是周五。", voice_style: "neutral" });
    const sourcesAfterCancel = audioEnv.sources.length;
    h.emit(oldTurn, "reply.audio", pcmFrame(oldSentence, 1, tone(800), true));
    h.emit(oldTurn, "reply.audio", pcmFrame(lateSentence, 0, tone(800), true));
    advance(120);
    tick();
    assert.equal(audioEnv.sources.length, sourcesAfterCancel, "late old PCM scheduled no source");
    assert.equal(h.view().playback, null, "late old PCM did not claim playback");
    assert.equal(h.view().mouthLevel, 0, "late old PCM did not open old mouth");

    h.emit(newTurn, "reply.audio", pcmFrame(newSentence, 0, tone(1800), true));
    assert.equal(audioEnv.sources.length, sourcesAfterCancel + 1, "new correction audio scheduled once");
    const newSource = audioEnv.sources.at(-1);
    assert.notEqual(newSource, oldSource);
    simulateStarted(newSource);
    assert.equal(h.view().state, "speaking", "new correction speaks");
    assert.ok(h.view().playback?.includes(newTurn), "new correction owns playback");
    assert.ok(h.view().caption.includes("好，是周五。"), "new caption has corrected entity");
    assert.equal(h.view().caption.includes("周四"), false, "old weekday not in new caption");
    assert.ok(h.view().mouthLevel > 0, "new correction opens mouth");

    // A second late old frame while the new turn plays still changes nothing.
    h.emit(oldTurn, "reply.audio", pcmFrame(lateSentence, 1, tone(800), true));
    advance(40);
    tick();
    assert.equal(audioEnv.sources.length, sourcesAfterCancel + 1, "late old frame during new turn ignored");
    assert.ok(h.view().playback?.includes(newTurn), "new playback remains");
    assert.equal(h.view().caption.includes("周四"), false, "late old frame did not restore old caption");

    // Finish the new sentence cleanly; old turn never gets ended/shown receipts.
    advance(Math.ceil((newSource.startAt + newSource.buffer.duration + 0.02) * 1000 - audioEnv.now) + 1);
    newSource.onended?.();
    tick();
    assert.equal(h.view().state, "listening", "new turn ends cleanly");
    assert.equal(h.view().mouthLevel, 0, "mouth closes after new turn");
    assert.deepEqual(receipts(h.sent, oldTurn), ["started", "cancelled"], "old turn cancelled, never ends or replays");
    assert.deepEqual(receipts(h.sent, newTurn), ["started", "ended"], "new turn receipts");
    assert.equal(h.view().caption, "好，是周五。", "final caption stays on correction");
  } finally {
    h.session.dispose();
  }
}

test("t066 correction stops old source and rejects late old PCM", async () => {
  for (let run = 0; run < 20; run += 1) await runOnce(run);
});
