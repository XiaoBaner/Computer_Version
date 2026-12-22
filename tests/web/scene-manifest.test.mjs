import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

function loadManifest() {
  const sandbox = {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const base = new URL("../../web/avatar-preview/v4/", import.meta.url);
  vm.runInContext(readFileSync(new URL("objects-manifest.js", base), "utf8"), sandbox);
  vm.runInContext(readFileSync(new URL("scene-manifest.js", base), "utf8"), sandbox);
  return sandbox;
}

const SCENES = ["lake", "room", "rainy", "urban", "dian", "forest", "hills", "fog",
  "dawn", "sunset", "night", "city", "rain", "snow"];

test("unified SceneManifest covers all 14 scenes and keeps 42 objects / 40 interactive", () => {
  const { SCENE_MANIFEST: manifest } = loadManifest();
  assert.deepEqual([...manifest.sceneOrder].sort(), SCENES.slice().sort());
  let objects = 0, interactive = 0;
  for (const key of SCENES) {
    const scene = manifest[key];
    assert.ok(scene, "missing scene " + key);
    assert.equal(scene.name.length > 0, true);
    assert.equal(scene.objectCount, scene.objects.length);
    objects += scene.objectCount;
    interactive += scene.interactiveCount;
    assert.ok(scene.characterSafeRegion && scene.subtitleRegion && scene.dockRegion);
    assert.ok(scene.deskSurface && scene.deskSurface.items.length === 4);
    assert.ok(Array.isArray(scene.foreground) && scene.foreground.length > 0);
    assert.ok(Array.isArray(scene.occlusionOrder));
    assert.ok(scene.contactShadow.avatar && scene.contactShadow.desk && scene.contactShadow.objectDefault);
  }
  assert.equal(objects, 42);
  assert.equal(interactive, 40);
});

test("all 14 scenes pass spatial layout validation (avatar / desk / foreground / captions)", () => {
  const { SCENE_MANIFEST: manifest, validateSceneLayout } = loadManifest();
  for (const key of SCENES) {
    const result = validateSceneLayout(manifest[key]);
    assert.equal(result.errors.length, 0, key + " layout errors: " + result.errors.join("; "));
    assert.equal(result.warnings.length, 0, key + " layout warnings: " + result.warnings.join("; "));
    assert.equal(result.ok, true);
  }
});

test("layout validator rejects avatar/desk/caption overlaps and wrong occlusion", () => {
  const { SCENE_MANIFEST: manifest, validateSceneLayout } = loadManifest();
  const broken = structuredClone(manifest.lake);
  broken.characterSafeRegion = { x: 0.2, y: 0.72, w: 0.5, h: 0.2 };
  broken.deskSurface.zIndex = 7;
  broken.occlusionOrder = ["desk", "avatar"];
  broken.foreground = [];
  const result = validateSceneLayout(broken);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => /overlaps subtitleRegion/.test(e)));
  assert.ok(result.errors.some((e) => /desk zIndex/.test(e)));
  assert.ok(result.errors.some((e) => /missing foreground/.test(e)));
  assert.ok(result.errors.some((e) => /occlusionOrder/.test(e)));
});

test("desk items stay above the subtitle band and within the desk surface", () => {
  const { SCENE_MANIFEST: manifest } = loadManifest();
  const scene = manifest.room;
  const desk = scene.deskSurface;
  const sub = scene.subtitleRegion;
  for (const item of desk.items) {
    const abs = {
      x: desk.x + item.left * desk.w, y: desk.y + item.top * desk.h,
      w: item.w * desk.w, h: item.h * desk.h,
    };
    assert.ok(abs.x >= desk.x && abs.x + abs.w <= desk.x + desk.w, item.id);
    assert.ok(abs.y >= desk.y && abs.y + abs.h <= desk.y + desk.h, item.id);
    assert.ok(abs.y + abs.h <= sub.y, item.id + " overlaps subtitle");
  }
});
