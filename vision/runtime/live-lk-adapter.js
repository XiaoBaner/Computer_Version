// 本地相机的光流证据。主线程与 classic Worker 使用同一个准入、降级与复位规则。
import { createLiveLK } from "./live-lk.js";

export function reportLiveLK(callback, diag) {
  // 调试面板关闭或绘制失败时，不影响摄像头和原有的观察链路。
  try { callback?.(diag); } catch { /* local UI only */ }
}

export function createLiveLKBridge(config, onDiag, factory = createLiveLK) {
  if (!config.liveLK || !config.emotion || config.emotionTemporal !== true || config.emotionClassifier) return null;
  let tracker;
  try { tracker = factory(); } catch {
    reportLiveLK(onDiag, null);
    return null;
  }
  let visible = false;
  let epoch;
  function reset() {
    try { tracker.reset(); } catch { /* tracking is optional */ }
    if (visible) reportLiveLK(onDiag, null);
    visible = false;
    epoch = undefined;
    return null;
  }
  function update(image, frame, snapshot, admitted, speaking) {
    if (!admitted || !frame.landmarks?.length || !frame.blendshapes?.length || frame.plan?.level >= 2) {
      return reset();
    }
    if (epoch !== undefined && epoch !== snapshot.cameraEpoch) reset();
    epoch = snapshot.cameraEpoch;
    const { t_ms } = frame;
    try {
      const { lk, diag } = tracker.update(image, frame.landmarks, t_ms, snapshot.quality, speaking);
      if (!diag || (diag.t_ms != null && diag.t_ms !== t_ms)) return reset();
      if (diag.status === "tracking" && (!lk || lk.mode !== "fusion" || lk.t_ms !== t_ms ||
          !Number.isFinite(lk.mouth) || !Number.isFinite(lk.cheek) || snapshot.quality !== "good" || speaking)) {
        return reset();
      }
      visible = true;
      reportLiveLK(onDiag, { ...diag, t_ms, frameSeq: snapshot.frameSeq, cameraEpoch: epoch });
      return diag.status === "tracking" ? lk : null;
    } catch {
      return reset();
    }
  }
  return { update, reset };
}
