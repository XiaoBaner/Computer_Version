import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SCENE_PROFILES, profileFor, reduceLifeState,
} from "../../web/avatar-preview/v4/scene-life.mjs";
import { sceneTrack } from "../../web/avatar-preview/sound-room.mjs";
import { composeLetter } from "../../web/avatar-preview/room-moments.mjs";

const SCENES = ["lake", "room", "rainy", "urban", "dian", "forest", "hills", "fog",
  "dawn", "sunset", "night", "city", "rain", "snow"];

test("all 14 scenes have distinct ambience / wind / music profiles", () => {
  assert.deepEqual(Object.keys(SCENE_PROFILES).sort(), SCENES.slice().sort());
  assert.equal(profileFor("rain").ambience, "rain");
  assert.equal(profileFor("rainy").ambience, "rain");
  assert.equal(profileFor("lake").ambience, "lake");
  assert.equal(profileFor("dian").ambience, "lake");
  assert.equal(profileFor("room").ambience, "quiet");
  assert.notEqual(profileFor("hills").wind, profileFor("dawn").wind);
  assert.notEqual(profileFor("night").filter, profileFor("dawn").filter);
  assert.notEqual(profileFor("night").music, profileFor("lake").music);
  // legacy sound-room mapping is still available for rollback/parity
  assert.equal(profileFor("rain").legacyTrack, sceneTrack("rain", "rain", "rain"));
  assert.equal(profileFor("lake").legacyTrack, "lake");
  assert.equal(profileFor("room").legacyTrack, "quiet");
});

test("objects keep independent states and one-time life events", () => {
  let state = { objects: {}, flags: {}, events: [] };
  state = reduceLifeState(state, { id: "room.tea" }, { kind: "click", at: 100 });
  assert.equal(state.objects["room.tea"].state, "warm");
  assert.equal(state.flags.tea, true);
  assert.equal(state.events.at(-1).type, "tea-warmed");
  state = reduceLifeState(state, { id: "room.cat" }, { kind: "click", at: 110 });
  state = reduceLifeState(state, { id: "room.cat" }, { kind: "click", at: 120 });
  assert.equal(state.objects["room.cat"].state, "awake");
  assert.equal(state.objects["room.cat"].pets, 2);
  state = reduceLifeState(state, { id: "room.curtain" }, { kind: "click", at: 130 });
  assert.equal(state.objects["room.curtain"].state, "open");
  state = reduceLifeState(state, { id: "room.curtain" }, { kind: "click", at: 140 });
  assert.equal(state.objects["room.curtain"].state, "closed");
  state = reduceLifeState(state, { id: "room.lamp" }, { kind: "click", pressed: true, at: 150 });
  assert.equal(state.objects["room.lamp"].state, "on");
  assert.equal(state.flags.lampLit, true);
  state = reduceLifeState(state, { id: "room.lamp" }, { kind: "click", pressed: false, at: 160 });
  assert.equal(state.objects["room.lamp"].state, "off");
  state = reduceLifeState(state, { id: "room.record" }, { kind: "click", playing: true, at: 170 });
  assert.equal(state.objects["room.record"].state, "playing");
  assert.equal(state.flags.musicOn, true);
  assert.equal(state.flags.musicPlayed, true);
  state = reduceLifeState(state, { id: "room.record" }, { kind: "click", playing: false, at: 180 });
  assert.equal(state.objects["room.record"].state, "stopped");
  assert.equal(state.flags.musicOn, false);
  assert.equal(state.flags.musicPlayed, true);
  // hover state is independent from click state
  state = reduceLifeState(state, { id: "lake.boat" }, { kind: "hover", at: 190 });
  assert.equal(state.objects["lake.boat"].hovers, 1);
  assert.equal(state.objects["lake.boat"].state, undefined);
  // untouched objects stay absent
  assert.equal(state.objects["room.memo"], undefined);
  assert.equal(state.objects["room.tea"].pets, undefined);
});

test("end-of-session letter uses life flags and survives tea/music toggles", () => {
  const lines = composeLetter({ turns: 3, tea: true, music: true, note: "记住今天", include: true });
  const text = lines.join("\n");
  assert.match(text, /谢谢你把今天的一段时光留给我/);
  assert.match(text, /茶还温着，唱片转过一圈又一圈/);
  assert.match(text, /记住今天/);
  const plain = composeLetter({ turns: 0, tea: false, music: false, note: "", include: false }).join("\n");
  assert.match(plain, /很高兴今天与你见面/);
});

test("central desk life objects share state and envelope/letter events", () => {
  let state = { objects: {}, flags: {}, events: [] };
  state = reduceLifeState(state, { id: "desk.tea" }, { kind: "click", at: 1, pressed: true });
  assert.equal(state.objects["desk.tea"].state, "warm");
  assert.equal(state.flags.tea, true);
  state = reduceLifeState(state, { id: "desk.record" }, { kind: "click", at: 2, pressed: true, playing: true });
  assert.equal(state.objects["desk.record"].state, "playing");
  assert.equal(state.flags.musicOn, true);
  state = reduceLifeState(state, { id: "desk.envelope" }, { kind: "click", at: 3 });
  assert.equal(state.flags.envelopeOpened, true);
  assert.ok(state.events.some((e) => e.type === "envelope-opened"));
});

test("letter includes the memo only when the user opted in", () => {
  const off = composeLetter({ turns: 2, tea: true, music: false, note: "秘密", include: false });
  const on = composeLetter({ turns: 2, tea: true, music: false, note: "秘密", include: true });
  assert.equal(off.join("").includes("秘密"), false);
  assert.equal(on.join("").includes("秘密"), true);
});
