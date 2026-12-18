/**
 * 生成可复现的弱表情 fixture（12 Hz，含 segment 标注）。
 *
 *   node vision/tools/make_weak_fixture.mjs
 *   → vision/tests/fixtures/weak-expression.jsonl（提交在仓库里，供对照实验复核）
 *
 * 五段：rest / weak_smile / weak_brow / strong_smile / talking，每段后回 rest。
 * 只写 12 个 AU 值，够 scoreEmotions 用；不包含画面、时间戳以外的人物信息。
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const STEP_MS = 83;

const BASE = {
  jawOpen: 0.04,
  browInnerUp: 0.03,
  browOuterUpLeft: 0.02,
  browOuterUpRight: 0.02,
  mouthSmileLeft: 0.03,
  mouthSmileRight: 0.03,
  mouthFrownLeft: 0.02,
  mouthFrownRight: 0.02,
  eyeBlinkLeft: 0.02,
  eyeBlinkRight: 0.02,
  cheekSquintLeft: 0.02,
  cheekSquintRight: 0.02,
};

let t = 0;
const frames = [];

function emit(seconds, values, segment) {
  const end = t + Math.round(seconds * 1000);
  while (t < end) {
    frames.push({
      t_ms: t,
      quality: "good",
      faceRatio: 0.11,
      brightness: 130,
      values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
      gaze: { gazeX: 0.03, gazeY: 0.02 },
      head: { yaw: 0.5, pitch: 0, roll: 0 },
      segment,
    });
    t += STEP_MS;
  }
}

emit(6, BASE, "rest");
emit(4, { ...BASE, mouthSmileLeft: 0.3, mouthSmileRight: 0.3 }, "smile");
emit(2, BASE, "rest");
emit(4, { ...BASE, browInnerUp: 0.35, browOuterUpLeft: 0.1, browOuterUpRight: 0.1 }, "brow");
emit(2, BASE, "rest");
emit(3, { ...BASE, mouthSmileLeft: 0.85, mouthSmileRight: 0.85 }, "strong_smile");
emit(2, BASE, "rest");
emit(4, { ...BASE, jawOpen: 0.55 }, "talking");
emit(2, BASE, "rest");
frames.push({ type: "stop" });

const out = join(here, "..", "tests", "fixtures", "weak-expression.jsonl");
writeFileSync(out, frames.map((f) => JSON.stringify(f)).join("\n") + "\n", "utf8");
console.log(`wrote ${out} (${frames.length} frames, ${(t / 1000).toFixed(1)} s)`);