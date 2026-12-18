/**
 * 把 signals.js + pipeline.js + worker.classic.body.js 拼成一个 classic worker 脚本。
 *
 * 为什么需要这一步：MediaPipe 在 Worker 里靠 importScripts 加载 wasm，
 * 而 classic worker 不支持 ESM / 动态 import，所以我们的纯逻辑必须提前拼成经典脚本。
 *
 *   node vision/tools/build_worker.mjs
 *   → vision/runtime/worker.classic.js（生成物，随仓库提交，队友不需要装 node 才能跑）
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runtime = join(here, "..", "runtime");

/** 去掉 ESM 的 export 关键字与相对 import，其余原样保留。 */
function toClassic(file) {
  return readFileSync(join(runtime, file), "utf8").replace(/\r\n?/g, "\n")
    .replace(/^import\s[^;]*;\s*$/gm, "")
    .replace(/^export\s+(?=(async\s+)?function|const|let|class)/gm, "")
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, "")
    .trimEnd();
}

const parts = [
  "/** 生成文件：不要直接编辑。源文件是 signals.js + calibrate.js + emotion/*.js + emotion.js + pipeline.js + worker.classic.body.js */",
  "/* eslint-disable */",
  toClassic("signals.js"),
  "",
  toClassic("emotion/features.js"),
  "",
  toClassic("emotion/affect.js"),
  "",
  toClassic("emotion/events.js"),
  "",
  toClassic("emotion/gestures.js"),
  "",
  toClassic("emotion/rest.js"),
  "",
  toClassic("calibrate.js"),
  "",
  toClassic("emotion.js"),
  "",
  toClassic("pipeline.js"),
  "",
  toClassic("scheduler.js"),
  "",
  toClassic("worker.classic.body.js"),
  "",
];

const out = parts.join("\n");
const target = join(runtime, "worker.classic.js");
const checkOnly = process.argv.includes("--check");

if (checkOnly) {
  // 生成物必须与源文件一致：worker.classic.js 是 emotion.js 等的拼装结果，
  // 源头改了却忘记重跑本脚本，Worker 里就会跑旧逻辑（曾真实发生过）。
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current.replace(/\r\n?/g, "\n") !== out) {
    const currentLines = current ? current.split("\n").length : 0;
    console.error(
      `✗ ${target} 已过期：源文件拼装后应为 ${out.split("\n").length} 行，实际 ${currentLines} 行。\n` +
      "  请运行：node vision/tools/build_worker.mjs 并提交生成物。"
    );
    process.exit(1);
  }
  console.log(`✓ ${target} 与源文件一致（${out.split("\n").length} 行）`);
  process.exit(0);
}

writeFileSync(target, out, "utf8");

const lines = out.split("\n").length;
const leftover = /^\s*(import|export)\s/m.test(out);
console.log(`wrote ${target}  (${lines} lines, ${(out.length / 1024).toFixed(1)} KB)`);
if (leftover) {
  console.error("✗ 生成结果里还有 import/export，classic worker 会直接解析失败");
  process.exit(1);
}

// 顶层 const/let 重复声明：classic 脚本会直接 SyntaxError，而且浏览器只在 worker 里报，
// 页面表现为"打开摄像头后没有事件、也关不掉"。这里提前拦下。
const declared = new Map();
for (const match of out.matchAll(/^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/gm)) {
  const name = match[1];
  const line = out.slice(0, match.index).split("\n").length;
  if (declared.has(name)) {
    console.error(`✗ 顶层重复声明 ${name}：第 ${declared.get(name)} 行与第 ${line} 行（classic worker 会 SyntaxError）`);
    process.exit(1);
  }
  declared.set(name, line);
}
console.log("✓ 无 import/export 残留，无重复顶层声明");