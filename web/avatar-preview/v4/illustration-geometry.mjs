// All geometry is defined in source pixels. Normalised distances on a tall
// full-body portrait are not comparable until the aspect ratio is restored.
export function faceAxes(anchors, w, h) {
  const a = anchors.leftEye, b = anchors.rightEye;
  const dx = (b.x - a.x) * w, dy = (b.y - a.y) * h;
  const span = Math.hypot(dx, dy);
  return { x:(a.x + b.x) * w / 2, y:(a.y + b.y) * h / 2, span,
    cos:dx / (span || 1), sin:dy / (span || 1) };
}

export function calibrationError(anchors, w, h) {
  const points = ['leftEye','rightEye','mouth'].map(k => anchors?.[k]);
  if (!points.every(p => p && p.x > 0 && p.y > 0 && p.x < 1 && p.y < 1))
    return '请在画面中标出双眼和嘴部。';
  const {x,y,span,cos,sin} = faceAxes(anchors,w,h);
  if (!(span >= 12) || span > w * .8) return '请放大原图中的脸，并分别标出双眼。';
  if (cos < .69) return '请按画面左右标记双眼，尽量选用正面立绘。';
  const mx = anchors.mouth.x * w - x, my = anchors.mouth.y * h - y;
  const under = (my * cos - mx * sin) / span;
  const across = (mx * cos + my * sin) / span;
  if (under < .2 || under > 1.32 || Math.abs(across) > .52)
    return '嘴部位置偏离脸部，请将橙色定位环移到双唇中央。';
  return '';
}

// Estimate a waist-up field of view from the eye baseline and eye-to-lip
// height. Never depend on the original height: there may be feet or padding.
export function upperBodyBounds(w, h, anchors) {
  const {x, y, span, sin, cos} = faceAxes(anchors, w, h);
  const lip = (anchors.mouth.y*h-y)*cos - (anchors.mouth.x*w-x)*sin;
  const unit = Math.max(.91*span, Math.min(1.10*span, .63*span + .59*lip));
  const left = Math.max(0, Math.floor(x - 4.9*unit));
  const top = Math.max(0, Math.floor(y - 3.05*unit));
  const right = Math.min(w, Math.ceil(x + 4.9*unit));
  const bottom = Math.min(h, Math.ceil(y + 5.35*unit));
  const width = right - left, height = bottom - top;
  const mapped = Object.fromEntries(['leftEye', 'rightEye', 'mouth'].map(key => [key, {
    x:(anchors[key].x*w-left)/width, y:(anchors[key].y*h-top)/height,
  }]));
  return {left, top, width, height, anchors:mapped};
}

// Zoom runs from waist-up to a shoulder shot, never to full-body.
// Use the same forward transform and inverse hit-testing during calibration.
export function portraitRect(cw, ch, w, h, anchors, closeness = 0, detail = false) {
  const {x, y, span} = faceAxes(anchors, w, h);
  const box = upperBodyBounds(w,h,anchors);
  const mix = Math.max(0, Math.min(1, closeness / 100));
  const base = ch / Math.max(1, box.height);
  const scale = detail ? Math.max(base, Math.min(cw*.30,ch*.24)/Math.max(span,1))
    : base * (1 + mix * .14);
  const eyeLine = detail ? ch * .43 : ch * (.345 - .035 * mix);
  // Keep the crown in frame at normal distances. Excess scale should
  // progressively crop the waist, not the top of the head.
  const top = Math.max(-box.top*scale - .019*ch*mix,
    Math.min(eyeLine - y*scale, ch - (box.top + box.height)*scale));
  return {x:cw / 2 - x * scale, y:detail ? eyeLine - y*scale : top,
    w:w * scale, h:h * scale, scale};
}
