const base = new URL("./places365/", import.meta.url);
export const PLACES_MODEL_FILES = Object.freeze([
  "ort.wasm.min.mjs", "ort-wasm-simd-threaded.wasm", "places365.onnx", "labels.json",
]);

/** P0-09: auto scene recognition is disabled without a hash-verified local package. */
export function placesModelFailureMessage(status) {
  const mismatched = Array.isArray(status?.mismatched) ? status.mismatched : [];
  const missing = Array.isArray(status?.missing) ? status.missing : [];
  if (status?.reason === "model_hash_mismatch" || mismatched.length) {
    return "本地场景模型哈希校验失败：" + (mismatched.join("、") || "文件内容损坏")
      + "。自动识别已禁用；请重新部署经校验的 Places365 本地模型包。";
  }
  if (status?.reason === "readiness_unavailable") {
    return "无法读取 /ready 的本地场景模型就绪状态（按未就绪处理）。自动识别已禁用。";
  }
  return "本地场景模型未安装：" + (missing.join("、") || "未知")
    + "。自动识别已禁用，仍可手动选择场景。";
}

export async function placesModelStatus(fetchImpl = globalThis.fetch, baseUrl = base) {
  let readiness = null;
  try {
    let readyUrl;
    try { readyUrl = new URL("/ready", baseUrl); } catch (error) { readyUrl = "/ready"; }
    const response = await fetchImpl(readyUrl, {
      method: "GET", cache: "no-store", headers: { Accept: "application/json" },
    });
    readiness = await response?.json?.();
  } catch (error) {
    readiness = null;
  }
  const component = readiness?.components?.scene_model;
  if (!component || typeof component !== "object") {
    return {
      ready: false, missing: ["/ready scene_model"], mismatched: [],
      reason: "readiness_unavailable", checked: PLACES_MODEL_FILES.length, source: "ready",
    };
  }
  const missing = Array.isArray(component.missing) ? component.missing.slice() : [];
  const mismatched = Array.isArray(component.mismatched) ? component.mismatched.slice() : [];
  const ready = component.ready === true && mismatched.length === 0;
  const reason = ready ? null : (component.reason
    || (mismatched.length ? "model_hash_mismatch" : (missing.length ? "missing_local_models" : "not_ready")));
  return {
    ready, missing, mismatched, reason,
    checked: PLACES_MODEL_FILES.length, source: "ready",
  };
}
let loading;
async function load() {
  const ort = await import("./places365/ort.wasm.min.mjs");
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = base.href;
  const response = await fetch(new URL("labels.json",base));
  if (!response.ok) throw Error("Scene labels unavailable");
  const labels = await response.json();
  if (labels.length !== 365) throw Error("Unexpected label count");
  const session = await ort.InferenceSession.create(new URL("places365.onnx",base).href,
      {executionProviders:["wasm"],graphOptimizationLevel:"all"});
  return {session,labels,ort};
}
export function prepareScene() {
  return loading ??= load().catch(error => {loading = null; throw error});
}

export function sampleFrame(source) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 224;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source,0,0,224,224);
  const data = ctx.getImageData(0,0,224,224).data;
  canvas.width = 0;
  return data;
}

export function assess(scores,labels) {
  if (scores.length !== 365 || !scores.every(Number.isFinite)) throw Error("Invalid scene scores");
  const max = Math.max(...scores);
  let inside = 0, sum = 0;
  scores.forEach((score,i) => {
    const mass = Math.exp(score-max);
    if (labels[i][1]) inside += mass;
    sum += mass;
  });
  // Aggregate all classes by the official IO mapping; the margin is a local heuristic.
  const indoorMass = inside/sum;
  const environment = indoorMass >= .65 ? "inside" : indoorMass <= .35 ? "outside" : "unknown";
  const top = labels[scores.indexOf(max)][0];
  const kind = environment === "inside" ? "room"
    : /forest|woodland|park$|orchard|garden|bamboo|rainforest/.test(top) ? "forest"
    : /lake|river|ocean|harbor|beach|coast|waterfall|canal/.test(top) ? "lake"
    : /street|crosswalk|skyscraper|downtown|building|plaza|city|highway|alley/.test(top) ? "city" : "hills";
  return {kind,environment,top,indoorMass};
}

export async function inferScene(pixels) {
  const n=224*224;
  const data=new Float32Array(3*n);
  let sum=0,squares=0,highlights=0,shadows=0;
  try {
    for(let i=0;i<n;i++){
      const j=4*i, r=pixels[j],g=pixels[j+1],b=pixels[j+2];
      data[i]=(r/255-.485)/.229;
      data[i+n]=(g/255-.456)/.224;
      data[i+2*n]=(b/255-.406)/.225;
      const lum=.2126*r+.7152*g+.0722*b;
      if(lum>40) highlights++;
      if(lum<215) shadows++;
      sum+=lum;squares+=lum*lum;
    }
    pixels.fill(0);
    // Dark scenes can still have meaningful highlights. Reject near-flat or clipped frames.
    if((sum/n<8 && highlights<n*.001)||(sum/n>248 && shadows<n*.001)||squares/n-(sum/n)**2<4)
      return {environment:"unknown",top:"low-detail"};
    const {session,labels,ort}=await prepareScene();
    const input=new ort.Tensor("float32",data,[1,3,224,224]);
    let output;
    try {
      output=(await session.run({frame:input})).scores;
      return assess(output.data,labels);
    } finally {
      output?.dispose();
      input.dispose();
    }
  } finally {
    if(data.byteLength) data.fill(0);
    pixels.fill(0);
  }
}
