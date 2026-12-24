// Deterministic local fixture for the MediaPipe vision bundle (B038 browser
// tests only). The real model files are not present in the isolated copy; this
// stub keeps the production wizard/analyze/matte/portrait-rig code paths but
// returns landmarks aligned with the repo's fictional neutral.png portrait and
// an alpha-derived segmentation mask. Real model accuracy is NOT claimed.

function buildPoints() {
  const pts = new Array(468);
  for (let i = 0; i < 468; i += 1) {
    const angle = i * 2.399963229728653;
    const radius = Math.sqrt((i + 1) / 468);
    pts[i] = {
      x: Math.max(0.02, Math.min(0.98, 0.5 + Math.cos(angle) * (0.035 + 0.115 * radius))),
      y: Math.max(0.02, Math.min(0.98, 0.30 + Math.sin(angle) * (0.035 + 0.14 * radius))),
      z: 0,
    };
  }
  const set = (id, x, y) => { pts[id] = { x, y, z: 0 }; };
  // Aligned to assets/avatar/psyche-v1/references/neutral.png (1086x1448).
  set(10, 543 / 1086, 210 / 1448);
  set(152, 543 / 1086, 590 / 1448);
  set(234, 400 / 1086, 380 / 1448);
  set(454, 680 / 1086, 380 / 1448);
  set(1, 540 / 1086, 440 / 1448);
  set(33, 447 / 1086, 360 / 1448);
  set(133, 490 / 1086, 362 / 1448);
  set(263, 638 / 1086, 357 / 1448);
  set(362, 594 / 1086, 358 / 1448);
  set(159, 467 / 1086, 349 / 1448);
  set(145, 467 / 1086, 372 / 1448);
  set(386, 617 / 1086, 345 / 1448);
  set(374, 617 / 1086, 368 / 1448);
  set(61, 505 / 1086, 506 / 1448);
  set(291, 587 / 1086, 505 / 1448);
  set(13, 546 / 1086, 502 / 1448);
  set(14, 546 / 1086, 514 / 1448);
  return pts;
}

const OVAL_IDS = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const FACE_OVAL = OVAL_IDS.map((start) => ({ start }));
const TESSELATION = [];
for (let i = 0; i < OVAL_IDS.length - 1; i += 1) {
  TESSELATION.push({ start: 1 }, { start: OVAL_IDS[i] }, { start: OVAL_IDS[i + 1] });
}

export class FilesetResolver {
  static async forVisionTasks() { return { fixture: "b038-vision-stub" }; }
}

export class FaceLandmarker {
  static async createFromOptions() { return new FaceLandmarker(); }
  detect() { return { faceLandmarks: [buildPoints()] }; }
  close() {}
}
FaceLandmarker.FACE_LANDMARKS_TESSELATION = TESSELATION;
FaceLandmarker.FACE_LANDMARKS_FACE_OVAL = FACE_OVAL;

export class ImageSegmenter {
  static async createFromOptions() { return new ImageSegmenter(); }
  segment(canvas) {
    const width = canvas.width, height = canvas.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const mask = new Float32Array(width * height);
    for (let i = 0; i < width * height; i += 1) mask[i] = pixels[i * 4 + 3] / 255;
    return {
      confidenceMasks: [{ width, height, getAsFloat32Array() { return mask; } }],
      close() {},
    };
  }
  close() {}
}
