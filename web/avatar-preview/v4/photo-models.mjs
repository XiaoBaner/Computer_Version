// Local photo-avatar model preflight (P0-06). Models must be bundled locally;
// missing files disable the automatic photo entry instead of falling back to CDN
// or letting a manual four-point rectangle masquerade as a transparent avatar.
export const PHOTO_MODEL_FILES = Object.freeze([
  "vision_bundle.mjs",
  "face_landmarker.task",
  "selfie_segmenter.tflite",
  "wasm/vision_wasm_internal.js",
  "wasm/vision_wasm_internal.wasm",
  "wasm/vision_wasm_nosimd_internal.js",
  "wasm/vision_wasm_nosimd_internal.wasm",
]);

export async function photoModelStatus(fetchImpl = globalThis.fetch, base = new URL("../forge/models/", import.meta.url)) {
  const missing = [];
  for (const name of PHOTO_MODEL_FILES) {
    let ok = false;
    try {
      const response = await fetchImpl(new URL(name, base), { method: "HEAD", cache: "no-store" });
      ok = !!response?.ok;
    } catch (error) {
      ok = false;
    }
    if (!ok) missing.push(name);
  }
  return { ready: missing.length === 0, missing, checked: PHOTO_MODEL_FILES.length };
}
