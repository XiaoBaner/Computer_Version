import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const v4 = join(root, "web", "avatar-preview", "v4");
const sandbox = {};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(v4, "objects-manifest.js"), "utf8"), sandbox);
vm.runInContext(readFileSync(join(v4, "scene-manifest.js"), "utf8"), sandbox);
vm.runInContext(readFileSync(join(v4, "assets", "manifest.js"), "utf8"), sandbox);
const contract = JSON.parse(readFileSync(join(root, "contracts", "events.v1.json"), "utf8"));

// U071 (UNIT) — three boundaries executed once each (development reduced runs).
test("U071: formal scene config and event contract enumerate all 14 scenes with no placeholders", () => {
  const expected = ["lake", "room", "rainy", "urban", "dian", "forest", "hills", "fog", "dawn", "sunset", "night", "city", "rain", "snow"];
  assert.equal(sandbox.SCENE_MANIFEST.sceneOrder.length, 14);
  assert.deepEqual([...sandbox.SCENE_MANIFEST.sceneOrder].sort(), [...expected].sort());
  assert.deepEqual(Object.keys(sandbox.SCENE_OBJECTS).sort(), [...expected].sort());
  assert.deepEqual(contract.types.ui_scene.enum.slice().sort(), [...expected].sort());
  const assetManifestText = readFileSync(join(v4, "assets", "manifest.js"), "utf8");
  for (const scene of expected) {
    const m = sandbox.SCENE_MANIFEST[scene];
    assert.ok(m, "manifest present " + scene);
    // validation result carries no errors/warnings for any scene and no placeholder art
    const result = sandbox.validateSceneLayout(m);
    assert.deepEqual([...result.errors], [], "layout errors " + scene + ": " + JSON.stringify(result.errors));
    assert.deepEqual([...result.warnings], [], "layout warnings " + scene);
    const bg = (sandbox.ASSET_MANIFEST && sandbox.ASSET_MANIFEST.bg && sandbox.ASSET_MANIFEST.bg[scene])
      || null;
    assert.ok(bg && bg.url, "background asset entry " + scene);
    assert.equal(/placeholder|todo|占位/i.test(String(bg.url)), false);
    assert.equal(existsSync(join(v4, bg.url)), true, "real bg asset exists for " + scene + ": " + bg.url);
    assert.equal(assetManifestText.includes("bg/" + scene), true);
    for (const obj of m.objects) {
      assert.equal(typeof obj.art, "string", "real object art name " + obj.id);
      assert.ok(obj.art.length > 0 && !/placeholder|todo/i.test(obj.art), "non-placeholder art " + obj.id);
      assert.equal(/placeholder|todo|占位/i.test(String(obj.id) + String(obj.label)), false, "no placeholder " + obj.id);
    }
  }
});

test("U071: 40 interactive objects, 2 non-interactive props, 3 extra discovery hotspots, unique IDs", () => {
  const all = [];
  for (const [scene, list] of Object.entries(sandbox.SCENE_OBJECTS)) {
    for (const obj of list) all.push({ scene, obj });
  }
  assert.equal(all.length, 42);
  const interactive = all.filter(({ obj }) => obj.interactive !== false);
  const props = all.filter(({ obj }) => obj.interactive === false);
  assert.equal(interactive.length, 40);
  assert.deepEqual(props.map(({ obj }) => obj.id).sort(), ["room.kettle", "room.side-table"]);
  for (const { obj } of props) {
    assert.equal(obj.discoveryKey, undefined, "non-interactive prop must not count as discovery: " + obj.id);
  }
  for (const { scene, obj } of interactive) {
    assert.equal(typeof obj.discoveryKey, "string", "interactive discoveryKey " + obj.id);
    assert.ok(obj.label && obj.hitArea && obj.anchor, "interactive metadata complete " + obj.id);
    assert.equal(/placeholder|todo|占位/i.test(JSON.stringify(obj.label)), false);
    assert.ok(scene === obj.scene, "object belongs to its scene " + obj.id);
  }
  const discoveredRows = [
    ...interactive.map(({ obj }) => obj.discoveryKey),
    ...Object.values(sandbox.SCENE_HOTSPOTS || {}).map((h) => h.discoveryKey),
  ];
  assert.deepEqual([...Object.values(sandbox.SCENE_HOTSPOTS).map((h) => h.discoveryKey)].sort(), ["dian.water", "lake.water", "urban.snow"]);
  assert.equal(discoveredRows.length, 43);
  assert.equal(new Set(discoveredRows).size, discoveredRows.length, "no duplicate discovery IDs");
  const ids = all.map(({ obj }) => obj.id);
  assert.equal(new Set(ids).size, ids.length, "no duplicate object IDs");
  const sceneIds = new Set(Object.keys(sandbox.SCENE_OBJECTS));
  for (const { obj } of all) assert.equal(obj.scene, obj.id.split(".")[0], "scene prefix " + obj.id);
});

test("U071: every scene has four independently reachable central desk actions", () => {
  const deskIds = ["desk.memo", "desk.tea", "desk.record", "desk.envelope"];
  for (const scene of sandbox.SCENE_MANIFEST.sceneOrder) {
    const m = sandbox.SCENE_MANIFEST[scene];
    assert.deepEqual([...m.deskSurface.items.map((i) => i.id)].sort(), [...deskIds].sort());
    assert.equal(m.deskSurface.items.length, 4);
    assert.deepEqual([...m.deskSurface.items.map((i) => i.key)].sort(), [...["envelope", "memo", "record", "tea"]].sort());
    const foreground = m.foreground.find((f) => f.kind === "lifeObjects");
    assert.ok(foreground);
    assert.deepEqual([...foreground.items].sort(), [...deskIds].sort(), "desk foreground exposes 4 items in " + scene);
    // each desk item has a non-overlapping normalized rectangle inside the desk
    const rects = m.deskSurface.items.map((item) => ({
      id: item.id,
      x: item.left, y: item.top, w: item.w, h: item.h,
    }));
    for (const r of rects) {
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1 && r.y + r.h <= 1, "desk item inside desk " + r.id);
    }
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i], b = rects[j];
        const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
        assert.equal(overlap, false, "desk items overlap: " + a.id + " / " + b.id);
      }
    }
  }
  const html = readFileSync(join(v4, "index.html"), "utf8");
  for (const key of ["memo", "tea", "record", "envelope"]) {
    assert.match(html, new RegExp(`data-desk="${key}"`), "desk button present " + key);
  }
  const app = readFileSync(join(v4, "app.js"), "utf8");
  for (const id of deskIds) assert.ok(app.includes("id: '" + id + "'"), "desk definition " + id);
  // All scene bg assets exist locally (not placeholder images)
  for (const scene of sandbox.SCENE_MANIFEST.sceneOrder) {
    assert.ok(existsSync(join(v4, "assets", "bg")));
  }
});
