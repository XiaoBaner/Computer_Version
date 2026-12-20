import assert from "node:assert/strict";
import test from "node:test";
import { validateFace } from "../../web/avatar-preview/photo-fit.mjs";
import { expressionTargets, mouthTargets, framingFor } from "../../web/avatar-preview/portrait-rig.mjs";
import { faces } from "../../web/avatar-preview/sculpt.mjs";
import { loadResource, makeEditor, restore, recipe, starter } from "../../web/avatar-preview/human.mjs";
import { existsSync } from "node:fs";
import { framing, mouthGap, savedPreset, paintCharacter } from "../../web/avatar-preview/portraits.mjs";
import { readFileSync } from "node:fs";

test("only known bundled appearances survive reload", () => {
  for (const id of ["he", "yu", "qiu", "psyche", "lin", "tang", "custom"]) assert.equal(savedPreset(id), id);
  for (const id of [null, "photo", "constructor", "https://example.com/a", ""]) {
    assert.equal(savedPreset(id), "psyche");
  }
});

test("mouth stays within range and closes on interruption", () => {
  assert.equal(mouthGap({ state: "interrupted", mouthLevel: 1 }), 0);
  assert.equal(mouthGap({ mouthLevel: -1 }), 0);
  assert.equal(mouthGap({ mouth: "wide", mouthLevel: 0 }), 0);
  assert.equal(mouthGap({ mouthLevel: .47 }), .47);
  assert.equal(mouthGap({ mouth: "round" }), .72);
  assert.equal(mouthGap({ mouthLevel: 2 }), 1);
});

test("only a single clear frontal face can enter the animation rig", () => {
  const points=Array.from({length:478},()=>({x:.5,y:.5,z:0}));
  for (const [id,x,y] of [[234,.25,.5],[454,.75,.5],[10,.5,.2],[152,.5,.84],
    [159,.35,.43],[145,.35,.47],[386,.65,.43],[374,.65,.47],[61,.41,.65],[291,.59,.65]]) {
    points[id]={x,y,z:0};
  }
  for (const input of [[],[points,points],[[]],[Array(478).fill({x:0,y:0})]])
    assert.throws(()=>validateFace(input,800,900));
  assert.equal(validateFace([points],800,800).length,468);
  assert.throws(()=>validateFace([points],120,120));
  points[145].y=points[159].y;
  assert.throws(()=>validateFace([points],800,800));
});

test("live expressions use the conversation pose and interruption releases rounded lips", () => {
  assert.equal(expressionTargets({eyelid:"closed"}).blink,1);
  assert.equal(expressionTargets({eyelid:"half"}).blink,.52);
  assert.equal(expressionTargets({gazeX:1.4}).gazeX,1);
  assert.ok(expressionTargets({expression:"concern"}).knit>0);
  assert.ok(expressionTargets({expression:"relief"}).smile>expressionTargets({}).smile);
  assert.equal(expressionTargets({mouth:"round",state:"interrupted"}).round,0);
  assert.equal(expressionTargets({mouth:"round"}).round,1);
});

test("photo speech follows timbre and jaw, and stops even with stale meter data", () => {
  const low = mouthTargets({mouthTone:.1, jawLevel:.7}, .4);
  const high = mouthTargets({mouthTone:.65, jawLevel:.2}, .4);
  assert.ok(low.width < high.width && low.jaw > high.jaw);
  for (const state of ["interrupted","closing"])
    assert.deepEqual(mouthTargets({state,jawLevel:1},1), {gap:0,width:1,jaw:0});
  assert.equal(expressionTargets({expression:"concern",eyeExpression:"neutral"}).knit,0);
});

test("lens distance stays responsive and covers the stage bottom for any accepted crop", () => {
  const crops=[
    {above:1.13,below:4.86,size:270}, // 3:4 half body (lin)
    {above:.75,below:4.32,size:301},  // 3:4 half body
    {above:1.13,below:1.13,size:270}, // 1:1 close-up selfie
    {above:.75,below:1.03,size:301},  // 16:9 landscape headshot
    {above:1.8,below:.52,size:170},   // tight headshot
  ];
  for (const crop of crops) {
    const far=framingFor(crop,0), near=framingFor(crop,100), mid=framingFor(crop,50);
    assert.ok(near.height>far.height+10, `slider inert for ${JSON.stringify(crop)}`);
    assert.ok(mid.height>far.height && near.height>mid.height);
    for (const value of [0,50,100]) {
      const { height, top } = framingFor(crop,value);
      const bottom=top+((68+(crop.above+crop.below)*crop.size)/1448)*height;
      assert.ok(bottom>=99.99, `bottom ${bottom} of stage for ${JSON.stringify(crop)} at ${value}`);
    }
  }
  const lin=framingFor({above:1.13,below:4.86,size:270},72);
  assert.ok(Math.abs(lin.height-160.96)<.02 && Math.abs(lin.top+1.5589)<.02);
  assert.equal(framingFor({above:1.13,below:4.86,size:270},0).height,94);
  assert.ok(Math.abs(framingFor({above:1.13,below:4.86,size:270},100).height-187)<1e-9);
});

