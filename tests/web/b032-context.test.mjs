import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SCENE_IDS, SCENE_ALLOWED, DESK_IDS,
  sanitizeContext, sanitizeDiscovered, sanitizeObjectId, sanitizeEnvironment,
} from "../../web/avatar-preview/v4/context-whitelist.mjs";

// U056 (client side) — boundary cases, each executed once (development reduced runs).
test("U056 client: scene enum rejects protocol-internal names and cross-scene IDs", () => {
  for (const bad of ["default", "quiet", "practice", "", "Room", 7, null]) {
    assert.deepEqual(sanitizeContext({ scene_id: bad, discovered: ["room.lamp"], object_id: "room.lamp" }), {});
  }
  const rainy = sanitizeContext({
    scene_id: "rainy",
    discovered: ["rainy.bokeh", "room.lamp", "lake.reeds", "rainy.bokeh", "rainy.glass"],
    object_id: "room.lamp",
    environment: "scene=rainy;ambience=rain;objects=room.lamp:on,rainy.glass:on",
  });
  assert.equal(rainy.scene_id, "rainy");
  assert.deepEqual(rainy.discovered, ["rainy.bokeh", "rainy.glass"]);
  assert.equal("object_id" in rainy, false, "cross-scene object_id dropped");
  assert.ok(rainy.environment.includes("scene=rainy"));
  assert.ok(!rainy.environment.includes("room.lamp"), "cross-scene object state dropped");
  assert.ok(!rainy.environment.includes("lamp=on"), "stale lamp state is not inherited from room");
  assert.ok(!rainy.environment.includes("objects=room"), "objects list has no room prefix");
  // valid current-scene object + desk public op survive
  const room = sanitizeContext({ scene_id: "room", object_id: "room.lamp", discovered: ["room.lamp", "room.tea"], environment: "scene=room;lamp=on;tea=warm;objects=room.lamp:on,room.tea:warm,desk.record:playing" });
  assert.equal(room.object_id, "room.lamp");
  assert.deepEqual(room.discovered, ["room.lamp", "room.tea"]);
  assert.equal(room.environment, "scene=room;lamp=on;tea=warm;objects=room.lamp:on,room.tea:warm,desk.record:playing");
  assert.deepEqual(room.environment.split(";").map((p) => p.split("=")[0]), ["scene", "lamp", "tea", "objects"]);
});

test("U056 client: discovered whitelist, dedupe, 80-char limit, forbidden content filtered", () => {
  const huge = "x".repeat(81);
  const validMax = "room.lamp";
  const list = [huge, "x".repeat(80), "", "note:秘密", "photo:file", "room.side-table", "room.kettle", "desk.record", "room.lamp", validMax, "room.tea", 42, null, "room.cat"];
  assert.deepEqual(sanitizeDiscovered(list, "room"), ["room.lamp", "room.tea", "room.cat"]);
  // Strict whitelist means only current scene IDs survive even if >64 inputs arrive
  const many = Array.from({ length: 80 }, (_, i) => i % 2 ? "room.lamp" : "other.object");
  const out = sanitizeDiscovered(many, "room");
  assert.deepEqual(out, ["room.lamp"]);
  for (const scene of SCENE_IDS) {
    for (const id of sanitizeDiscovered(SCENE_ALLOWED[scene], scene)) assert.ok(id.length <= 80);
  }
  assert.equal("room.side-table", sanitizeObjectId("room.side-table", "room") === undefined ? "room.side-table" : "bad");
  assert.equal(sanitizeObjectId("desk.tea", "room"), "desk.tea");
  assert.equal(sanitizeObjectId("x".repeat(81), "room"), undefined);
  assert.equal(sanitizeObjectId("room.lamp", "rainy"), undefined);
});

