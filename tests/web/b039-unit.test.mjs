// B039 UNIT case A040 (single boundary run; cases/avatar.tsv runs=1).
// Uses the real human editor built from the shipped local manifest; bad
// recipes carry illegal paths, unknown choices, infinite values, out-of-range
// sliders and missing clothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  makeEditor, recipe, restore, restoreRecipe, starter, figureLoadGate, loadResource, resourceUrlAllowed,
} from "../../web/avatar-preview/human.mjs";

const root = new URL("../../web/avatar-preview/forge/human/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", root)));
const editor = makeEditor(manifest);

function collectStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === "object") for (const item of Object.values(value)) collectStrings(item, out);
  return out;
}

function assertWhitelistedModel(model) {
  for (const section of editor.sections) for (const control of section.controls) {
    const value = control.value(model);
    if (control.kind === "slider") {
      assert.equal(Number.isFinite(value), true, control.label + " finite");
      assert.ok(value >= control.min && value <= control.max, control.id + " in range: " + value);
    } else if (control.kind === "choice") {
      assert.ok(value === null || control.options.some((option) => option.id === value), control.id + " whitelisted: " + value);
    } else if (control.kind === "color") {
      const starterColor = control.value(starter(editor, model.gender === 1));
      assert.ok(value === null || control.colors.includes(value) || value === starterColor, control.id + " color whitelisted: " + value);
    }
  }
  assert.ok(editor.allowed.hair.includes(model.hair), "hair in local whitelist");
  assert.ok(editor.allowed.skin.includes(model.skin), "skin in local whitelist");
  assert.ok(editor.allowed.eyes.includes(model.eyes), "eyes in local whitelist");
  assert.ok(editor.allowed.eyebrows.includes(model.eyebrows), "eyebrows in local whitelist");
  const allowedClothes = new Set([...editor.allowed.outfit, ...editor.allowed.shoes, ...editor.allowed.hat, ...editor.allowed.headwear]);
  for (const item of model.clothes) assert.ok(allowedClothes.has(item), "clothing in local whitelist: " + item);
  assert.equal(figureLoadGate(editor, model).ok, true, "figure has compliant outfit");
  for (const item of Object.values(model.detail || {})) assert.equal(Number.isFinite(item), true, "detail finite");
  const saved = recipe(editor, model);
  for (const [key, value] of Object.entries(saved)) {
    if (typeof value === "number") assert.equal(Number.isFinite(value), true, key + " saved finite");
    if (typeof value === "string") {
      assert.doesNotMatch(value, /:\/\/|\.\.|^[\\/]|[A-Za-z]:[\\/]/i, key + " saved value has no path: " + value);
    }
  }
  assert.equal(collectStrings(saved).some((text) => /:\/\/|\.\.|^[\\/]|^javascript:/i.test(text)), false);
}

