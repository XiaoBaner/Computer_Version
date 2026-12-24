// V016: a build fixture with two different-signature top-level declarations of
// the same name must be rejected before writing the generated worker, with both
// locations reported.  A clean fixture builds and passes --check; tampering only
// with the generated file makes --check fail.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeFixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "psyche-v016-"));
  cpSync(join(ROOT, "vision", "tools", "build_worker.mjs"), join(root, "vision", "tools", "build_worker.mjs"));
  cpSync(join(ROOT, "vision", "runtime"), join(root, "vision", "runtime"), { recursive: true });
  return root;
}

function runBuild(root, ...args) {
  return spawnSync(process.execPath, [join(root, "vision", "tools", "build_worker.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 20000,
  });
}

function inject(root, rel, text) {
  const target = join(root, "vision", "runtime", rel);
  const original = readFileSync(target, "utf8").replace(/\r\n?/g, "\n");
  writeFileSync(target, original.trimEnd() + "\n" + text + "\n", "utf8");
}

const variants = [
  {
    name: "function-vs-async-function",
    first: ["signals.js", "function dupProbe(a) { return a; }"],
    second: ["pipeline.js", "async function dupProbe(a, b) { return a + b; }"],
  },
  {
    name: "const-vs-let",
    first: ["signals.js", "const dupProbe = (value) => value;"],
    second: ["emotion.js", "let dupProbe = 2;"],
  },
  {
    name: "class-vs-function",
    first: ["signals.js", "class dupProbe { constructor(a) { this.a = a; } }"],
    second: ["calibrate.js", "function dupProbe(a, b, c) { return a + b + c; }"],
  },
  {
    name: "const-vs-function",
    first: ["pipeline.js", "const dupProbe = (a, b = 0) => a + b;"],
    second: ["emotion.js", "function dupProbe(...args) { return args.length; }"],
  },
  {
    name: "var-vs-function",
    first: ["aggregate.js", "var dupProbe = { value: 1 };"],
    second: ["pipeline.js", "function dupProbe(a, b) { return a * b; }"],
  },
];

for (let index = 0; index < variants.length; index += 1) {
  const variant = variants[index];
  test(`V016 run ${index + 1}/5: duplicate top-level bindings (${variant.name}) rejected and located`, () => {
    const badRoot = makeFixtureRoot();
    const goodRoot = makeFixtureRoot();
    try {
      const generatedPath = join(badRoot, "vision", "runtime", "worker.classic.js");
      const versionPath = join(badRoot, "vision", "runtime", "worker.version.js");
      const generatedBefore = readFileSync(generatedPath, "utf8");
      const versionBefore = readFileSync(versionPath, "utf8");

      inject(badRoot, variant.first[0], variant.first[1]);
      inject(badRoot, variant.second[0], variant.second[1]);
      const bad = runBuild(badRoot);
      assert.notEqual(bad.status, 0, `fixture build must fail: stdout=${bad.stdout} stderr=${bad.stderr}`);
      const combined = `${bad.stdout}\n${bad.stderr}`;
      assert.match(combined, /顶层重复绑定\s+dupProbe/, `missing conflict symbol: ${combined}`);
      const located = combined.match(/第\s*(\d+)\s*\/\s*(\d+)\s*行/);
      assert.ok(located, `missing both line locations: ${combined}`);
      assert.notEqual(Number(located[1]), Number(located[2]), "two distinct declaration lines must be reported");
      assert.ok(Number(located[1]) > 0 && Number(located[2]) > 0);
      assert.equal(readFileSync(generatedPath, "utf8"), generatedBefore,
        "failed build must not modify the generated worker script");
      assert.equal(readFileSync(versionPath, "utf8"), versionBefore,
        "failed build must not modify the generated version module");

      // Clean source builds and --check passes.
      const built = runBuild(goodRoot);
      assert.equal(built.status, 0, `clean build failed: ${built.stdout} ${built.stderr}`);
      const goodGenerated = readFileSync(join(goodRoot, "vision", "runtime", "worker.classic.js"), "utf8");
      assert.match(goodGenerated, /^const WORKER_VERSION = "[0-9a-f]{16}";/);
      assert.doesNotMatch(goodGenerated, /^\s*(import|export)\s/m);
      const checked = runBuild(goodRoot, "--check");
      assert.equal(checked.status, 0, `clean check failed: ${checked.stdout} ${checked.stderr}`);
      assert.match(checked.stdout, /与源文件一致/);

      // Negative control: only the generated file is edited -> --check fails.
      writeFileSync(join(goodRoot, "vision", "runtime", "worker.classic.js"),
        goodGenerated + "\n// fixture tamper: generated file only\n", "utf8");
      const tampered = runBuild(goodRoot, "--check");
      assert.notEqual(tampered.status, 0, "tampered generated file must fail --check");
      assert.match(`${tampered.stdout}\n${tampered.stderr}`, /已过期/);
    } finally {
      rmSync(badRoot, { recursive: true, force: true });
      rmSync(goodRoot, { recursive: true, force: true });
    }
  });
}
