// Testable Chinese syllable -> viseme mapping (PR67 §15.5).
// Used when TTS supplies phoneme/syllable timing; live-session's RMS meter is
// still the fallback when the current TTS backend provides no timestamps.
export const VISEMES = Object.freeze(['A', 'O', 'E', 'I', 'U', 'NV', 'M', 'F', 'L', 'WQ', 'CLOSED']);

// Mandarin finals grouped by mouth shape (a compact, documented heuristic).
const FINAL_VISEME = [
  [/^(?:iang|uang|ang|ao|iao|ai|uai|a|ia|ua|uan|an|ian)$/, 'A'],
  [/^(?:iong|ong|ou|iu|uo|o)$/, 'O'],
  [/^(?:er|en|eng|e|ie|ei|uei)$/, 'E'],
  [/^(?:ing|in|i)$/, 'I'],
  [/^(?:u|un|uen|ui|uai)$/, 'U'],
  [/^(?:v|ve|van|vn)$/, 'NV'],
  [/^(?:m|n|ng)$/, 'M'],
  [/^(?:f|h|hm)$/, 'F'],
  [/^(?:l|r|zh|ch|sh|z|c|s|j|q|x|b|p|d|t|g|k)$/, 'L'],
];
const INITIALS = ['zh', 'ch', 'sh', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h',
  'j', 'q', 'x', 'r', 'z', 'c', 's', 'y', 'w'];

export function stripTone(syllable) {
  const nfd = String(syllable || '').toLowerCase().trim().normalize('NFD');
  return nfd.replace(/u\u0308/g, 'v').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
}

/** Map one pinyin syllable ("ni3", "hao", "zhong") to a viseme id. */
export function visemeForSyllable(syllable) {
  const s = stripTone(syllable);
  if (!s) return 'CLOSED';
  if (/^(?:m|n|ng|hm|hng)$/.test(s)) return 'M';
  let final = s;
  for (const initial of INITIALS) {
    if (s.startsWith(initial) && s.length > initial.length) {
      final = s.slice(initial.length);
      // y/w are spelling glides: yi/ya/ye/yu/wu/wa/wo use the following vowel.
      if (initial === 'y' && /^i/.test(final) === false && final.length) final = final;
      break;
    }
  }
  if (s === 'zhi' || s === 'chi' || s === 'shi' || s === 'ri' || s === 'zi' || s === 'ci' || s === 'si') {
    return 'I';
  }
  if (s === 'yu' || s === 'yue' || s === 'yuan' || s === 'yun' || s === 'lv' || s === 'lve' || s === 'nv') {
    return 'NV';
  }
  for (const [pattern, viseme] of FINAL_VISEME) if (pattern.test(final)) return viseme;
  // Fallback: first vowel present in the syllable.
  if (/[a]/.test(s)) return 'A';
  if (/[o]/.test(s)) return 'O';
  if (/[e]/.test(s)) return 'E';
  if (/[i]/.test(s)) return 'I';
  if (/[u]/.test(s)) return 'U';
  if (/v/.test(s)) return 'NV';
  return 'CLOSED';
}

/** Mouth pose compatible with the PR65 rig / avatar pose contract. */
export function mouthForViseme(viseme, amount = 1) {
  const level = Math.max(0, Math.min(1, Number(amount) || 0));
  switch (viseme) {
    case 'A': return { mouth: 'wide', mouthLevel: 0.92 * level, jawLevel: 0.9 * level, mouthTone: 0.5 };
    case 'O': return { mouth: 'round', mouthLevel: 0.78 * level, jawLevel: 0.6 * level, mouthTone: 0.55 };
    case 'E': return { mouth: 'slightly_open', mouthLevel: 0.62 * level, jawLevel: 0.45 * level, mouthTone: 0.45 };
    case 'I': return { mouth: 'slightly_open', mouthLevel: 0.46 * level, jawLevel: 0.3 * level, mouthTone: 0.4 };
    case 'U': return { mouth: 'round', mouthLevel: 0.55 * level, jawLevel: 0.35 * level, mouthTone: 0.5 };
    case 'NV': return { mouth: 'round', mouthLevel: 0.5 * level, jawLevel: 0.3 * level, mouthTone: 0.45 };
    case 'M': case 'F': return { mouth: 'pressed', mouthLevel: 0.12 * level, jawLevel: 0.05 * level, mouthTone: 0.35 };
    case 'L': return { mouth: 'slightly_open', mouthLevel: 0.38 * level, jawLevel: 0.25 * level, mouthTone: 0.4 };
    case 'WQ': return { mouth: 'round', mouthLevel: 0.42 * level, jawLevel: 0.25 * level, mouthTone: 0.45 };
    default: return { mouth: 'closed', mouthLevel: 0, jawLevel: 0, mouthTone: 0.45 };
  }
}

/**
 * Build a syllable timeline from TTS-provided syllable records:
 * [{ pinyin: "ni3", text: "你", startMs, endMs }]
 */
export function buildVisemeTimeline(syllables) {
  if (!Array.isArray(syllables)) return [];
  return syllables
    .filter((item) => item && Number.isFinite(item.startMs) && Number.isFinite(item.endMs)
      && item.endMs > item.startMs)
    .map((item) => ({
      text: item.text || '',
      pinyin: item.pinyin || '',
      viseme: visemeForSyllable(item.pinyin || ''),
      startMs: item.startMs,
      endMs: item.endMs,
    }));
}

/** Find the active viseme at playback time (ms), or CLOSED outside ranges. */
export function visemeAt(timeline, nowMs, { amount = 1 } = {}) {
  if (!Array.isArray(timeline) || !timeline.length) return { viseme: 'CLOSED', ...mouthForViseme('CLOSED') };
  for (const item of timeline) {
    if (nowMs >= item.startMs && nowMs < item.endMs) {
      return { viseme: item.viseme, ...mouthForViseme(item.viseme, amount) };
    }
  }
  return { viseme: 'CLOSED', ...mouthForViseme('CLOSED') };
}
