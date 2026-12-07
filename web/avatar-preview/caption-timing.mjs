// 字幕节奏：纯函数，便于单测，也不让播放器/会话层各写一套。
//
// 目标不是“按固定字速念”，而是让字幕跟着**真正播出来的音频**走：
//   - audioPosition 只累计已经播放的音频段，TTS 断流期间不会偷偷前进；
//   - 非 final 阶段永远留一小段尾巴，避免字幕先于声音写完；
//   - 最后一包到达后用这一句的真实时长校准速率。

const CJK = /[㐀-鿿豈-﫿]/;
const LATIN = /[A-Za-z0-9]/;
const SPACE = /\s/;
const PUNCT = new Set([..."，。！？；：、…—,.!?;:"]);
const CLOSING = new Set([..."）)】」』”’》"]);
// 引号/括号/ Markdown 标记不发音，字幕也不该为它们留时间；
// 否则“他说**好**”的音频只有“好”，字幕却多走三个字符。
const SILENT = new Set([..."“”‘’「」『』\"（）()【】[]*_`#>"]);
const EMOJI = /\p{Extended_Pictographic}/u;

export function segmentGraphemes(text) {
  const value = String(text ?? "");
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(value)]
      .map((item) => item.segment);
  }
  return Array.from(value);
}

export function timingWeights(chars) {
  // 连续的“——”“……”以及 ASCII “--”“...”在口语里都是一个停顿，
  // 不能被逐字计成多次长停顿。第一个字符承担整个停顿，后续为 0。
  const weights = [];
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    const next = chars[index + 1];
    const prev = chars[index - 1];
    const pauseRun = char === "—" || char === "…" || char === "-" || char === ".";
    if (pauseRun) {
      // 数字之间的连字符是“到”，不是长停顿。
      if (char === "-" && /\d/.test(prev ?? "") && /\d/.test(next ?? "")) {
        weights.push(0.35);
      } else {
        weights.push(prev === char ? 0 : 1.9);
      }
      continue;
    }
    if (SILENT.has(char)) weights.push(0);
    else if (PUNCT.has(char)) weights.push(1.9);
    else if (CLOSING.has(char)) weights.push(1.2);
    else if (SPACE.test(char)) weights.push(0.25);
    else if (CJK.test(char)) weights.push(1.0);
    else if (LATIN.test(char)) weights.push(0.55);
    else if (EMOJI.test(char)) weights.push(1.0);
    else weights.push(1.0);
  }
  return weights;
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/**
 * @param {string[]} chars 字素
 * @param {number[]} weights timingWeights(chars)
 * @param {{elapsedMs:number,totalMs:number,final:boolean,shown?:number,
 *   reserveMs?:number,defaultMsPerChar?:number}} options
 * @returns {number} 应显示的字素数（单调不减）
 */
export function revealCount(chars, weights, {
  elapsedMs = 0, totalMs = 0, final = false, shown = 0,
  reserveMs = 900, defaultMsPerChar = 215,
} = {}) {
  const total = chars.length;
  if (!total) return 0;
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || total;
  const known = final && Number.isFinite(totalMs) && totalMs > 0;
  const msPerChar = known ? clamp(totalMs / totalWeight, 70, 450) : defaultMsPerChar;

  let elapsed = 0;
  let target = 0;
  for (let index = 0; index < total; index += 1) {
    const cost = weights[index] * msPerChar;
    if (elapsed + cost > elapsedMs + 1e-6) break;
    elapsed += cost;
    target = index + 1;
  }
  if (!final) {
    // 留出尾巴：音频还没播完，字幕就不该先写完。
    const reserve = Math.max(1, Math.ceil(reserveMs / msPerChar));
    target = Math.min(target, Math.max(0, total - reserve));
  } else if (known && elapsedMs >= totalMs) {
    target = total;
  }
  return Math.max(shown, Math.min(total, target));
}

/**
 * 已播放的音频秒数：把每个音频段在 [startAt, startAt+duration] 内截断后相加。
 * 段与段之间的静默/断流不计入，因此不会出现“没声音但字幕在走”。
 */
export function audioPosition(segments, when) {
  let played = 0;
  for (const segment of segments) {
    played += clamp(when - segment.startAt, 0, segment.duration);
  }
  return played;
}
