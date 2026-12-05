/** 纯函数：把状态样本画成折线。文案不含百分比、分数或情绪词。 */
export function buildTrend(samples, { label = "最近 12 秒", limit = 480 } = {}) {
  const list = Array.isArray(samples) ? samples.filter((item) =>
    Number.isFinite(item?.valence) && Number.isFinite(item?.time)) : [];
  if (!list.length) return { path: "", caption: "等待新的视觉状态样本", empty: true, count: 0 };
  if (list.length < 2) return { path: "", caption: "已收到状态样本，继续采集以形成趋势", empty: false, count: 1 };

  const first = list[0].time;
  const last = list[list.length - 1].time;
  const span = Math.max(1, last - first);
  const step = Math.max(1, Math.ceil(list.length / limit));
  const points = [];
  for (let index = 0; index < list.length; index += step) {
    const sample = list[index];
    const x = ((sample.time - first) / span) * 240;
    const y = 28 - Math.max(-1, Math.min(1, sample.valence)) * 22;
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  const tail = list[list.length - 1];
  const tailX = ((tail.time - first) / span) * 240;
  const tailY = 28 - Math.max(-1, Math.min(1, tail.valence)) * 22;
  if (points[points.length - 1] !== `${tailX.toFixed(1)},${tailY.toFixed(1)}`) {
    points.push(`${tailX.toFixed(1)},${tailY.toFixed(1)}`);
  }
  const count = list.reduce((sum, item) => sum + (item.count ?? 1), 0);
  return { path: "M" + points.join(" L"), caption: `${label} · ${count} 个样本`, empty: false, count };
}

function mergeSamples(first, second) {
  const count = first.count + second.count;
  return {
    count,
    time: (first.time * first.count + second.time * second.count) / count,
    valence: (first.valence * first.count + second.valence * second.count) / count,
  };
}

const WINDOW_MS = 12000;
const HISTORY_LIMIT = 480;

export function createAffectTrend() {
  const charts = [
    ["#affect-chart", "#affect-line", "#affect-trend-empty", "#affect-trend-caption"],
    ["#affect-full-chart", "#affect-full-line", "#affect-full-empty", "#affect-full-caption"],
  ].map((ids) => ids.map((id) => document.querySelector(id)));
  const recent = [];
  const whole = [];
  let timer;
  let pending = false;

  function paint(elements, samples, label) {
    const [chart, line, empty, caption] = elements;
    const result = buildTrend(samples, { label });
    chart?.toggleAttribute?.("hidden", !result.path);
    line?.setAttribute?.("d", result.path);
    if (empty) empty.hidden = !result.empty;
    if (caption && caption.textContent !== result.caption) caption.textContent = result.caption;
  }

  function render() {
    pending = false;
    clearTimeout(timer);
    const now = performance.now();
    while (recent.length && recent[0].time <= now - WINDOW_MS) recent.shift();
    paint(charts[0], recent, "最近 12 秒");
    paint(charts[1], whole, "整段");
    if (recent.length) timer = setTimeout(render, Math.ceil(recent[0].time + WINDOW_MS - now));
  }

  return {
    add(valence) {
      const sample = { time: performance.now(), valence, count: 1 };
      recent.push(sample);
      whole.push(sample);
      if (whole.length > HISTORY_LIMIT) {
        const compact = [whole[0]];
        for (let index = 1; index < whole.length - 2; index += 2) {
          compact.push(mergeSamples(whole[index], whole[index + 1]));
        }
        compact.push(whole.at(-2), whole.at(-1));
        whole.splice(0, whole.length, ...compact);
      }
      if (!pending) {
        pending = true;
        requestAnimationFrame(render);
      }
    },
    clear({ all = false } = {}) {
      recent.length = 0;
      if (all) whole.length = 0;
      render();
    },
  };
}
