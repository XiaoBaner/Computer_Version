// V002 build guard: classic-worker concatenation rejects duplicate top-level
// bindings (function/const/let/var/class) before writing the generated script.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { findTopLevelDuplicateBindings } from "../vision/tools/build_worker.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

test("duplicate top-level bindings are detected across declaration kinds", () => {
  const duplicates = findTopLevelDuplicateBindings([
    "function clampRange(value) { return value; }",
    "function signalRound3(value) { return value; }",
    "const shared = 1;",
    "class Detector {}",
    "function later() {",
    "  const shared = 2;", // indented local is intentionally ignored
    "  function helper() {}",
    "}",
    "function clampRange(low, high, value) { return value; }",
    "const shared = 3;",
    "class Detector {}",
  ].join("\n"));
  assert.deepEqual(duplicates, [
    { name: "clampRange", lines: [1, 9] },
    { name: "shared", lines: [3, 10] },
    { name: "Detector", lines: [4, 11] },
  ]);

  assert.deepEqual(findTopLevelDuplicateBindings([
    "async function load() {}",
    "let count = 0;",
    "const unique = 1;",
    "function localScope() { const count = 2; }",
  ].join("\n")), []);
});

test("generated worker artifact is fresh and free of duplicate bindings", () => {
  const output = execFileSync(process.execPath, ["vision/tools/build_worker.mjs", "--check"], {
    cwd: root, encoding: "utf8",
  });
  assert.match(output, /一致/);
  const generated = readFileSync(join(root, "vision/runtime/worker.classic.js"), "utf8");
  assert.deepEqual(findTopLevelDuplicateBindings(generated), []);
  assert.equal(/^\s*(import|export)\s/m.test(generated), false);
});
