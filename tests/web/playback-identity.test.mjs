import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTelemetry } from "../../web/avatar-preview/v4/telemetry.mjs";
import { createPlaybackTracker } from "../../web/avatar-preview/v4/playback-timing.mjs";

// T019：首播端点只写一次（合法 0 不覆盖）；第二轮已启动后，旧轮迟到的
// started/ended/测量/首包不污染第二轮也不回填旧轮；未测保持 null 并写原因；
// 禁止用当前时间回填，也禁止把负值截成 0。
const PLAYBACK = "reply.playback";
const receipt = (turn, sentence, state, tMs) => ({
  type: PLAYBACK, turn_id: turn, sentence_id: sentence, state, ...(tMs === undefined ? {} : { t_ms: tMs }),
});
const findTurn = (snap, id) => snap.turns.find((item) => item.turnId === id);
const findSentence = (snap, turn, id) => snap.sentences.find((item) => item.turnId === turn && item.sentenceId === id);

function scenario() {
  let clock = 500;
  const telemetry = createTelemetry({ now: () => clock });
  const tracker = createPlaybackTracker(telemetry, { now: () => clock });

  // 第一轮：第一句回调恰好在时间 0（合法的 0）。
  clock = 400;
  tracker.started("T1", "s0", 0);
  telemetry.turn("T1", { submitAt: 0 });
  // 重复 started 回执：首个信号 35 不被后来的 99 覆盖。
  tracker.receipt(receipt("T1", "s0", "started", 35));
  tracker.receipt(receipt("T1", "s0", "started", 35));
  tracker.receipt(receipt("T1", "s0", "started", 99));
  // 迟到的测量与迟到的新回调：合法 0 不被 1232 覆盖。
  clock = 1500;
  telemetry.turn("T1", { playbackStartedAt: 1232 });
  tracker.started("T1", "s1", 1232);
  tracker.started("T1", "s0", 48);

  // 第二轮已启动。
  clock = 2000;
  tracker.started("T2", "s0", 1800);
  telemetry.turn("T2", { submitAt: 1700 });
  // 第二轮首包与首声（不应被第一轮的任何数值污染）。
  clock = 1750;
  tracker.firstPacket("T2", 1750);
  clock = 1900;
  tracker.receipt(receipt("T2", "s0", "started", 1810));

  // 旧轮迟到的 ended / started / 测量 / 首包都在第二轮启动之后到达。
  clock = 2600;
  const lateEnded = tracker.receipt(receipt("T1", "s0", "ended", 2000));
  const lateStarted = tracker.receipt(receipt("T1", "s1", "started", 2300));
  const latePacket = tracker.firstPacket("T1", 2500);
  tracker.receipt(receipt("T1", "s0", "shown", 2600));

  // 第二轮正常结束，随后第三轮只有文字、从未出声（未测保持 null）。
  clock = 3000;
  tracker.receipt(receipt("T2", "s0", "ended", 2990));
  tracker.close("T2");
  clock = 3500;
  telemetry.turn("T3", { submitAt: 3400, firstTextAt: 3450, captionShownAt: 3460 });
  tracker.receipt(receipt("T3", "s0", "shown", 3460), 3460);
  tracker.receipt(receipt("T3", "s0", "failed", 3470), 3470);

  return { telemetry, tracker, snapshot: telemetry.snapshot(), lateEnded, lateStarted, latePacket };
}

