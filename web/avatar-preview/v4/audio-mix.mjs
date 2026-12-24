// Pure audio mix targets shared by scene ambience/fx, dialogue playback and
// voice preview. Every effective gain is derived once from the persisted
// settings so no channel can be scaled by the master bus twice.
const clamp01 = (value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
};
const pct = (value, fallbackPct) => {
  const n = Number(value);
  const p = Number.isFinite(n) ? n : fallbackPct;
  return Math.max(0, Math.min(100, p)) / 100;
};

export function computeMixTargets(settings) {
  const s = settings || {};
  const master = pct(s.masterVolume, 100);
  const voice = pct(s.voiceVolume, 100);
  const ambientLevel = pct(s.ambientVolume, 60);
  const musicLevel = pct(s.musicVolume, 50);
  const ambientEnabled = s.ambientEnabled !== false;
  const musicEnabled = s.musicEnabled !== false;

  // Voice playback (player) and voice preview are both voice channels; they
  // receive exactly one master scaling. A zero master or voice level mutes both.
  const voiceGain = master * voice;
  const previewGain = voiceGain;

  // Source-level gain for the ambient buses (master is applied by the master
  // node in scene-life). FX share the ambient enable switch and level but must
  // not be scaled by master a second time.
  const ambientSourceGain = ambientEnabled ? ambientLevel * 0.34 : 0;
  const ambientGain = master * ambientSourceGain;
  const fxSourceGain = ambientEnabled ? ambientLevel * 0.75 : 0;
  const fxGain = master * fxSourceGain;
  const musicSourceGain = musicEnabled ? musicLevel : 0;
  const musicGain = master * musicSourceGain;

  return {
    masterGain: master,
    voiceVolume: voice,
    ambientLevel,
    musicLevel,
    voiceGain,
    previewGain,
    ambientEnabled,
    musicEnabled,
    ambientSourceGain,
    ambientGain,
    fxSourceGain,
    fxGain,
    musicSourceGain,
    musicGain,
    muted: voiceGain <= 0,
  };
}

export { clamp01 };