test("U056 client: environment whitelist drops notes/photos/location/voice/transcripts/half fields", () => {
  const raw = [
    "scene=room", "ambience=quiet", "wind=breeze", "music=on", "ducking=off", "lamp=on", "tea=warm",
    "note=私人便签内容", "includeNote=true", "letter=信的内容", "photo=data:image/png;base64,AAAA",
    "location=25.03,102.71", "voice=用户原话", "transcript=完整对话原文", "input_text=原始输入",
    "objects=room.lamp:on,room.memo:read,desk.envelope:opened,room.kettle:on,room.lamp:off,room.tea:warm:extra,desk.tea:unknown,room.cat:awake,room.tea:warm",
    "brokenfield", "lamp=maybe", "wind=storm",
  ].join(";");
  const env = sanitizeEnvironment(raw, "room");
  assert.ok(env.length <= 240);
  for (const forbidden of ["便签", "信的内容", "base64", "25.03", "用户原话", "原文", "原始输入", "kettle", "maybe", "storm", "brokenfield"]) {
    assert.equal(env.includes(forbidden), false, "forbidden/half content leaked: " + forbidden);
  }
  assert.equal(env, "scene=room;ambience=quiet;wind=breeze;music=on;ducking=off;lamp=on;tea=warm;objects=room.lamp:on,room.memo:read,desk.envelope:opened,room.cat:awake,room.tea:warm");
  // duplicate keys keep first valid only; scene must equal current scene
  assert.equal(sanitizeEnvironment("scene=rainy;scene=room;ambience=rain", "room"), "");
  assert.equal(sanitizeEnvironment("scene=rainy", "rainy"), "scene=rainy");
  assert.equal(sanitizeEnvironment("note=secret;lamp=on;lamp=off", "room"), "scene=room;lamp=on");
});

test("U056 client: >240 environment truncates only complete optional fields/items", () => {
  const objList = "room.curtain:closed,room.memo:read,room.lamp:on,room.cat:awake,room.tea:warm,room.record:playing,desk.memo:read,desk.tea:warm,desk.record:playing,desk.envelope:opened";
  const raw = "scene=room;ambience=default;wind=breeze;music=on;ducking=off;lamp=on;tea=warm;objects=" + objList;
  assert.ok(raw.length > 240, "fixture must exceed 240");
  assert.ok(raw.length > 240);
  const env = sanitizeEnvironment(raw, "room");
  assert.ok(env.length <= 240, "length " + env.length);
  assert.ok(env.startsWith("scene=room;"), "scene kept intact");
  for (const token of env.split(";")) {
    assert.ok(token.includes("="), "complete key=value token: " + token);
    const [key, value] = token.split("=", 2);
    assert.ok(["scene", "ambience", "wind", "music", "ducking", "lamp", "tea", "objects"].includes(key));
    if (key === "objects") {
      for (const pair of value.split(",")) {
        assert.match(pair, /^[a-z]+\.[a-z-]+:(on|off|warm|cold|read|opened|open|closed|playing|stopped|awake|touched)$/);
      }
    }
  }
  const full = sanitizeEnvironment(raw, "room");
  const droppedTail = raw.startsWith(full) || full.split(";").slice(0, -1).every((t) => raw.includes(t));
  assert.equal(droppedTail, true, "only tail optional items removed");
  // Extremely long unknown junk is ignored instead of being cut in half
  const longJunk = "note=" + "密".repeat(500) + ";scene=room;lamp=on";
  assert.equal(sanitizeEnvironment(longJunk, "room"), "scene=room;lamp=on");
});

test("U056 client: sanitizeContext output contains only whitelist keys and complete fields", () => {
  const out = sanitizeContext({
    scene_id: "snow", discovered: ["snow.frost", "snow.pane", "room.lamp"],
    object_id: "snow.pane", environment: "scene=snow;ambience=quiet;tea=cold;note=secret;objects=snow.frost:on",
    note: "private", photo: "x", location: "y", transcript: "z", role: "psyche",
  });
  assert.deepEqual(Object.keys(out).sort(), ["discovered", "environment", "object_id", "scene_id"]);
  assert.equal(out.scene_id, "snow");
  assert.deepEqual(out.discovered, ["snow.frost", "snow.pane"]);
  assert.equal(out.object_id, "snow.pane");
  assert.equal(out.environment, "scene=snow;ambience=quiet;tea=cold;objects=snow.frost:on");
  assert.equal(DESK_IDS.length, 4);
});
