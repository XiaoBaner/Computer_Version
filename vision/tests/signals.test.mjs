import test from "node:test";
import assert from "node:assert/strict";

import {
  assessQuality,
  blendshapeMap,
  createSignalTracker,
  DEFAULT_THRESHOLDS,
  eyeGaze,
  faceBox,
  headPose,
  mouthActivity,
} from "../runtime/signals.js";

/** 只统计"开始"事件：end 事件同样是 head_turn，但不该计入"转了几次" */
const isHeadStart = (item) => Boolean(item) && item.event === "head_turn" && item.phase !== "end";

/** 造一份"正面、居中、正常大小"的关键点，再按需要改个别点。 */
function centeredFace(overrides = {}) {
  const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  points[1] = { x: 0.5, y: 0.55 }; // noseTip
  points[10] = { x: 0.5, y: 0.3 }; // forehead
  points[152] = { x: 0.5, y: 0.78 }; // chin
  points[33] = { x: 0.38, y: 0.45 }; // leftEyeOuter
  points[133] = { x: 0.46, y: 0.45 }; // leftEyeInner
  points[362] = { x: 0.54, y: 0.45 }; // rightEyeInner
  points[263] = { x: 0.62, y: 0.45 }; // rightEyeOuter
  return Object.assign(points, overrides);
}