test("A040: restore rejects illegal paths, unknown choices, infinite/out-of-range values and missing clothing, using only local whitelist defaults", () => {
  let fetchCalls = 0;
  let storageReads = 0;
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  globalThis.fetch = (...args) => { fetchCalls += 1; throw new Error("unexpected outbound fetch " + JSON.stringify(args[0])); };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { storageReads += 1; throw new Error("restore must not read storage"); },
  });
  try {
    const badRecipe = {
      male: "bad-male",
      "hair.style": "https://evil.example/hair.glb",
      "hair.color": "javascript:alert(1)",
      "brows.color": "not-a-color",
      "eyes.color": "not-a-color",
      "eyes.lashes": { url: "https://evil.example/lash" },
      "face.jaw": Infinity,
      "body.age": -Infinity,
      "eyes.eyeSize": NaN,
      "nose.noseWidth": 99,
      "mouth.mouthWidth": -5,
      "outfit.style": "../../secret.glb",
      "outfit.color": "file:///etc/passwd",
      "shoes.style": "unknown-shoes",
      "hat.style": "//evil.example/hat",
      "headwear.color": "data:text/plain,x",
      "photo": "http://evil.example/photo",
      "legacyClothes": ["female_casualsuit01"],
    };
    const restored = restoreRecipe(editor, badRecipe);
    assert.equal(restored.ok, true, "sanitizable recipe restores with defaults");
    const { model, report } = restored;
    assertWhitelistedModel(model);
    assert.equal(fetchCalls, 0, "restore performs zero outbound requests");
    assert.equal(storageReads, 0, "restore performs zero storage reads/writes");
    assert.equal(report.persisted, false);
    assert.equal(report.outboundCalls, 0);
    assert.equal(report.allLocalWhitelist, true);

    // Rejection categories and fallback counts.
    const byKey = Object.fromEntries(report.rejected.map((item) => [item.key, item.category]));
    assert.equal(byKey["hair.style"], "illegal_path");
    assert.equal(byKey["hair.color"], "illegal_path");
    assert.equal(byKey["outfit.style"], "illegal_path");
    assert.equal(byKey["outfit.color"], "illegal_path");
    assert.equal(byKey["hat.style"], "illegal_path");
    assert.equal(byKey["headwear.color"], "illegal_path");
    assert.equal(byKey["photo"], "illegal_path");
    assert.equal(byKey["brows.color"], "unknown_color");
    assert.equal(byKey["eyes.color"], "unknown_choice");
    assert.equal(byKey["eyes.lashes"], "unknown_choice");
    assert.equal(byKey["shoes.style"], "unknown_choice");
    assert.equal(byKey["face.jaw"], "non_finite");
    assert.equal(byKey["body.age"], "non_finite");
    assert.equal(byKey["eyes.eyeSize"], "non_finite");
    assert.equal(byKey["nose.noseWidth"], "out_of_range");
    assert.equal(byKey["mouth.mouthWidth"], "out_of_range");
    assert.equal(byKey["male"], "invalid_male");
    assert.equal(byKey["legacyClothes"], "unknown_field");
    assert.deepEqual(report.counts, {
      illegal_path: 7, non_finite: 3, out_of_range: 2, unknown_choice: 3,
      unknown_color: 1, unknown_field: 1, invalid_male: 1, missing_outfit: 1, missing_shoes: 1,
    });
    assert.ok(report.fallbackCount >= 19, "fallback count recorded: " + report.fallbackCount);
    assert.equal(report.rejectedCount, report.rejected.length);
    assert.equal(model.gender, 0, "invalid male falls back to default starter");
    const starterFemale = starter(editor, false);
    assert.ok(editor.allowed.outfit.includes(model.clothes.find((id) => editor.allowed.outfit.includes(id))));
    assert.ok(editor.allowed.shoes.includes(model.clothes.find((id) => editor.allowed.shoes.includes(id))));
    assert.ok(model.clothes.includes(starterFemale.clothes.find((id) => editor.allowed.outfit.includes(id))), "default compliant outfit applied");

    // Missing-clothing old recipe explicitly falls back, never previews bare.
    const bare = restoreRecipe(editor, { male: false, "hair.style": "long01" });
    assert.equal(bare.ok, true);
    assert.ok(bare.report.counts.missing_outfit >= 1);
    assert.ok(bare.report.counts.missing_shoes >= 1);
    assertWhitelistedModel(bare.model);
    const gate = figureLoadGate(editor, bare.model);
    assert.equal(gate.ok, true);
    assert.ok(gate.outfit && editor.allowed.outfit.includes(gate.outfit));
    // restore() (public entry) matches restoreRecipe sanitization.
    const viaRestore = restore(editor, badRecipe);
    assert.deepEqual(recipe(editor, viaRestore), recipe(editor, model));
    assert.equal(fetchCalls, 0);
    assert.equal(storageReads, 0);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
  }
});

