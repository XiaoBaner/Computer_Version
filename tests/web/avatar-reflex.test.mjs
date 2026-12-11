import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTrend } from "../../web/avatar-preview/affect-trend.mjs";
import { audienceStatus, createReflex, mapAffectToExpression } from "../../web/avatar-preview/reflex.mjs";
import { createTeacherTimeline } from "../../web/avatar-preview/teacher-timeline.mjs";

test("trend captions never leak percentages or emotion words", () => {
  const samples = [
    { time: 1000, valence: -0.4 },
    { time: 2500, valence: 0.2 },
    { time: 5000, valence: 0.6 },
  ];
  const recent = buildTrend(samples, { label: "最近 12 秒" });
  const whole = buildTrend(samples, { label: "整段" });
  assert.match(recent.path, /^M/);
  assert.equal(recent.caption, "最近 12 秒 · 3 个样本");
  assert.equal(whole.caption, "整段 · 3 个样本");
  for (const text of [recent.caption, whole.caption, buildTrend([]).caption]) {
    assert.doesNotMatch(text, /[%％]/);
    assert.doesNotMatch(text, /高兴|悲伤|愤怒|情绪标签/);
  }
});

test("local reflex drives blink, nod and mirrored gaze, and records paint latency", () => {
  let now = 1000;
  const latencies = [];
  const reflex = createReflex({ now: () => now, onLatency: (mark) => latencies.push(mark) });
  const mark = reflex.observe({
    t_ms: 950, event: "model_result", quality: "good", confidence: 0.8,
    events: ["blink", "nod"], affect: { valence: -0.6, arousal: 0.7 },
  }, 1000);
  assert.deepEqual(mark.actions.sort(), ["affect", "blink", "nod"]);
  assert.equal(mark.mark, 950);

  let pose = reflex.pose(1010);
  assert.equal(pose.eyelid, "half");
  assert.equal(pose.nod, true);
  assert.equal(pose.expression, "concern");

  pose = reflex.pose(1800);
  assert.equal(pose.eyelid, "open");
  assert.equal(pose.nod, false);

  reflex.debug({ t_ms: 1200, gazeX: 0.5, gazeY: 0.2, lookingAtCamera: false }, 1200);
  const gazePose = reflex.pose(1205);
  assert.ok(gazePose.gazeX < 0);
  assert.equal(reflex.pose(2600).expression, null);

  now = 1030;
  assert.equal(reflex.recordPaint(950), 80);
  assert.equal(latencies.length, 1);
  assert.equal(latencies[0].ms, 80);
  assert.equal(mapAffectToExpression({ valence: 0.5, arousal: 0.6 }), "relief");
});

test("audience status contains no scores, jargon or emotion words", () => {
  const text = audienceStatus({ state: "waiting", expression: "concern", scene: "quiet" });
  assert.equal(text, "留白一会儿");
  assert.doesNotMatch(text, /[%％]|置信度|效价|唤醒度|高兴|悲伤/);
});

test("vision objects trigger a facial reaction at start and a confirmed nod at end", () => {
  const reflex = createReflex();
  const observe = (t_ms, item) => reflex.observe({ t_ms, quality: "good", events: [item] }, t_ms);
  const smile = { kind: "smile_onset", state: "start", start_ms: 900 };

  assert.deepEqual(observe(1050, smile)?.actions, ["expression"]);
  assert.equal(reflex.pose(1050).expression, "relief");
  assert.equal(observe(1400, { ...smile, state: "end", end_ms: 1400 }), null);
  assert.equal(reflex.pose(2250).expression, null);

  const nod = { kind: "nod", state: "end", start_ms: 2300, end_ms: 2550, duration_ms: 250 };
  assert.deepEqual(observe(2550, nod)?.actions, ["nod"]);
  assert.equal(reflex.pose(2550).nod, true);
  assert.equal(observe(3000, nod), null);
  assert.deepEqual(observe(3100, { type: "brow_flash", t_ms: 3100 })?.actions, ["expression"]);
  assert.equal(reflex.pose(3100).expression, "attentive");
});

test("teacher evidence lists real object events and earlier event formats", (t) => {
  const makeElement = () => ({
    children: [],
    dataset: {},
    append(...children) { this.children.push(...children); },
  });
  const elements = new Map();
  const previousDocument = globalThis.document;
  t.after(() => { globalThis.document = previousDocument; });
  globalThis.document = {
    createElement: makeElement,
    querySelector(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
  };
  const timeline = createTeacherTimeline({ state: { preparing: "准备回应" } });
  timeline.observation({
    quality: "good",
    events: [
      { kind: "smile_onset", state: "start", start_ms: 900 },
      { kind: "nod", state: "end", start_ms: 780, end_ms: 1000 },
      { type: "lip_press" },
      "blink",
    ],
  });
  timeline.event("收", { type: "turn.state", turn_id: "R1", state: "preparing", reason: "final_input" }, "handle");
  const [row] = elements.get("#turn-evidence").children;
  const [details] = row.children;
  const [, fields] = details.children;
  const [term, value] = fields.children;
  assert.equal(term.textContent, "可见动作");
  assert.equal(value.textContent, "微笑开始、点头、抿唇、眨眼（浏览器同期观察）");
});

test("local mouth pause nods once and an unavailable frame breaks the transition", () => {
  const reflex = createReflex();
  const frame = { face: true, quality: "good" };
  reflex.debug({ ...frame, mouthActive: true }, 100);
  assert.deepEqual(reflex.debug({ ...frame, mouthActive: false }, 180).actions, ["nod", "mouth_pause"]);
  assert.equal(reflex.debug({ ...frame, mouthActive: false }, 200), null);
  reflex.debug({ ...frame, mouthActive: true }, 700);
  reflex.debug({ face: false, quality: "unavailable" }, 780);
  assert.equal(reflex.debug({ ...frame, mouthActive: false }, 900), null);
  reflex.observe({ quality: "good", events: ["blink"] }, 1000);
  assert.equal(reflex.pose(999).eyelid, "open");
  assert.equal(reflex.pose(1000).eyelid, "half");
  assert.equal(reflex.nextChange(1000), 1036);
  assert.equal(reflex.pose(1036).eyelid, "closed");
  assert.equal(reflex.nextChange(1036), 1084);
  assert.equal(reflex.pose(1084).eyelid, "half");
  assert.equal(reflex.nextChange(1084), 1145);
  assert.equal(reflex.pose(1145).eyelid, "open");
});
