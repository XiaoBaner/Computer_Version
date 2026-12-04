/**
 * 生成视觉扩展帧，供 Python 契约回放及 WebSocket 贯通测试使用。
 *
 *   node vision/tools/make_v2_frames.mjs
 *   → vision/tests/fixtures/v2-frames.jsonl
 *
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createEmotionTracker } from "../runtime/emotion.js";
import { toAffectStateFrame } from "../runtime/emit.js";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "tests", "fixtures");
mkdirSync(outDir, { recursive: true });

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
const tracker = createEmotionTracker({ intervalMs: 0, minScore: 0.2 });
const state = {
  ...tracker.update(blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]), 1000, "good"),
  quality: "good",
};

const frames = [
  toAffectStateFrame(state, { sessionId: "S-v2-check", seq: 0 }),
  {
    v: 1,
    type: "vision.event",
    session_id: "S-v2-check",
    seq: 1,
    t_ms: 1080,
    event: "model_result",
    quality: "good",
    confidence: 0.9,
    labels: [],
    model_version: "blendshape-au-v1",
    emission_status: "unknown",
    classification_status: "unknown",
  },
];

const target = join(outDir, "v2-frames.jsonl");
writeFileSync(target, frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", "utf8");
console.log(`wrote ${target}  (${frames.length} frames)`);