test("A040: undeterminable structure is rejected and missing/unknown clothing is refused at the render gate", () => {
  for (const invalid of ["not-an-object", 42, true, ["female_casualsuit01"]]) {
    const result = restoreRecipe(editor, invalid);
    assert.equal(result.ok, false, "reject " + JSON.stringify(invalid));
    assert.equal(result.reason, "invalid_structure");
    assert.equal(result.model, null);
    assert.throws(() => restore(editor, invalid), (error) => error.code === "invalid_recipe_structure");
  }
  // Empty / unknown clothing must not reach a preview.
  assert.deepEqual(figureLoadGate(editor, { clothes: [] }), { ok: false, reason: "missing_outfit", outfit: null, unknown: [] });
  assert.equal(figureLoadGate(editor, { clothes: ["../../evil.glb"] }).ok, false);
  const unknown = figureLoadGate(editor, { clothes: ["female_casualsuit01", "https://evil.example/cloth.glb"] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, "unknown_clothing");
  assert.deepEqual(unknown.unknown, ["https://evil.example/cloth.glb"]);
  const valid = figureLoadGate(editor, { clothes: ["female_casualsuit01", "shoes02"] });
  assert.equal(valid.ok, true);
  // A structure-valid recipe still restores through the default starter.
  const parsed = restoreRecipe(editor, null);
  assert.equal(parsed.ok, true);
  assertWhitelistedModel(parsed.model);
});

test("A040: resource loading only allows same-origin whitelisted paths, bounds body time and retries transient failures once", async () => {
  const baseUrl = "http://127.0.0.1:8422/web/avatar-preview/human.mjs";
  const illegal = [
    "https://evil.example/x.glb", "http://127.0.0.1:9999/x.glb", "//evil.example/x.glb",
    "file:///etc/passwd", "data:text/plain,x", "javascript:alert(1)", "../../secret.glb",
    "/a/../b", "a\\b", "https://127.0.0.1:8422.evil.example/x", "",
  ];
  for (const url of illegal) {
    let calls = 0;
    await assert.rejects(loadResource(url, async () => { calls += 1; return new Response("x"); }, { baseUrl }), /模型素材加载失败/, url);
    assert.equal(calls, 0, "no outbound request for illegal path: " + url);
    assert.equal(resourceUrlAllowed(url, baseUrl), false, url);
  }
  // Same-origin relative and absolute URLs are allowed and keep guard options.
  let seen = null;
  const okBlob = await loadResource("/web/local.glb", async (url, options) => {
    seen = { url, options };
    return new Response("local-body");
  }, { baseUrl });
  assert.equal(await okBlob.text(), "local-body");
  assert.equal(seen.options.mode, "same-origin");
  assert.equal(seen.options.redirect, "error");
  assert.ok(seen.options.signal instanceof AbortSignal);
  assert.equal(resourceUrlAllowed("http://127.0.0.1:8422/web/local.glb", baseUrl), true, "same origin absolute allowed");
  assert.equal(resourceUrlAllowed("/web/local.glb", baseUrl), true);

  // Hanging body is aborted by the per-attempt timeout (includes body read), retried once.
  let hangCalls = 0;
  const started = Date.now();
  await assert.rejects(loadResource("/web/hang.glb", async () => {
    hangCalls += 1;
    return { ok: true, blob: () => new Promise(() => {}) };
  }, { baseUrl, timeoutMs: 25 }), /模型素材加载失败/);
  assert.equal(hangCalls, 2, "one extra retry for a transient timeout");
  assert.ok(Date.now() - started < 1500, "timeout bounded including response body");

  // Client error is not retried; server error is retried once.
  let calls404 = 0;
  await assert.rejects(loadResource("/web/missing.glb", async () => { calls404 += 1; return { ok: false, status: 404 }; }, { baseUrl }));
  assert.equal(calls404, 1);
  let calls500 = 0;
  await assert.rejects(loadResource("/web/broken.glb", async () => { calls500 += 1; return { ok: false, status: 500 }; }, { baseUrl }));
  assert.equal(calls500, 2);
});
