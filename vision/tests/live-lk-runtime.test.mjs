import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { resolveConfig, startVision, workerInitConfig } from "../runtime/index.js";
import { createLiveLKBridge } from "../runtime/live-lk-adapter.js";

// 只移动下半幅灰度纹理，关键点与 blendshape 始终不变。若没有把残差
// 接到时序跟踪器，就不可能从这组输入中观察到新的 happiness onset。
function specimen(dy = 0) {
  const width = 256, height = 224;
  const data = new Uint8Array(width * height);
  let seed = 1337;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    seed = Math.imul(seed, 1664525) + 1013904223;
    data[(y > 120 ? y - dy : y) * width + x] = seed >>> 24;
  }
  return { width, height, data };
}

function detectForVideo() {
  const marks = Array.from({ length: 478 }, () => ({x:.5, y:.5}));
  marks[1] = {x:.5,y:.55};
  marks[10] = {x:.5,y:.30};
  marks[152] = {x:.5,y:.78};
  marks[33] = {x:.38,y:.45};
  marks[133] = {x:.46,y:.45};
  marks[362] = {x:.54,y:.45};
  marks[263] = {x:.62,y:.45};
  const local = [61,146,185,78,291,375,409,308,50,101,205,187,280,330,425,411];
  local.forEach((id,i) => { marks[id] = {x:.32 + .05 * (i%8), y:i < 8 ? .73 : .66}; });
  return { faceLandmarks:[marks], faceBlendshapes:[{categories:[{categoryName:"jawOpen",score:0.02}]}] };
}

class Canvas {
  getContext() {
    return { drawImage() {}, getImageData() { return {data:[130,130,130,255]}; } };
  }
}

function assertMotion(diags, states, observations) {
  assert.equal(diags[0].status, "warmup");
  assert.equal(diags[1].status, "tracking");
  assert.equal(diags[1].cameraEpoch, 7);
  assert.equal(diags[1].frameSeq, 2);
  assert.equal(diags[1].t_ms, 350);
  assert.ok(diags[1].mouth > .045);
  assert.equal(states[0].temporal.happiness, undefined);
  assert.equal(states[1].temporal.happiness.phase, "onset");
  assert.equal(states[1].temporal.happiness.start_ms, diags[1].t_ms);
  assert.ok(observations.length);
  assert.doesNotMatch(JSON.stringify(observations), /"(?:liveLK|lk|diag|vectors|residual|temporal)"/);
}

test("main thread: pixels feed temporal evidence, loss clears history, diagnostics stay local", async t => {
  const globals = {
    document:{createElement:()=>new Canvas()},
    requestAnimationFrame: fn => { tick = fn; return 1; },
    cancelAnimationFrame() {},
    fakeLKLandmarker: {detectForVideo},
  };
  let tick, time = 100;
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
    globalThis[key] = value;
  }
  const moduleUrl = "data:text/javascript," + encodeURIComponent(
    "export const FilesetResolver={forVisionTasks(){}}; export const FaceLandmarker={createFromOptions:()=>globalThis.fakeLKLandmarker};"
  );
  const diags = [], states = [], observations = [];
  const video = { ...specimen(), readyState:3, videoWidth:256, videoHeight:224 };
  const stop = await startVision(video, e => observations.push(e), {
    now:()=>time, useWorker:false, localOnly:false, calibrateMs:0, moduleUrl,
    onLiveLK:d=>diags.push(d), onEmotion:e=>states.push(e),
    onFrame:f=>{ if (f.error) throw f.error; },
  }, { cameraEpoch:7 });
  try {
    tick();
    time += 250;
    Object.assign(video, specimen(3));
    tick();
    assertMotion(diags, states, observations);
    time += 250;
    video.readyState = 0;
    tick();
    assert.equal(diags.at(-1), null);
    video.readyState = 3;
    tick();
    assert.equal(diags.at(-1).status, "warmup");
  } finally { stop(); }
  assert.equal(diags.at(-1), null);
});

test("classic worker: bitmap consumed before close, epoch bound, reset and speaking gate", async () => {
  const out = [];
  const self = {
    postMessage:msg=>out.push(structuredClone(msg)), importScripts(){}, close(){},
    Vision:{FilesetResolver:{forVisionTasks(){}}, FaceLandmarker:{createFromOptions:()=>({detectForVideo})}},
  };
  vm.runInNewContext(readFileSync(new URL("../runtime/worker.classic.js", import.meta.url),"utf8"),
    { self, performance, OffscreenCanvas:Canvas, console });
  const send = data => self.onmessage({data});
  const config = workerInitConfig(resolveConfig({
    onLiveLK(){}, onEmotion(){}, cameraEpoch:7, calibrateMs:0, preflight:false,
  }));
  assert.equal(config.emotionTemporal, true);
  assert.equal(config.liveLK, true);
  assert.equal(config.onLiveLK, undefined);
  await send({type:"init",config});
  assert.equal(out.at(-1)?.type, "ready", out.at(-1)?.message);
  async function step(t_ms, dy=0, speaking=false) {
    const bitmap = {...specimen(dy), close(){this.data=null;}};
    await send({type:"frame",bitmap,t_ms,speaking});
    assert.equal(bitmap.data, null);
    assert.equal(out.at(-1)?.type, "tick");
  }
  const messages = type => out.filter(m=>m.type===type);
  const diags = () => messages("liveLK").map(m=>m.diag);
  await step(100);
  await step(350,3);
  assertMotion(diags(), messages("state").map(m=>m.state), messages("observation"));
  await step(600,3,true);
  assert.equal(diags().at(-1).status, "speaking");
  await step(850);
  assert.equal(diags().at(-1).status, "warmup");
  await send({type:"resetLK"});
  assert.equal(diags().at(-1), null);
  await step(1100);
  assert.equal(diags().at(-1).status, "warmup");
  await send({type:"close"});
  assert.equal(diags().at(-1), null);
  assert.deepEqual(messages("error"), []);
});

test("LK optional, tracker exceptions or stale residuals cannot block the camera", () => {
  assert.equal(createLiveLKBridge(resolveConfig()), null);
  assert.equal(createLiveLKBridge(resolveConfig({useWorker:false, onLiveLK(){}, emotionClassifier:()=>[]})), null);
  const cfg = resolveConfig({onLiveLK(){}});
  const frame = {landmarks:[{}], blendshapes:[{}], t_ms:20};
  const snapshot = {quality:"good",cameraEpoch:1,frameSeq:1};
  let resets = 0;
  const bridge = createLiveLKBridge(cfg, () => { throw Error("detached panel"); }, () => ({
    reset(){resets++;},
    update(source){
      if (source === "fail") throw Error("unreadable pixels");
      return { lk:{mouth:.05, cheek:.03, mode:"fusion", t_ms:source}, diag:{status:"tracking"} };
    },
  }));
  assert.equal(bridge.update(20,frame,snapshot,true,false).mouth,.05);
  assert.equal(bridge.update(19,frame,snapshot,true,false),null);
  assert.equal(bridge.update("fail",frame,snapshot,true,false),null);
  assert.equal(bridge.update(20,frame,snapshot,false,false),null);
  assert.equal(resets,3);
});