test("T019 legal zero stays and late old-round callbacks never pollute the second round", () => {
  for (let run = 0; run < 10; run += 1) {
    const { tracker, snapshot, lateEnded, lateStarted, latePacket } = scenario();
    const label = `run ${run}`;

    // 合法 0 不被覆盖。
    const t1 = findTurn(snapshot, "T1");
    assert.ok(t1, `${label}: T1 recorded`);
    assert.strictEqual(t1.playbackStartedAt, 0, `${label}: legal 0 kept`);
    assert.strictEqual(t1.firstSignalAt, 35, `${label}: first signal 35 kept`);
    assert.equal(t1.submitAt, 0, `${label}: submit 0 kept`);
    assert.equal(t1.playbackSentence, "s0");
    assert.equal(t1.latency.firstTextToPlayback, null, `${label}: unmeasured end stays null`);

    // 重复 started 只记一次，重复计数 +1，不写第二个 started。
    const s0 = findSentence(snapshot, "T1", "s0");
    assert.deepEqual(s0.counts, { started: 1, shown: 1 }, `${label}: only one started + late shown`);
    assert.equal(s0.duplicates, 2, `${label}: two duplicate started receipts`);
    const startedCallbacks = s0.callbacks.filter((cb) => cb.state === "started");
    assert.equal(startedCallbacks.length, 1);
    assert.equal(startedCallbacks[0].at, 400, `${label}: callback local clock`);
    assert.equal(startedCallbacks[0].signalAt, 35, `${label}: real first signal kept`);

    // 旧 ended 在第二轮启动后被拒：不写回调，只留缺失原因。
    assert.equal(lateEnded, null, `${label}: old ended rejected`);
    assert.equal(lateStarted, null, `${label}: old started rejected`);
    assert.equal(latePacket, null, `${label}: old first packet rejected`);
    assert.equal(s0.counts.ended, undefined, `${label}: old ended not recorded`);
    assert.equal(s0.missing.ended, "late_after_turn_switch", `${label}: ended missing reason`);
    assert.equal(s0.missing.cancelled, "not_received", `${label}: cancelled missing reason`);
    assert.equal(s0.missing.started, null, `${label}: started present`);

    // 旧轮迟到 started 不复活新句。
    const s1 = findSentence(snapshot, "T1", "s1");
    assert.deepEqual(s1.counts, {}, `${label}: late started not recorded`);
    assert.equal(s1.missing.started, "late_after_turn_switch");
    assert.equal(s1.missing.ended, "not_received");
    assert.equal(s1.missing.cancelled, "not_received");
    assert.equal(s1.started, null);

    // 旧轮迟到的首包和测量不写入旧轮，也不污染第二轮。
    assert.equal(t1.firstAudioAt, undefined, `${label}: old first packet not backfilled`);
    assert.equal(t1.missing.firstAudioAt, "late_after_turn_switch", `${label}: old packet missing reason`);

    // 第二轮数值全部来自第二轮自己的关联键。
    const t2 = findTurn(snapshot, "T2");
    assert.equal(t2.playbackStartedAt, 1800, `${label}: T2 own first playback`);
    assert.equal(t2.firstAudioAt, 1750, `${label}: T2 own first packet`);
    assert.equal(t2.firstSignalAt, 1810, `${label}: T2 own first signal`);
    assert.equal(t2.latency.firstAudioToPlayback, 50, `${label}: T2 own latency`);
    const t2s0 = findSentence(snapshot, "T2", "s0");
    assert.deepEqual(t2s0.counts, { started: 1, ended: 1 }, `${label}: T2 s0 once each`);
    assert.equal(t2s0.started.at, 1900);
    assert.equal(t2s0.started.signalAt, 1810);
    assert.equal(t2s0.ended.at, 3000);
    assert.equal(t2s0.missing.started, null);
    assert.equal(t2s0.missing.ended, null);
    assert.equal(t2s0.missing.cancelled, "not_received");
    assert.equal(t2.duplicates, undefined);

    // 只有文字的第三轮：首声/首包保持 null 并有未测原因，纯文字不伪造首声。
    const t3 = findTurn(snapshot, "T3");
    assert.equal(t3.playbackStartedAt, undefined, `${label}: text-only no first playback`);
    assert.equal(t3.missing.playbackStartedAt, "not_measured");
    assert.equal(t3.missing.firstSignalAt, "not_measured");
    assert.equal(t3.missing.firstAudioAt, "not_measured");
    assert.equal(t3.latency.firstAudioToPlayback, null);
    const t3s0 = findSentence(snapshot, "T3", "s0");
    assert.deepEqual(t3s0.counts, { shown: 1, failed: 1 });
    assert.equal(t3s0.started, null);
    assert.equal(t3s0.shown.at, 3460);
    assert.equal(t3s0.shown.signalAt, undefined);
    assert.equal(t3s0.failed.at, 3470);

    // 关闭当前轮后旧轮才是无主：不记录播放回调。
    tracker.close("T2");
    assert.equal(tracker.activeTurn(), null);
  }
});

