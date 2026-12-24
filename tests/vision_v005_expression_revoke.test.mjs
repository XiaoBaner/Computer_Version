// V005: a smile start was sent at 1900ms; at 2000ms low light or face loss must
// close/revoke that outbound activity exactly once on the same frame, with no
// residual active set and no repeated revoke through 3500ms.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const SMILE = { jawOpen: 0.01, mouthSmileLeft: 0.9, mouthSmileRight: 0.9 };

function eventKindState(event) {
  return [event.kind, event.state ?? event.phase];
}

function allEvents(states) {
  return states.flatMap((s) => (s.events ?? []).map((e) => ({ ...e, t_ms: s.t_ms, quality: s.quality })));
}

function activeKinds(events) {
  const active = new Set();
  for (const event of events) {
    const [, state] = eventKindState(event);
    if (state === "start") active.add(event.kind);
    else if (state === "end") {
      assert.equal(active.has(event.kind), true, `end without matching start: ${JSON.stringify(event)}`);
      active.delete(event.kind);
    }
  }
  return active;
}

for (const mode of ["main", "worker"]) {
  for (const scenario of ["low-light", "no-face"]) {
    test(`V005 ${mode} ${scenario}: start at 1900, one closing revocation at 2000, zero residual`, async () => {
      const env = installEnv();
      try {
        for (let run = 0; run < 10; run += 1) {
          const r = createDeviceRunner(env, { mode });
          await r.enable();
          for (let t = 0; t <= 1600; t += 100) await r.feed(t, { values: REST, face: makeFace() });
          for (let t = 1700; t <= 1900; t += 100) await r.feed(t, { values: SMILE, face: makeFace() });

          const startedSent = r.sent.filter((m) => (m.events ?? [])
            .some((e) => e.kind === "smile_onset" && eventKindState(e)[1] === "start"));
          assert.ok(startedSent.length >= 1, `run ${run}: smile start was sent`);
          assert.ok(startedSent.some((m) => m.t_ms === 1900), `run ${run}: smile start sent at 1900`);
          const startedAt = startedSent.find((m) => m.t_ms === 1900);

          for (let t = 2000; t <= 3500; t += 100) {
            const noBlendshapes = scenario === "no-face" && (run % 2 === 1);
            await r.feed(t, scenario === "no-face"
              ? { face: null, values: null, noBlendshapes }
              : { values: SMILE, light: 10 });
          }

          const events = allEvents(r.states);
          const starts = events.filter((e) => e.kind === "smile_onset" && eventKindState(e)[1] === "start");
          const ends = events.filter((e) => e.kind === "smile_onset" && eventKindState(e)[1] === "end");
          assert.equal(starts.length, 1, `run ${run}: one local smile start`);
          assert.equal(ends.length, 1, `run ${run}: one local smile end: ${JSON.stringify(ends)}`);
          assert.equal(ends[0].t_ms, 2000, `run ${run}: end is on the 2000ms loss frame`);
          assert.deepEqual([...activeKinds(events)], [], `run ${run}: active set empty after loss`);

          const lossFrames = r.sent.filter((m) => m.t_ms === 2000 && (m.quality !== "good" || m.event === "unavailable"));
          assert.equal(lossFrames.length, 1,
            `run ${run}: exactly one revocation/closing frame on 2000: ${JSON.stringify(lossFrames)}`);
          const revoke = lossFrames[0];
          if (scenario === "low-light") {
            assert.equal(revoke.event, "affect_state");
            assert.equal(revoke.quality, "low", "never forge good to send an end");
            assert.notEqual(revoke.quality, "unavailable", "low light is not a no-face unavailable");
            const closing = (revoke.events ?? []).filter((e) => e.kind === "smile_onset" && eventKindState(e)[1] === "end");
            assert.equal(closing.length, 1, "closing event carries protocol-supported end");
            assert.equal(closing[0].reason, "quality_lost");
          } else {
            assert.equal(revoke.event, "unavailable");
            assert.equal(revoke.quality, "unavailable");
            assert.equal(revoke.confidence, 0);
            assert.equal(revoke.events, undefined, "unavailable revoke is not a fabricated end event");
          }
          assert.ok(revoke.seq > startedAt.seq, "seq continues monotonically");

          // 2000..3500: no repeated expression revoke and no additional low-state affect output.
          const later = r.sent.filter((m) => m.t_ms >= 2000 && m.t_ms <= 3500 && (m.quality !== "good" || m.event === "unavailable"));
          if (scenario === "low-light") {
            // 持续低光第 5 帧（2400ms）会触发一次构图漂移重校（V009），因此除
            // 2000ms 的 low closing 帧外，只允许 2400ms 一条协议 unavailable 撤销；
            // 不再出现第二次低质 affect_state 或同一活动重复结束。
            assert.deepEqual(later.map((m) => [m.t_ms, m.event, m.quality]), [
              [2000, "affect_state", "low"],
              [2400, "unavailable", "unavailable"],
            ], `run ${run}: closing once at 2000, recalibration revoke once at 2400: ${JSON.stringify(later)}`);
            const lowStates = later.filter((m) => m.event === "affect_state" && m.quality === "low");
            assert.equal(lowStates.length, 1, `run ${run}: no repeated low-quality affect output`);
            assert.equal(lowStates[0].t_ms, 2000);
          } else {
            // The tracking-level unavailable (last face 1900 + 1200ms grace) is a
            // different scope; each scope emits once and neither is delayed.
            assert.deepEqual(later.filter((m) => m.event === "unavailable").map((m) => m.t_ms), [2000, 3100],
              `run ${run}: expression revoke at 2000 and tracker unavailable at 3100 each once`);
            assert.equal(later.some((m) => (m.events ?? []).length > 0), false,
              `run ${run}: no repeated expression end frames`);
          }
          const duplicateEnds = r.sent.flatMap((m) => (m.events ?? [])
            .filter((e) => e.kind === "smile_onset" && eventKindState(e)[1] === "end"));
          // Low light carries the protocol-supported closing end exactly once on
          // the affect_state frame; no-face must revoke via protocol unavailable
          // (no fabricated end event), so zero outbound ends are expected there.
          assert.equal(duplicateEnds.length, scenario === "low-light" ? 1 : 0,
            `run ${run}: outbound closing event count`);
          r.dispose();
        }
      } finally {
        env.restore();
      }
    });
  }

  test(`V005 ${mode}: low light without any started/sent activity emits no fake end or new low judgment`, async () => {
    const env = installEnv();
    try {
      const r = createDeviceRunner(env, { mode });
      await r.enable();
      for (let t = 0; t <= 1900; t += 100) await r.feed(t, { values: REST });
      for (let t = 2000; t <= 2600; t += 100) await r.feed(t, { values: REST, light: 10 });
      const nonGood = r.sent.filter((m) => m.quality !== "good" || m.event === "unavailable");
      // 持续低光第 5 帧（2400ms）触发一次重校撤销（V009）；这里不伪造任何 low
      // affect_state/结束事件，也不产生第二次撤销。
      assert.deepEqual(nonGood.map((m) => [m.t_ms, m.event, m.quality]), [
        [2400, "unavailable", "unavailable"],
      ], `no active outward activity -> only recalibration revoke: ${JSON.stringify(nonGood)}`);
      assert.equal(nonGood[0].confidence, 0);
      assert.equal(nonGood[0].events, undefined, "no fake end on revoke");
      assert.equal(r.sent.some((m) => m.quality === "low"), false, "no new low-quality judgment emitted");
      assert.equal(r.states.some((s) => s.t_ms >= 2000 && (s.events ?? []).some((e) => eventKindState(e)[1] === "end")), false,
        "no end without start");
      r.dispose();
    } finally {
      env.restore();
    }
  });
}
