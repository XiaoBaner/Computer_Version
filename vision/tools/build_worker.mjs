/**
 * 把 signals.js + pipeline.js + worker.classic.body.js 拼成一个 classic worker 脚本。
 *
 * 为什么需要这一步：MediaPipe 在 Worker 里靠 importScripts 加载 wasm，
 * 而 classic worker 不支持 ESM / 动态 import，所以我们的纯逻辑必须提前拼成经典脚本。
 *
 *   node vision/tools/build_worker.mjs
 *   → vision/runtime/worker.classic.js（生成物，随仓库提交，队友不需要装 node 才能跑）
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runtime = join(here, "..", "runtime");

/**
 * 找出拼装结果里的顶层重复绑定（function / const / let / var / class）。
 * classic worker 没有模块作用域，同名顶层声明会静默覆盖前一个模块的实现
 * （曾出现 round3/clamp 被后加载模块覆盖，主线程与 Worker 结果不一致）。
 * @param {string} text
 * @returns {{name: string, lines: number[]}[]}
 */
export function findTopLevelDuplicateBindings(text) {
  const bindings = new Map();
  const patterns = [
    /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm,
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm,
    /^class\s+([A-Za-z_$][\w$]*)\b/gm,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      const line = text.slice(0, match.index).split("\n").length;
      if (!bindings.has(name)) bindings.set(name, []);
      bindings.get(name).push(line);
    }
  }
  return [...bindings.entries()]
    .filter(([, lines]) => lines.length > 1)
    .map(([name, lines]) => ({ name, lines }));
}

function main() {
  /** 去掉 ESM 的 export 关键字与相对 import，其余原样保留。 */
  function toClassic(file) {
    // 统一归一到 LF：Windows core.autocrlf=true 检出时源文件可能是 CRLF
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
    toClassic("aggregate.js"),
    "",
    toClassic("emotion/features.js"),
    "",
    toClassic("emotion/affect.js"),
    "",
    toClassic("emotion/events.js"),
    toClassic("aggregate-sample.js"),
    "",
    toClassic("emotion/gestures.js"),
    toClassic("emotion/temporal.js"),
    "",
    toClassic("emotion/rest.js"),
    "",
    toClassic("calibrate.js"),
    "",
    toClassic("live-lk.js"),
    "",
    toClassic("live-lk-adapter.js"),
    "",
    toClassic("emotion.js"),
    "",
    toClassic("pipeline.js"),
    "",
    toClassic("scheduler.js"),
    "",
    toClassic("local-assets.js"),
    "",
    toClassic("worker.classic.body.js"),
    "",
  ];

  const source = parts.join("\n");
  // 内联内容哈希版本号（#43 约定）：每次重建都会换值，便于核对与破缓存
  const version = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const out = `const WORKER_VERSION = "${version}";\n${source}`;
  const target = join(runtime, "worker.classic.js");
  const checkOnly = process.argv.includes("--check");

  // 顶层重复绑定一律硬失败：在写文件前就拦下。
  const duplicates = findTopLevelDuplicateBindings(out);
  if (duplicates.length > 0) {
    for (const { name, lines } of duplicates) {
      console.error(`✗ 顶层重复绑定 ${name}：第 ${lines.join(" / ")} 行（classic worker 会互相覆盖，必须分模块命名）`);
    }
    process.exit(1);
  }

  if (checkOnly) {
    // 生成物必须与源文件一致：worker.classic.js 是 emotion.js 等的拼装结果，
    // 源头改了却忘记重跑本脚本，Worker 里就会跑旧逻辑（曾真实发生过）。
    const current = existsSync(target) ? readFileSync(target, "utf8") : "";
    // 比较前统一归一到 LF：autocrlf=true 的 Windows 检出与 LF 检出结论必须一致
    const normalized = current.replace(/\r\n?/g, "\n");
    if (normalized !== out) {
      const expected = out.split("\n");
      const actual = normalized.split("\n");
      let diffLine = -1;
      const max = Math.max(expected.length, actual.length);
      for (let i = 0; i < max; i += 1) {
        if (expected[i] !== actual[i]) { diffLine = i; break; }
      }
      const preview = (line) => (line === undefined ? "<缺失行>" : JSON.stringify(line.length > 160 ? `${line.slice(0, 160)}…` : line));
      let offset = 0;
      while (offset < out.length && offset < normalized.length && out[offset] === normalized[offset]) offset += 1;
      console.error(
        `✗ ${target} 已过期：源文件拼装后应为 ${expected.length} 行，实际 ${actual.length} 行。\n` +
        `  首个差异：第 ${diffLine + 1} 行（字符偏移 ${offset}）\n` +
        `    期望: ${preview(expected[diffLine])}\n` +
        `    实际: ${preview(actual[diffLine])}\n` +
        "  请运行：node vision/tools/build_worker.mjs 并提交生成物。"
      );
      process.exit(1);
    }
    console.log(`✓ ${target} 与源文件一致（${out.split("\n").length} 行）`);
    process.exit(0);
  }

  writeFileSync(target, out, "utf8");

  // 生成内容哈希版本号：index.js 会把它拼到 worker URL 上，
  // 这样每次重建都会换 URL，浏览器不会复用旧 Worker 脚本。
  const versionModule = join(runtime, "worker.version.js");
  const digest = createHash("sha1").update(out).digest("hex").slice(0, 10);
  writeFileSync(versionModule, `// 由 vision/tools/build_worker.mjs 自动生成，请勿手改\nexport const WORKER_VERSION = "${digest}";\n`, "utf8");

  const lines = out.split("\n").length;
  const leftover = /^\s*(import|export)\s/m.test(out);
  console.log(`wrote ${target}  (${lines} lines, ${(out.length / 1024).toFixed(1)} KB)`);
  if (leftover) {
    console.error("✗ 生成结果里还有 import/export，classic worker 会直接解析失败");
    process.exit(1);
  }

  console.log("✓ 无 import/export 残留，无重复顶层绑定");
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) main();
