// Display only the current local measurement. No frames, landmarks or vector
// arrays are retained in telemetry, history, or the transport contract.
const labels = {
  off: '摄像头关闭', unavailable: '光流不可用', warmup: '等待下一帧',
  quality: '画面质量不足', speaking: '说话中，暂停融合', gap: '帧间隔过长',
  no_face: '未检测到人脸', too_small: '人脸过小', texture: '纹理不足',
  anchors: '头部锚点不足', coverage: '嘴颊点不足', stale: '等待新画面',
  tracking: '正在跟踪', paused: '暂停', requesting: '正在启动',
};
const gain = 4;
const validPoint = p => p && [p.x, p.y, p.dx, p.dy, p.rx, p.ry].every(Number.isFinite);

// Crop to the actual mouth and cheek region. Use the same viewport, units
// and arrow gain for both fields; never normalize each field separately.
export function projectVectors(vectors, aspect = 1) {
  const points = vectors.filter(validPoint);
  if (!points.length) return [];
  const xs = points.map(p => p.x * aspect), ys = points.map(p => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const sx = Math.max(.09, ...points.map((p,i) => Math.abs(xs[i]-cx)
    + gain * Math.max(Math.abs(p.dx),Math.abs(p.rx)) * aspect));
  const sy = Math.max(.04, ...points.map((p,i) => Math.abs(ys[i]-cy)
    + gain * Math.max(Math.abs(p.dy),Math.abs(p.ry))));
  const zoom = Math.min(140 / sx, 39 / sy);
  return points.map((p,i) => ({
    x:150 + (xs[i]-cx)*zoom, y:46 + (ys[i]-cy)*zoom,
    dx:p.dx*aspect*gain*zoom, dy:p.dy*gain*zoom,
    rx:p.rx*aspect*gain*zoom, ry:p.ry*gain*zoom,
  }));
}

function plot(ctx, points) {
  if (!ctx) return;
  ctx.setTransform(2,0,0,2,0,0);
  ctx.clearRect(0,0,300,92);
  ctx.lineCap = 'round';
  for (const p of points) {
    ctx.fillStyle = '#efffff';
    ctx.beginPath(); ctx.arc(p.x,p.y,1.8,0,2*Math.PI); ctx.fill();
    for (const [dx,dy,color] of [[p.dx,p.dy,'#ffc278'],[p.rx,p.ry,'#69f5cd']]) {
      const length = Math.hypot(dx,dy);
      if (length < .3) continue;
      const x = p.x+dx, y = p.y+dy;
      ctx.strokeStyle = color; ctx.lineWidth = 1.7;
      ctx.beginPath(); ctx.moveTo(p.x,p.y); ctx.lineTo(x,y);
      if (length > 4) {
        const k = 4 / length;
        ctx.moveTo(x-k*(dx+dy*.5),y-k*(dy-dx*.5));
        ctx.lineTo(x,y); ctx.lineTo(x-k*(dx-dy*.5),y-k*(dy+dx*.5));
      }
      ctx.stroke();
    }
  }
}

export function bindLKPanel(doc, timers = globalThis) {
  const panel = doc.getElementById('lk-panel');
  if (!panel || doc.getElementById('stage')?.dataset.ui !== 'defense') return null;
  const el = name => doc.getElementById('lk-' + name);
  const ctx = el('plot').getContext('2d');
  let expiry;
  const set = (name,value) => {
    const node = el(name);
    if (node.textContent !== value) node.textContent = value;
  };
  function reset(reason = 'off') {
    timers.clearTimeout(expiry);
    panel.dataset.status = Object.hasOwn(labels,reason) && reason !== 'tracking' ? reason : 'unavailable';
    set('status',labels[panel.dataset.status]);
    set('raw','—'); set('residual','—'); set('count','—'); set('cost','—');
    plot(ctx,[]);
  }
  function update(d,aspect) {
    if (doc.hidden) return reset('paused');
    if (!d) return reset('unavailable');
    const points = d.status === 'tracking' && Array.isArray(d.vectors)
      ? projectVectors(d.vectors,aspect) : [];
    if (!points.length || ![d.raw,d.residual].every(Number.isFinite)) {
      reset(d.status);
    } else {
      timers.clearTimeout(expiry);
      panel.dataset.status = 'tracking';
      set('status', labels.tracking);
      set('raw',(d.raw*100).toFixed(2)+'%');
      set('residual',(d.residual*100).toFixed(2)+'%');
      plot(ctx,points);
    }
    if (d.total > 0 && Number.isInteger(d.tracked)) set('count',d.tracked+' / '+d.total);
    if (Number.isFinite(d.cost_ms)) set('cost',d.cost_ms.toFixed(1)+' ms');
    expiry = timers.setTimeout(() => reset('stale'), 1000);
  }
  doc.addEventListener('visibilitychange', () => {
    if (doc.hidden && panel.dataset.status !== 'off') reset('paused');
  });
  reset();
  return {update,reset};
}
