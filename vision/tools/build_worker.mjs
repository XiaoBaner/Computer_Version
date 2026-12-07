/**
 * 把 signals.js + pipeline.js + worker.classic.body.js 拼成一个 classic worker 脚本。
 *
 * 为什么需要这一步：MediaPipe 在 Worker 里靠 importScripts 加载 wasm，
 * 而 classic worker 不支持 ESM / 动态 import，所以我们的纯逻辑必须提前拼成经典脚本。
 *
 *   node vision/tools/build_worker.mjs
 *   → vision/runtime/worker.classic.js（生成物，随仓库提交，队友不需要装 node 才能跑）
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runtime = join(here, "..", "runtime");

/** 去掉 ESM 的 export 关键字与相对 import，其余原样保留。 */
function toClassic(file) {
  return readFileSync(join(runtime, file), "utf8")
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
writeFileSync(target, out, "utf8");

const lines = out.split("\n").length;
const leftover = /^\s*(import|export)\s/m.test(out);
console.log(`wrote ${target}  (${lines} lines, ${(out.length / 1024).toFixed(1)} KB)`);
if (leftover) {
  console.error("✗ 生成结果里还有 import/export，classic worker 会直接解析失败");
  process.exit(1);
}

// 顶层声明冲突：classic 脚本会直接 SyntaxError，而且浏览器只在 worker 里报，
// 页面表现为"打开摄像头后没有事件、也关不掉"。这里提前拦下。
// 注意 function 与 function 同名是合法的（后者覆盖前者），但 function 与
// const/let/class 同名会报 "Identifier has already been declared"。
const declared = new Map();
const functionDupes = new Map();
let conflict = false;
for (const match of out.matchAll(
  /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|^(?:const|let|class)\s+([A-Za-z_$][\w$]*)\b/gm)) {
  const name = match[1] || match[2];
  const kind = match[1] ? "function" : "binding";
  const line = out.slice(0, match.index).split("\n").length;
  const prev = declared.get(name);
  if (!prev) {
    declared.set(name, { kind, line });
    continue;
  }
  if (prev.kind === "function" && kind === "function") {
    functionDupes.set(name, (functionDupes.get(name) || 1) + 1);
    continue;
  }
  console.error(`✗ 顶层声明冲突 ${name}：第 ${prev.line} 行（${prev.kind}）与第 ${line} 行（${kind}），classic worker 会 SyntaxError`);
  conflict = true;
}
if (conflict) process.exit(1);
if (functionDupes.size) {
  const list = [...functionDupes].map(([name, count]) => `${name}×${count}`).join(", ");
  console.log(`! 顶层重复 function（合法，后者覆盖前者）：${list}`);
}
console.log("✓ 无 import/export 残留，无顶层声明冲突");