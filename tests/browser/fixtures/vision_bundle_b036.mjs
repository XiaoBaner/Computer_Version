// B036 browser-test fixture for the missing pinned MediaPipe bundle.
// Deterministic local model stands in for FaceLandmarker + ImageSegmenter so
// the real photo-fit analyze()/matte()/createPortrait() path can execute in
// headless Chrome. This is explicitly a test fixture and never a real-model
// A012 pass claim.

const FACE_LANDMARKS_TESSELATION = [];
for (let i = 0; i < 240; i += 3) FACE_LANDMARKS_TESSELATION.push({ start: i % 468, end: (i + 1) % 468 });
const FACE_LANDMARKS_FACE_OVAL = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378,
  400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 234, 127, 162, 21, 54, 103, 67, 109,
].map((start) => ({ start, end: start }));

function landmarksFor(canvas) {
  const W = canvas.width || 320;
  const H = canvas.height || 400;
  const basis = Math.min(W, H);
  const fw = 0.42 * basis;
  const fh = 1.28 * fw;
  const cx = W * 0.5;
  const cy = H * 0.47;
  const points = new Array(478);
  // Neutral face-shaped distribution for landmarks not explicitly measured.
  for (let i = 0; i < 478; i += 1) {
    const angle = (i / 478) * Math.PI * 2;
    const r = 0.28 * basis;
    points[i] = { x: (cx + Math.cos(angle) * r) / W, y: (cy + Math.sin(angle) * r * 1.15) / H, z: 0 };
  }
  const set = (index, px, py) => { points[index] = { x: px / W, y: py / H, z: 0 }; };
  set(234, cx - fw / 2, cy);
  set(454, cx + fw / 2, cy);
  set(10, cx, cy - fh / 2);
  set(152, cx, cy + fh / 2);
  set(1, cx, cy);
  const eyeY = cy - fh * 0.14;
  const eyeDx = fw * 0.22;
  const lid = fw * 0.035;
  set(33, cx - eyeDx, eyeY);
  set(263, cx + eyeDx, eyeY);
  set(159, cx - eyeDx, eyeY - lid);
  set(145, cx - eyeDx, eyeY + lid);
  set(386, cx + eyeDx, eyeY - lid);
  set(374, cx + eyeDx, eyeY + lid);
  const mouthY = cy + fh * 0.26;
  set(61, cx - fw * 0.18, mouthY);
  set(291, cx + fw * 0.18, mouthY);
  set(13, cx, mouthY - fw * 0.01);
  set(14, cx, mouthY + fw * 0.01);
  return points;
}

export const FilesetResolver = {
  async forVisionTasks() { return { fixture: "b036" }; },
};

export class FaceLandmarker {
  static FACE_LANDMARKS_TESSELATION = FACE_LANDMARKS_TESSELATION;
  static FACE_LANDMARKS_FACE_OVAL = FACE_LANDMARKS_FACE_OVAL;
  static async createFromOptions(files, options = {}) {
    return {
      detect(canvas) { return { faceLandmarks: [landmarksFor(canvas)] }; },
      close() {},
    };
  }
}

function makeMask(canvas) {
  const width = Math.max(40, Math.round((canvas.width || 320) / 2));
  const height = Math.max(40, Math.round((canvas.height || 400) / 2));
  const values = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const nx = (x + 0.5) / width;
      const ny = (y + 0.5) / height;
      const dx = (nx - 0.5) / 0.34;
      const dy = (ny - 0.47) / 0.36;
      let value = 0;
      const d = dx * dx + dy * dy;
      if (d < 1) value = 1;
      else if (d < 1.12) value = Math.max(0, (1.12 - d) / 0.12);
      values[y * width + x] = value;
    }
  }
  return { width, height, getAsFloat32Array() { return values; } };
}

export class ImageSegmenter {
  static async createFromOptions(files, options = {}) {
    return {
      segment(canvas) {
        return {
          confidenceMasks: [makeMask(canvas)],
          close() {},
        };
      },
      close() {},
    };
  }
}