test("T019 missing/negative callback times stay null with reasons, never backfilled or clamped", () => {
  let clock = 900;
  const telemetry = createTelemetry({ now: () => clock });
  const tracker = createPlaybackTracker(telemetry, { now: () => clock });

  // 负值不截成 0，也不用当前时间 900 回填。
  assert.equal(tracker.started("T4", "s0", -5), null);
  assert.equal(tracker.started("T4", "s0", NaN), null);
  let snap = telemetry.snapshot();
  assert.equal(findTurn(snap, "T4").playbackStartedAt, undefined, "invalid never written");
  assert.equal(findTurn(snap, "T4").missing.playbackStartedAt, "negative_value", "first cause kept");
  // 缺省回调时钟走本地真实时钟 900（合法）。
  assert.ok(tracker.started("T4", "s0"));
  snap = telemetry.snapshot();
  let t4 = findTurn(snap, "T4");
  assert.equal(t4.playbackStartedAt, 900, "default clock used when argument omitted");

  // 新轮 T5：显式缺失/非法回调时间。
  const bad = createTelemetry({ now: () => 900 });
  const badTracker = createPlaybackTracker(bad, { now: () => 900 });
  assert.equal(badTracker.started("T5", "s0", -5), null);
  assert.equal(badTracker.started("T5", "s0", NaN), null);
  assert.equal(badTracker.started("T5", "s0", null), null);
  assert.equal(badTracker.started("T5", "", 123), null);
  snap = bad.snapshot();
  let t5 = findTurn(snap, "T5");
  assert.equal(t5.playbackStartedAt, undefined, "no backfill or clamp to zero");
  assert.equal(t5.missing.playbackStartedAt, "negative_value", "first cause kept");
  assert.equal(t5.playbackSentence, undefined);

  // 缺失 sentence_id 记原因。
  const bad2 = createTelemetry({ now: () => 900 });
  const bad2Tracker = createPlaybackTracker(bad2, { now: () => 900 });
  bad2Tracker.started("T6", "", 123);
  assert.equal(findTurn(bad2.snapshot(), "T6").missing.playbackStartedAt, "missing_sentence_id");
  // 之后合法 0 仍可写入。
  bad2Tracker.started("T6", "s0", 0);
  t5 = findTurn(bad2.snapshot(), "T6");
  assert.strictEqual(t5.playbackStartedAt, 0);
  assert.equal(t5.playbackSentence, "s0");

  // 负的 t_ms 不截成 0：turn.firstSignalAt 缺测并写原因，句子回调保留缺失原因。
  clock = 950;
  tracker.receipt(receipt("T4", "s1", "started", -7), 950);
  snap = telemetry.snapshot();
  t4 = findTurn(snap, "T4");
  assert.equal(t4.firstSignalAt, undefined, "negative signal not clamped");
  assert.equal(t4.missing.firstSignalAt, "negative_value");
  const s1 = findSentence(snap, "T4", "s1");
  assert.equal(s1.counts.started, 1);
  assert.equal(s1.started.signalAt, undefined);
  assert.equal(s1.started.tMs, undefined);
  assert.equal(s1.started.missingSignalAt, "negative_value");

  // 缺失 t_ms：turn 与句子都写缺失原因。
  tracker.receipt(receipt("T4", "s2", "started"), 960);
  snap = telemetry.snapshot();
  const s2 = findSentence(snap, "T4", "s2");
  assert.equal(s2.started.missingSignalAt, "missing_callback_time");
  assert.equal(s2.started.at, 960);

  // 回执缺少本地回调时钟：at 为 null 并写原因，不回填当前时间。
  clock = 2000;
  tracker.receipt(receipt("T4", "s3", "shown", 100), null);
  tracker.receipt(receipt("T4", "s4", "shown"), undefined); // 默认用时钟 2000
  const s3 = findSentence(telemetry.snapshot(), "T4", "s3");
  assert.equal(s3.shown.at, null, "no backfill for missing callback time");
  assert.equal(s3.shown.missingAt, "missing_callback_time");
  const s4 = findSentence(telemetry.snapshot(), "T4", "s4");
  assert.equal(s4.shown.at, 2000);
  // 合法的 0 回调时间不被当成空值。
  tracker.receipt(receipt("T4", "s5", "shown", 0), 0);
  const s5 = findSentence(telemetry.snapshot(), "T4", "s5");
  assert.strictEqual(s5.shown.at, 0);
  assert.strictEqual(s5.shown.tMs, 0);
  // 纯 shown 回执不伪造首声。
  assert.equal(findTurn(telemetry.snapshot(), "T4").playbackStartedAt, 900);
});

test("T019 live bridge routes first packets through the tracker and closes finished rounds", () => {
  const source = readFileSync(new URL("../../web/avatar-preview/v4/live.mjs", import.meta.url), "utf8");
  assert.match(source, /playbackTracker\.firstPacket\(tid, at\)/);
  assert.match(source, /playbackTracker\.close\(tid\)/);
  assert.match(source, /playbackTracker\.reset\(\)/);
  assert.doesNotMatch(source, /rec\.firstAudioAt = at/);
});