test("photo selection has no editor, server upload or persistence path", () => {
  const code=readFileSync(new URL("../../web/avatar-preview/photo-editor.mjs",import.meta.url),"utf8");
  assert.doesNotMatch(code,/localStorage|fetch\(|openEditor|sculpt-dialog|\/api\/avatars/);
  const html=readFileSync(new URL("../../web/avatar-preview/index.html",import.meta.url),"utf8");
  assert.doesNotMatch(html,/portrait-male|keep-fit|apply-photo|lip-guide/);
});

test("all character art is local and has separate animated eyes and mouth", () => {
  for (const id of ["he", "yu", "qiu"]) {
    const svg = readFileSync(new URL("../../web/avatar-preview/characters/" + id + ".svg", import.meta.url), "utf8");
    assert.match(svg, /Pablo Stanley/);
    assert.doesNotMatch(svg, /<script|<image|translate\(76 90\)|translate\(78 134\)/);
  }
  function draw(pose) {
    const shapes = [];
    const context = new Proxy({ canvas: { width: 1086, height: 1448 } }, {
      get(obj, key) { return obj[key] ?? ((...args) => shapes.push([key, ...args])); },
    });
    paintCharacter(context, {}, pose);
    return shapes;
  }
  assert.notDeepEqual(draw({}), draw({ eyelid: "closed" }));
  assert.notDeepEqual(draw({}), draw({ mouthLevel: .5 }));
  assert.notDeepEqual(draw({}), draw({ expression: "concern" }));
});

test("lens keeps hair in frame and places eyes near the same height", () => {
  for (const [base, face] of Object.entries(faces)) {
    const near = framing(base, 72);
    const far = framing(base, 0);
    assert.ok(far.top + far.height >= 100);
    assert.ok(near.height > far.height * 1.6);
    assert.ok(near.top + near.height * face.y / 1448 > 35);
    assert.ok(near.top + near.height * face.y / 1448 < 42);
    assert.ok(framing(base, 100).top + framing(base, 100).height * face.chin / 1448 < 86);
  }
});

const root = new URL("../../web/avatar-preview/forge/human/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", root)));
const editor = makeEditor(manifest);

test("3D loading retries transient failures once, without retrying missing assets", async () => {
  for (const scenario of [503, "disconnect", "broken-body"]) {
    let calls = 0;
    const blob = await loadResource("/local", async (_, opts) => {
      assert.equal(opts.mode, "same-origin");
      assert.equal(opts.redirect, "error");
      if (++calls === 2) return new Response("loaded");
      if (scenario === "disconnect") throw Error();
      if (scenario === "broken-body") return { ok:true, blob:async () => { throw Error(); } };
      return new Response(null, { status:scenario });
    });
    assert.equal(await blob.text(), "loaded");
    assert.equal(calls, 2);
  }
  for (const status of [404, 500]) {
    let calls = 0;
    await assert.rejects(loadResource("/local", async () => {
      calls++;
      return new Response(null, { status });
    }));
    assert.equal(calls, status === 404 ? 1 : 2);
  }
});

test("3D library ships all active meshes, materials, eyes and thumbnails locally", () => {
  const check = file => assert.ok(existsSync(new URL(file, root)), file);
  check(manifest.body.file);
  check(manifest.shapes.file);
  for (const p of manifest.proxies) {
    for (const f of [p.file, p.preview, p.texture].filter(Boolean)) check(f);
  }
  for (const skin of manifest.skins) check("skins/" + skin.id + "_1k.webp");
  for (const eye of manifest.eyes) check("eyes/" + eye + ".webp");
  assert.equal(editor.allowed.hair.length, 19);
  assert.equal(editor.allowed.outfit.length, 33);
  assert.equal(editor.allowed.eyebrows.length, 12);
  assert.equal(editor.allowed.eyes.length, 9);
  assert.equal(editor.sections.find(g => g.id === "skin").controls[0].options.length, 13);
});

test("both independent 3D characters support the entire hair catalog, clothes and face controls", () => {
  for (const male of [false, true]) {
    const base = starter(editor, male);
    assert.equal(base.gender, Number(male));
    for (const section of editor.sections) for (const control of section.controls) {
      const ids = control.kind === "slider" ? [control.max] : control.kind === "color"
        ? control.colors : control.options.map(item => item.id);
      for (const value of ids) {
        const config = editor.normalize(control.apply(base, value));
        const result = restore(editor, JSON.parse(JSON.stringify(recipe(editor, config))));
        assert.equal(control.value(result), control.value(config), section.id + "." + control.id + "=" + value);
        assert.ok(result.clothes.some(id => editor.allowed.outfit.includes(id)));
      }
    }
  }
});

test("saved recipes cannot supply asset URLs or unbounded numbers", () => {
  const c = restore(editor, { "hair.style": "http://example.org/x", "hair.color": "bad",
    "outfit.style":null, "body.age":1000, "face.jaw":Infinity, male:"bad", photo:"image" });
  assert.deepEqual(recipe(editor,c), recipe(editor,starter(editor,false)));
});