function blend(pairs) {
  return [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
}

test("blendshapeMap 把 Categories[] 拍平成名字到分数", () => {
  const map = blendshapeMap(blend([["jawOpen", 0.4], ["mouthClose", 0.1]]));
  assert.equal(map.jawOpen, 0.4);
  assert.equal(map.mouthClose, 0.1);
  assert.equal(blendshapeMap(null).jawOpen ?? 0, 0);
  assert.equal(blendshapeMap([]).jawOpen ?? 0, 0);
});

test("mouthActivity：张嘴比静默高一个量级", () => {
  const quiet = mouthActivity(blendshapeMap(blend([["jawOpen", 0.005], ["mouthClose", 0.9]])));
  const talking = mouthActivity(blendshapeMap(blend([["jawOpen", 0.55], ["mouthFunnel", 0.2]])));
  assert.ok(talking > quiet * 5, `talking=${talking} quiet=${quiet}`);
  assert.ok(talking <= 1 && quiet >= 0);
});

test("faceBox 与人脸面积比例", () => {
  const box = faceBox(centeredFace());
  assert.ok(box.area > DEFAULT_THRESHOLDS.minFaceRatio);
  assert.equal(faceBox([]), null);
  assert.equal(faceBox(null), null);
});

test("headPose：鼻尖右移给出正偏航，回正给出接近 0", () => {
  const straight = headPose(centeredFace());
  assert.ok(Math.abs(straight.yaw) < 0.05, `straight yaw=${straight.yaw}`);

  const turned = centeredFace({ 1: { x: 0.60, y: 0.55 } });
  const pose = headPose(turned);
  assert.ok(pose.yaw > DEFAULT_THRESHOLDS.yawOn, `turned yaw=${pose.yaw}`);
});

test("assessQuality：无点=unavailable，脸太小/太暗/侧过去=low，正常=good", () => {
  assert.equal(assessQuality({ landmarks: null }).quality, "unavailable");
  assert.equal(assessQuality({ landmarks: centeredFace() }).quality, "good");

  const tiny = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  assert.equal(assessQuality({ landmarks: tiny }).quality, "low");

  const dark = assessQuality({ landmarks: centeredFace(), brightness: 10 });
  assert.equal(dark.quality, "low");
  assert.ok(dark.reasons.includes("too_dark"));

  const side = assessQuality({ landmarks: centeredFace({ 1: { x: 0.60, y: 0.55 } }) });
  assert.equal(side.quality, "low");
  assert.ok(side.reasons.includes("turned_away"));
});

test("assessQuality：过曝逐帧也判 low，不只在校准期判", () => {
  const bright = assessQuality({ landmarks: centeredFace(), brightness: 240 });
  assert.equal(bright.quality, "low");
  assert.ok(bright.reasons.includes("too_bright"));
  // 边界内仍算 good
  const atLimit = assessQuality({ landmarks: centeredFace(), brightness: 210 });
  assert.equal(atLimit.quality, "good");
});

test("tracker：持续张嘴只按冷却间隔发事件，而不是每帧一条", () => {
  const tracker = createSignalTracker();
  const talking = { landmarks: centeredFace(), blendshapes: blend([["jawOpen", 0.6]]), brightness: 120 };
  const emitted = [];
  for (let t = 0; t <= 1000; t += 40) {
    const observation = tracker.push({ ...talking, t_ms: t });
    if (observation) emitted.push(observation);
  }
  assert.ok(emitted.length >= 1, "至少发一条");
  assert.ok(emitted.length <= 4, `1000ms 内不应超过 4 条，实际 ${emitted.length}`);
  for (const observation of emitted) {
    assert.equal(observation.event, "mouth_motion");
    assert.equal(observation.quality, "good");
    assert.ok(observation.confidence > 0 && observation.confidence <= 1);
  }
});

test("tracker：无人脸超过宽限期只报一次 unavailable，脸回来后重新计时", () => {
  const tracker = createSignalTracker({ thresholds: { faceGraceMs: 400 } });
  const none = { landmarks: null, blendshapes: null, brightness: null };
  const first = [];
  for (let t = 0; t <= 1200; t += 100) {
    const observation = tracker.push({ ...none, t_ms: t });
    if (observation) first.push(observation);
  }
  assert.equal(first.length, 1);
  assert.deepEqual(first[0], { t_ms: 400, event: "unavailable", quality: "unavailable", confidence: 0 });

  // 人脸回来且稳定 >= faceStableMs(600ms) → 再消失时才会重报
  for (let t = 1300; t <= 2000; t += 100) {
    tracker.push({ t_ms: t, landmarks: centeredFace(), blendshapes: blend([["jawOpen", 0.1]]), brightness: 120 });
  }
  const again = [];
  for (let t = 2100; t <= 4200; t += 100) {
    const observation = tracker.push({ ...none, t_ms: t });
    if (observation) again.push(observation);
  }
  assert.equal(again.length, 1, "人脸稳定回来后再离开，应重报一次");
});

test("tracker：转头只在跨越阈值时发一条", () => {
  const tracker = createSignalTracker();
  const base = { blendshapes: blend([["jawOpen", 0.005]]), brightness: 120 };
  const emitted = [];
  // 先正脸几帧建立"保持姿势"的参考，再转过去
  for (let t = 0; t <= 150; t += 50) {
    tracker.push({ ...base, landmarks: centeredFace(), t_ms: t });
  }
  for (let t = 200; t <= 600; t += 50) {
    const landmarks = centeredFace({ 1: { x: 0.62, y: 0.55 } });
    const observation = tracker.push({ ...base, landmarks, t_ms: t });
    if (observation) emitted.push(observation);
  }
  assert.equal(emitted.length, 1, `一次转头应发 1 条，实际 ${emitted.length}`);
  assert.equal(emitted[0].event, "head_turn");
});

test("tracker：静默残余（jawOpen≈0.03）不应产生任何事件", () => {
  const tracker = createSignalTracker();
  const base = { landmarks: centeredFace(), brightness: 120 };
  const emitted = [];
  for (let t = 0; t <= 3000; t += 80) {
    // 实测里静默时的残余量级：jawOpen 0.02–0.05、mouthClose 很高
    const observation = tracker.push({ ...base, t_ms: t, blendshapes: blend([["jawOpen", 0.03], ["mouthClose", 0.85]]) });
    if (observation) emitted.push(observation);
  }
  assert.equal(emitted.length, 0, `静默不该出事件，实际 ${emitted.length} 条：${JSON.stringify(emitted[0])}`);
});

test("tracker：单帧尖峰不触发（消抖要连续两帧）", () => {
  const tracker = createSignalTracker();
  const base = { landmarks: centeredFace(), brightness: 120 };
  const emitted = [];
  const spikes = [[0.62], [0.03], [0.03], [0.03], [0.03]];
  spikes.forEach(([jawOpen], index) => {
    const observation = tracker.push({ ...base, t_ms: index * 80, blendshapes: blend([["jawOpen", jawOpen]]) });
    if (observation) emitted.push(observation);
  });
  assert.equal(emitted.length, 0, "单帧尖峰不该触发");
});

test("tracker：连续两帧超阈才触发", () => {
  const tracker = createSignalTracker();
  const base = { landmarks: centeredFace(), brightness: 120 };
  const emitted = [];
  for (let index = 0; index < 4; index += 1) {
    const observation = tracker.push({ ...base, t_ms: index * 80, blendshapes: blend([["jawOpen", 0.55]]) });
    if (observation) emitted.push(observation);
  }
  assert.equal(emitted.length, 1, "应正好触发一次");
  assert.ok(emitted[0].confidence > 0.3, `confidence 应接近真实活动量，实际 ${emitted[0].confidence}`);
});

test("tracker.debug 暴露判据依据（M4）", () => {
  const tracker = createSignalTracker();
  const base = { landmarks: centeredFace(), blendshapes: blend([["jawOpen", 0.6]]), brightness: 130 };

  tracker.push({ ...base, t_ms: 100 });
  const talking = tracker.debug();
  assert.equal(talking.face, true);
  assert.equal(talking.quality, "good");
  assert.ok(talking.raw > 0.4, `raw=${talking.raw}`);
  assert.deepEqual(talking.reasons, []);

  // 太暗 → quality 变 low 且 reasons 写明原因
  tracker.push({ ...base, t_ms: 200, brightness: 5 });
  const dark = tracker.debug();
  assert.equal(dark.quality, "low");
  assert.ok(dark.reasons.includes("too_dark"), JSON.stringify(dark.reasons));

  // 无人脸 → reasons 为 no_face
  tracker.push({ t_ms: 300, landmarks: null, blendshapes: null, brightness: null });
  const none = tracker.debug();
  assert.equal(none.face, false);
  assert.deepEqual(none.reasons, ["no_face"]);
  assert.equal(none.quality, "unavailable");
});

test("eyeGaze：虹膜居中≈0，整体偏移给出方向，缺虹膜返回 null", () => {
  // 把虹膜放到两眼框中心
  const base = centeredFace({
    468: { x: 0.42, y: 0.45 }, // 左眼框中心 (0.38+0.46)/2
    473: { x: 0.58, y: 0.45 }, // 右眼框中心 (0.54+0.62)/2
    159: { x: 0.42, y: 0.43 },
    145: { x: 0.42, y: 0.47 },
    386: { x: 0.58, y: 0.43 },
    374: { x: 0.58, y: 0.47 },
  });
  const centered = eyeGaze(base);
  assert.ok(Math.abs(centered.gazeX) < 0.05, `centered gazeX=${centered.gazeX}`);

  const shifted = eyeGaze({ ...base, 468: { x: 0.44, y: 0.45 }, 473: { x: 0.6, y: 0.45 } });
  assert.ok(shifted.gazeX > 0.2, `shifted gazeX=${shifted.gazeX}`);

  const noIris = centeredFace();
  noIris[468] = undefined;
  assert.equal(eyeGaze(noIris), null);
});

test("tracker.debug 给出视线代理与滑窗口统计（M3/M5）", () => {
  const tracker = createSignalTracker({ thresholds: { windowMs: 300 } });
  const base = centeredFace({
    468: { x: 0.42, y: 0.45 },
    473: { x: 0.58, y: 0.45 },
    159: { x: 0.42, y: 0.43 },
    145: { x: 0.42, y: 0.47 },
    386: { x: 0.58, y: 0.43 },
    374: { x: 0.58, y: 0.47 },
  });

  tracker.push({ t_ms: 0, landmarks: base, blendshapes: blend([["jawOpen", 0.5]]), brightness: 130 });
  const first = tracker.debug();
  assert.equal(first.lookingAtCamera, true);
  assert.ok(Math.abs(first.gazeX) < 0.05);
  assert.equal(first.window.frames, 1);
  assert.equal(first.window.activeRatio, 1);

  // 静默帧进窗口后 activeRatio 下降
  tracker.push({ t_ms: 100, landmarks: base, blendshapes: blend([["jawOpen", 0.0]]), brightness: 130 });
  const second = tracker.debug();
  assert.equal(second.window.frames, 2);
  assert.ok(second.window.activeRatio < 1);

  // 超过窗口长度的旧帧被丢弃
  tracker.push({ t_ms: 1000, landmarks: base, blendshapes: blend([["jawOpen", 0.0]]), brightness: 130 });
  const third = tracker.debug();
  assert.equal(third.window.frames, 1, JSON.stringify(third.window));
});

test("自适应基线：静息就有 0.15 的人，不动也不再报 mouth_motion", () => {
  const tracker = createSignalTracker();
  const base = { landmarks: centeredFace(), brightness: 130 };
  const emitted = [];
  for (let t = 0; t <= 3000; t += 80) {
    const observation = tracker.push({ ...base, t_ms: t, blendshapes: blend([["jawOpen", 0.15]]) });
    if (observation) emitted.push(observation);
  }
  assert.equal(emitted.length, 0, `静息 0.15 不该触发，实际 ${emitted.length} 条`);
  const debug = tracker.debug();
  assert.ok(debug.mouthFloor >= 0.1, `基线应被抬高，实际 ${debug.mouthFloor}`);
  assert.ok(debug.mouthGateOn > 0.15, `起判点应高于静息，实际 ${debug.mouthGateOn}`);
});

test("自适应基线：抬高起判点后，正常说话仍然触发", () => {
  const tracker = createSignalTracker();
  const base = { landmarks: centeredFace(), brightness: 130 };
  // 先静息 1.5 s 建立基线
  for (let t = 0; t <= 1500; t += 80) {
    tracker.push({ ...base, t_ms: t, blendshapes: blend([["jawOpen", 0.15]]) });
  }
  const emitted = [];
  for (let t = 1600; t <= 2000; t += 80) {
    const observation = tracker.push({ ...base, t_ms: t, blendshapes: blend([["jawOpen", 0.55]]) });
    if (observation) emitted.push(observation);
  }
  assert.ok(emitted.length >= 1, "说话时应当触发");
  assert.ok(emitted[0].confidence > 0.4);
});

test("unavailable 抖动抑制：人脸反复闪断只报一次", () => {
  const tracker = createSignalTracker();
  const face = { landmarks: centeredFace(), blendshapes: blend([["jawOpen", 0.02]]), brightness: 130 };
  const none = { landmarks: null, blendshapes: null, brightness: null };
  const emitted = [];
  const push = (t, frame) => {
    const observation = tracker.push({ ...frame, t_ms: t });
    if (observation) emitted.push(observation);
  };

  for (let t = 0; t <= 1000; t += 100) push(t, face); // 稳定有脸
  for (let t = 1100; t <= 2400; t += 100) push(t, none); // 丢掉 → 报一次
  push(2500, face); // 短暂回来 100ms（不足 faceStableMs）
  push(2600, none);
  for (let t = 2700; t <= 6000; t += 100) push(t, none); // 再次丢掉，但被冷却挡住

  const unavailables = emitted.filter((item) => item.event === "unavailable");
  assert.equal(unavailables.length, 1, `应只报 1 次，实际 ${unavailables.length} 次`);
});

test("tracker.pushModelResult 强制 model_version 与非空 labels", () => {
  const tracker = createSignalTracker();
  assert.throws(() => tracker.pushModelResult({ t_ms: 10, labels: [], model_version: "v1" }));
  assert.throws(() => tracker.pushModelResult({ t_ms: 10, labels: [{ label_id: "a", score: 0.5 }] }));

  const observation = tracker.pushModelResult({
    t_ms: 10,
    labels: [{ label_id: "smile", score: 0.9123 }],
    model_version: "face8-v2@sha256:abc",
  });
  assert.equal(observation.event, "model_result");
  assert.equal(observation.model_version, "face8-v2@sha256:abc");
  // main 上的实现保留原始分数（不再四舍五入到 3 位）
  assert.deepEqual(observation.labels, [{ label_id: "smile", score: 0.9123 }]);
  assert.equal(observation.confidence, 0.9123);
});

test("个人偏航基线：天生偏头的人不再被误判成转头", () => {
  const shifted = centeredFace();
  shifted[1] = { x: 0.62, y: 0.55 };
  const yaw = headPose(shifted).yaw;
  assert.ok(Math.abs(yaw) > DEFAULT_THRESHOLDS.yawOn, "测试用的脸应确实超过阈值");

  // 无基线：判 low，并在连续两帧后报 head_turn
  const raw = createSignalTracker();
  const base = { landmarks: shifted, blendshapes: blend([["jawOpen", 0.02]]), brightness: 130 };
  raw.push({ ...base, t_ms: 0 });
  assert.equal(raw.debug().quality, "low", "未校准时正脸也会被判偏头");

  // 有基线：质量回到 good，且不报 head_turn
  const tuned = createSignalTracker();
  tuned.setYawBaseline(yaw);
  const emitted = [];
  for (let t = 0; t <= 2000; t += 80) {
    const observation = tuned.push({ ...base, t_ms: t });
    if (observation) emitted.push(observation);
  }
  assert.equal(tuned.debug().quality, "good", "设基线后应为 good");
  assert.equal(emitted.filter((item) => isHeadStart(item)).length, 0, "不该再报转头");
});

test("转头：小幅单帧尖峰要两帧才触发，大幅快速转头一帧就触发", () => {
  // 小幅：偏移刚过起判（0.16），单帧不算，连续两帧才算
  const small = centeredFace({ 1: { x: 0.522, y: 0.55 } });
  const smallTracker = createSignalTracker();
  const base = { blendshapes: blend([["jawOpen", 0.02]]), brightness: 130 };
  for (let t = 0; t <= 150; t += 50) {
    smallTracker.push({ ...base, landmarks: centeredFace(), t_ms: t });
  }
  assert.equal(smallTracker.push({ ...base, landmarks: small, t_ms: 200 }), null, "单帧小幅不算转头");
  assert.equal(smallTracker.push({ ...base, landmarks: small, t_ms: 280 })?.event, "head_turn");

  // 大幅快速：一帧就够（角速度兜底）
  const fast = centeredFace({ 1: { x: 0.62, y: 0.55 } });
  const fastTracker = createSignalTracker();
  for (let t = 0; t <= 150; t += 50) {
    fastTracker.push({ ...base, landmarks: centeredFace(), t_ms: t });
  }
  assert.equal(fastTracker.push({ ...base, landmarks: fast, t_ms: 200 })?.event, "head_turn", "快速转头应立刻触发");
});

test("转头：一直偏着头也只在跨越时发一条，不再按冷却刷屏", () => {
  const shifted = centeredFace({ 1: { x: 0.62, y: 0.55 } });
  const base = { blendshapes: blend([["jawOpen", 0.02]]), brightness: 130 };
  const tracker = createSignalTracker();
  for (let t = 0; t <= 150; t += 50) {
    tracker.push({ ...base, landmarks: centeredFace(), t_ms: t });
  }
  const emitted = [];
  for (let t = 200; t <= 3000; t += 80) {
    const observation = tracker.push({ ...base, landmarks: shifted, t_ms: t });
    if (isHeadStart(observation)) emitted.push(observation);
  }
  assert.equal(emitted.length, 1, `持续偏头 3 秒应只发 1 条，实际 ${emitted.length} 条`);
});

test("转头两下：左转一次、右转一次，应各发一条", () => {
  const at = (noseX) => centeredFace({ 1: { x: noseX, y: 0.55 } });
  const tracker = createSignalTracker();
  const feed = (noseX, t) => tracker.push({
    t_ms: t,
    landmarks: at(noseX),
    blendshapes: blend([["jawOpen", 0.02]]),
    brightness: 130,
  });
  const emitted = [];
  const run = (noseX, from, to) => {
    for (let t = from; t <= to; t += 80) {
      const observation = feed(noseX, t);
      if (isHeadStart(observation)) emitted.push(t);
    }
  };
  run(0.5, 0, 160);    // 正脸打底
  run(0.62, 240, 560); // 向右转
  run(0.5, 640, 800);  // 回正
  run(0.38, 880, 1200); // 向左转
  assert.equal(emitted.length, 2, "应发 2 条，实际 " + emitted.length + " 条：" + emitted);
});

test("连续左右扫头：每换一次向都要记一条，不需要停下来", () => {
  const at = (noseX) => centeredFace({ 1: { x: noseX, y: 0.55 } });
  const tracker = createSignalTracker();
  const base = { blendshapes: blend([["jawOpen", 0.02]]), brightness: 130 };
  const emitted = [];

  // 模拟连续扫动：每次经过 2–3 帧到达另一侧，中间不停顿
  const path = [0.5, 0.56, 0.62, 0.68, 0.62, 0.56, 0.5, 0.44, 0.38, 0.32, 0.38, 0.44, 0.5, 0.56, 0.62, 0.68];
  let t = 0;
  for (let round = 0; round < 2; round += 1) {
    for (const noseX of path) {
      const observation = tracker.push({ ...base, landmarks: at(noseX), t_ms: t });
      if (isHeadStart(observation)) emitted.push({ t, noseX });
      t += 80;
    }
  }

  // 两轮扫动 = 至少 4 次换向，应各记一条（允许边界少一条，但不能只有 1 条）
  assert.ok(emitted.length >= 3, "连续扫头应每换向记一条，实际 " + emitted.length + " 条：" + JSON.stringify(emitted));
});
