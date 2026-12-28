import assert from "node:assert/strict";
import test from "node:test";
import { advance, audioEnv, createSession, pcmFrame, pushBlock, tick, tone } from "./audio-test-harness.mjs";
import { articulate } from "../../web/avatar-preview/v4/articulation.mjs";
import { speakingLevel } from "../../web/avatar-preview/v4/dialogue-motion.mjs";

// Feed the same post-meter blocks through the real player's clock and sentence queue.
async function speech(t) {
  const { session, emit, view } = await createSession();
  t.after(() => session.dispose());
  emit("T", "turn.state", { state:"preparing", reason:"input" });
  emit("T", "reply.text", { sentence_id:"N", text:"你好。", voice_style:"neutral" });
  emit("T", "reply.audio", pcmFrame("N", 0, tone(48000), true, 24000));
  const start = audioEnv.sources[0].startAt;
  advance(start * 1000);
  function hold(level, blocks = 10) {
    for (let i = 0; i < blocks; i++) {
      advance(16);
      const observedTo = audioEnv.now / 1000;
      pushBlock({ level, tone:.35, observedTo,
        firstSignal:level ? Math.max(start, observedTo - .016) : null,
        lastSignal:level ? observedTo : null });
      tick();
    }
    return view();
  }
  return { session, hold };
}

test("volume fallback preserves quiet speech and distinguishes loud syllables without pinning lips open", async t => {
  const { session, hold } = await speech(t);
  assert.equal(hold(.01).mouthLevel, 0);
  const poses = [.15, .4, .7, .85, 1].map(level => hold(level));
  const levels = poses.map(speakingLevel);
  assert.ok(levels[0] >= .125 && levels[1] >= .375);
  assert.ok(levels.every((n, i) => i === 0 || n > levels[i - 1]));
  assert.ok(levels.at(-1) > .75 && levels.at(-1) < .95);
  assert.ok(poses.every(pose => articulate(pose, speakingLevel(pose)).gap < 1));
  assert.equal(hold(0, 16).mouth, "closed");
  assert.ok(hold(.85).mouthLevel > 0);
  session.interrupt();
  assert.equal(hold(1, 1).mouthLevel, 0);
});

test("reliable A and M override the volume curve only during their sample ranges", async t => {
  const { session, hold } = await speech(t);
  const result = session.receiveTimeline({ turn_id:"T", sentence_id:"N", sample_rate:24000, segments:[
    { start_sample:0, end_sample:4800, viseme:"A" },
    { start_sample:4800, end_sample:9600, viseme:"M" },
  ] });
  assert.equal(result.accepted, true);
  const vowel = hold(.9);
  assert.equal(vowel.mouth, "wide");
  assert.equal(vowel.mouthLevel, Math.round(.92 * 32) / 32);
  const contact = hold(.9);
  assert.equal(contact.mouth, "pressed");
  assert.equal(speakingLevel(contact), 0);
  const resumed = hold(.9);
  assert.equal(resumed.mouth, "wide");
  assert.ok(resumed.mouthLevel > 0 && resumed.mouthLevel < vowel.mouthLevel);
});
