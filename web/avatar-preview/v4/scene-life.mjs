// v4 scene life layer (PR67 §6): per-object state, scene-mixed ambience/music,
// transient life events and the end-of-session letter/archive summary.
// Reuses the pure/asset pieces from ../sound-room.mjs, ../room-moments.mjs and
// ../scenery.mjs while keeping the single v4 Liquid Glass DOM.
import { sceneTrack } from '../sound-room.mjs';
import { composeLetter, showLetter } from '../room-moments.mjs';
import { names as SCENE_LABELS } from '../scenery.mjs';
import { computeMixTargets } from './audio-mix.mjs';
import { sanitizeEnvironment } from './context-whitelist.mjs';

const STATE_KEY = 'psyche.life.objects.v1';
const LAST_LETTER_KEY = 'psyche.life.lastLetter.v1';
const SAVED_LETTER_KEY = 'psyche-saved-letter';

// 14 scene profiles: ambience bed, wind layer, background-music level/filter.
export const SCENE_PROFILES = Object.freeze({
  lake:   { ambience: 'lake',    wind: 0.05, music: 0.55, filter: 2600 },
  dian:   { ambience: 'lake',    wind: 0.06, music: 0.50, filter: 2400 },
  room:   { ambience: 'quiet',   wind: 0.00, music: 0.62, filter: 3200 },
  forest: { ambience: 'default', wind: 0.22, music: 0.45, filter: 2800 },
  hills:  { ambience: 'default', wind: 0.32, music: 0.40, filter: 2500 },
  fog:    { ambience: 'default', wind: 0.18, music: 0.35, filter: 2200 },
  dawn:   { ambience: 'default', wind: 0.14, music: 0.50, filter: 3400 },
  sunset: { ambience: 'default', wind: 0.12, music: 0.52, filter: 3000 },
  night:  { ambience: 'quiet',   wind: 0.08, music: 0.30, filter: 1800 },
  city:   { ambience: 'default', wind: 0.10, music: 0.28, filter: 2000 },
  urban:  { ambience: 'default', wind: 0.12, music: 0.32, filter: 2100 },
  rain:   { ambience: 'rain',    wind: 0.04, music: 0.36, filter: 2300 },
  rainy:  { ambience: 'rain',    wind: 0.04, music: 0.30, filter: 1900 },
  snow:   { ambience: 'quiet',   wind: 0.16, music: 0.26, filter: 2400 },
});

export function profileFor(sceneKey) {
  const profile = SCENE_PROFILES[sceneKey] || SCENE_PROFILES.lake;
  return {
    ...profile,
    // Keep the legacy sound-room mapping visible for scenes whose weather is rain.
    legacyTrack: sceneTrack(sceneKey, sceneKey === 'rain' || sceneKey === 'rainy' ? 'rain' : '', sceneKey),
  };
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, Number.isFinite(Number(value)) ? Number(value) : 0));

/** Pure reducer for independent per-object states and one-time life events. */
export function reduceLifeState(prev, def, action = {}) {
  const state = {
    objects: { ...(prev?.objects || {}) },
    flags: { ...(prev?.flags || {}) },
    events: [...(prev?.events || [])],
  };
  const id = def?.id;
  if (!id) return state;
  const item = { ...(state.objects[id] || {}) };
  const at = action.at || Date.now();
  if (action.kind === 'hover') {
    item.hovers = (item.hovers || 0) + 1;
    item.lastHoverAt = at;
    state.objects[id] = item;
    return state;
  }
  if (action.kind !== 'click') return state;
  item.clicks = (item.clicks || 0) + 1;
  item.lastClickAt = at;
  const pressed = action.pressed === true;
  const playing = action.playing === true;
  switch (id) {
    case 'room.tea': case 'desk.tea':
      item.state = 'warm'; state.flags.tea = true;
      state.events.push({ id, type: 'tea-warmed', at });
      break;
    case 'room.cat':
      item.state = 'awake'; item.pets = (item.pets || 0) + 1; state.flags.catPetted = true;
      state.events.push({ id, type: 'cat-petted', at });
      break;
    case 'room.curtain':
      item.state = item.state === 'open' ? 'closed' : 'open';
      state.flags.curtainOpen = item.state === 'open';
      state.events.push({ id, type: 'curtain-' + item.state, at });
      break;
    case 'room.lamp': case 'lake.lamp':
      item.state = pressed ? 'on' : 'off';
      state.flags.lampLit = pressed;
      state.events.push({ id, type: 'lamp-' + item.state, at });
      break;
    case 'room.record': case 'desk.record':
      item.state = playing ? 'playing' : 'stopped';
      state.flags.musicOn = playing;
      if (playing) state.flags.musicPlayed = true;
      state.events.push({ id, type: playing ? 'record-started' : 'record-stopped', at });
      break;
    case 'room.memo': case 'desk.memo':
      item.state = 'read'; state.flags.memoRead = true;
      state.events.push({ id, type: 'memo-read', at });
      break;
    case 'desk.envelope':
      item.state = 'opened'; state.flags.envelopeOpened = true;
      state.events.push({ id, type: 'envelope-opened', at });
      break;
    default:
      if (action.pressed !== undefined) item.state = pressed ? 'on' : 'off';
      else item.state = item.state ? '' : 'touched';
      state.events.push({ id, type: 'object-click', at });
  }
  if (state.events.length > 120) state.events.splice(0, state.events.length - 120);
  state.objects[id] = item;
  return state;
}

export function initSceneLife() {
  const stage = document.getElementById('stage');
  if (!stage) return null;
  const base = import.meta.url;
  const ambienceUrls = {
    rain: new URL('../../../assets/scene/listening-room-v1/ambience/rain.wav', base).href,
    quiet: new URL('../../../assets/scene/listening-room-v1/ambience/quiet.wav', base).href,
    default: new URL('../../../assets/scene/listening-room-v1/ambience/default.wav', base).href,
    lake: new URL('../sound-room/lake.wav', base).href,
  };
  const musicUrl = new URL('../sound-room/music.wav', base).href;
  const fxUrls = {
    tea: new URL('../sound-room/tea.wav', base).href,
    lamp: new URL('../sound-room/lamp.wav', base).href,
    paper: new URL('../sound-room/paper.wav', base).href,
    water: new URL('../sound-room/water.wav', base).href,
  };

  let lifeState = { objects: {}, flags: {}, events: [] };
  try {
    const raw = JSON.parse(localStorage.getItem(STATE_KEY) || '{}');
    if (raw && typeof raw.objects === 'object') lifeState.objects = raw.objects;
  } catch (error) {}
  function persistState() {
    try {
      // Object states persist; session flags/events stay in memory for this session's letter.
      localStorage.setItem(STATE_KEY, JSON.stringify({ objects: lifeState.objects }));
    } catch (error) {}
  }

  let sceneKey = (typeof window.__psyche?.scene === 'function' && window.__psyche.scene())
    || stage.dataset.scene || 'lake';
  let settings = {};
  let ducking = false;
  let dialogueState = 'ready';
  let userMusicOn = null;   // room turntable override: null auto, true on, false stopped
  let ended = false;
  let unlocked = false;
  let starting = null;
  let ctx = null;
  let master = null, ambientBus = null, musicBus = null, fxBus = null;
  let windGain = null, musicGain = null, musicFilter = null, musicSource = null;
  let buffers = {};
  const ambienceGains = {};
  let engineState = 'idle';
  let engineError = '';
  let lastLetter = null;
  let suspendTimer = 0;

  function mixSnapshot() {
    const profile = profileFor(sceneKey);
    const s = settings || {};
    const masterV = clamp((s.masterVolume ?? 100) / 100, 0, 1);
    const ambientV = clamp((s.ambientVolume ?? 60) / 100, 0, 1) * (s.ambientEnabled === false ? 0 : 1);
    const musicV = clamp((s.musicVolume ?? 50) / 100, 0, 1) * (s.musicEnabled === false ? 0 : 1);
    const duck = ducking ? 0.35 : 1;
    // One shared turntable state across all 14 scenes: initial auto=1,
    // explicitly playing=1.7, explicitly stopped=0; stopped never resumes on scene switch.
    const recordBoost = userMusicOn === true ? 1.7 : userMusicOn === false ? 0 : 1;
    const targets = computeMixTargets(s);
    // ambienceGain/musicGain stay pre-master source targets (the master node
    // scales the buses once); *GainEffective fields expose the audible result.
    return {
      scene: sceneKey,
      ambience: profile.ambience,
      legacyTrack: profile.legacyTrack,
      filter: profile.filter,
      masterGain: targets.masterGain,
      ambienceGain: +((targets.ambientSourceGain) * duck).toFixed(4),
      ambienceGainEffective: +(targets.ambientGain * duck).toFixed(4),
      windGain: +(profile.wind * ambientV * duck).toFixed(4),
      windGainEffective: +(profile.wind * ambientV * targets.masterGain * duck).toFixed(4),
      musicGain: +Math.min(1, profile.music * musicV * duck * recordBoost).toFixed(4),
      musicGainEffective: +Math.min(1, targets.masterGain * profile.music * musicV * duck * recordBoost).toFixed(4),
      fxSourceGain: targets.fxSourceGain,
      fxGain: targets.fxGain,
      voiceGain: targets.voiceGain,
      previewGain: targets.previewGain,
      ambientEnabled: targets.ambientEnabled,
      ducking,
      recordBoost,
      engineState,
    };
  }

  function applyMix(immediate = false) {
    const mix = mixSnapshot();
    if (ctx) {
      const now = ctx.currentTime;
      const tau = immediate ? 0.01 : 0.78;
      if (master) master.gain.setTargetAtTime(mix.masterGain, now, 0.06);
      for (const [name, gain] of Object.entries(ambienceGains)) {
        const target = name === mix.ambience ? 0.34 * clamp((settings.ambientVolume ?? 60) / 100, 0, 1)
          * (settings.ambientEnabled === false ? 0 : 1) * (ducking ? 0.35 : 1) : 0;
        gain.gain.setTargetAtTime(target, now, tau);
      }
      if (windGain) windGain.gain.setTargetAtTime(mix.windGain, now, tau);
      if (musicGain) musicGain.gain.setTargetAtTime(mix.musicGain, now, 0.75);
        if (musicFilter) musicFilter.frequency.setTargetAtTime(mix.filter, now, 0.9);
    }
    window.__psycheTelemetry?.setScene({
      scene: sceneKey, profile: profileFor(sceneKey), mix, engineState, ducking,
      objects: Object.keys(lifeState.objects).length, flags: { ...lifeState.flags },
    });
    return mix;
  }

  function loadBuffer(name, url) {
    if (buffers[name]) return Promise.resolve(buffers[name]);
    return fetch(url).then((res) => {
      if (!res.ok) throw new Error('sound asset ' + name + ' HTTP ' + res.status);
      return res.arrayBuffer();
    }).then((arr) => ctx.decodeAudioData(arr)).then((buffer) => {
      buffers[name] = buffer;
      return buffer;
    });
  }

  function ensureStarted() {
    if (ended) return Promise.resolve(false);
    if (starting) return starting;
    starting = (async () => {
      try {
        if (!ctx) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) throw new Error('AudioContext 不可用');
          ctx = new AC();
          master = ctx.createGain(); master.gain.value = 0; master.connect(ctx.destination);
          ambientBus = ctx.createGain(); ambientBus.gain.value = 1; ambientBus.connect(master);
          musicBus = ctx.createGain(); musicBus.gain.value = 1; musicBus.connect(master);
          fxBus = ctx.createGain(); fxBus.gain.value = 1; fxBus.connect(master);
          // Wind layer: filtered noise loop, level varies with profile.wind.
          const noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
          const data = noise.getChannelData(0);
          let last = 0;
          for (let i = 0; i < data.length; i += 1) {
            const white = Math.random() * 2 - 1;
            last = (last + 0.02 * white) / 1.02;
            data[i] = last * 3.2;
          }
          const windSource = ctx.createBufferSource();
          windSource.buffer = noise; windSource.loop = true;
          const windFilter = ctx.createBiquadFilter();
          windFilter.type = 'bandpass'; windFilter.frequency.value = 420; windFilter.Q.value = 0.6;
          windGain = ctx.createGain(); windGain.gain.value = 0;
          windSource.connect(windFilter).connect(windGain).connect(ambientBus);
          windSource.start();
          musicFilter = ctx.createBiquadFilter();
          musicFilter.type = 'lowpass'; musicFilter.frequency.value = profileFor(sceneKey).filter;
          musicGain = ctx.createGain(); musicGain.gain.value = 0;
          musicFilter.connect(musicGain).connect(musicBus);
        }
        await ctx.resume().catch(() => {});
        await Promise.all(Object.entries(ambienceUrls).map(([name, url]) => loadBuffer('amb:' + name, url)));
        await loadBuffer('music', musicUrl);
        await Promise.all(Object.entries(fxUrls).map(([name, url]) => loadBuffer('fx:' + name, url).catch(() => null)));
        for (const name of Object.keys(ambienceUrls)) {
          const source = ctx.createBufferSource();
          source.buffer = buffers['amb:' + name]; source.loop = true;
          const gain = ctx.createGain(); gain.gain.value = 0;
          source.connect(gain).connect(ambientBus); source.start();
          ambienceGains[name] = gain;
        }
        musicSource = ctx.createBufferSource();
        musicSource.buffer = buffers.music; musicSource.loop = true;
        musicSource.connect(musicFilter); musicSource.start();
        engineState = 'ready'; engineError = '';
        applyMix(true);
        return true;
      } catch (error) {
        engineState = 'error';
        engineError = String((error && error.message) || error);
        console.warn('场景声音未能启动', error);
        return false;
      } finally {
        if (engineState !== 'ready') starting = null;
      }
    })();
    return starting;
  }

  function unlock() {
    if (unlocked) {
      if (ctx && ctx.state === 'suspended' && !ended) ctx.resume().catch(() => {});
      return;
    }
    unlocked = true;
    ensureStarted();
  }

  function playFx(name) {
    if (!ctx || ctx.state !== 'running') return false;
    const buffer = buffers['fx:' + name];
    if (!buffer) return false;
    const source = ctx.createBufferSource(); source.buffer = buffer;
    const gain = ctx.createGain();
    // fxBus feeds the master node, so the per-click source gain must not
    // include master again; it follows the ambient level/enable switch.
    const targets = computeMixTargets(settings || {});
    gain.gain.value = targets.fxSourceGain;
    source.connect(gain).connect(fxBus); source.start();
    return true;
  }

  let noteEl = null, noteTimer = 0;
  function lifeNote(text, def) {
    if (!noteEl) {
      noteEl = document.createElement('div');
      noteEl.className = 'life-note glass';
      noteEl.setAttribute('role', 'status');
      stage.append(noteEl);
    }
    noteEl.textContent = text;
    noteEl.style.left = ((def?.anchor?.x ?? 0.5) * 1600) + 'px';
    noteEl.style.top = ((def?.anchor?.y ?? 0.5) * 900 - 12) + 'px';
    noteEl.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { if (noteEl) noteEl.hidden = true; }, 1900);
  }

  function syncRecordButtons() {
    const on = lifeState.flags.musicOn === true;
    for (const btn of document.querySelectorAll('.life-object[data-id="room.record"], .desk-item[data-desk="record"]')) {
      btn.classList.toggle('playing', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }
  function setScene(key, { immediate = false } = {}) {
    if (SCENE_PROFILES[key]) {
      const prev = sceneKey;
      if (prev !== key) {
        // Per-scene isolation: old scene's lamp/tea/object states never leak
        // into the new scene context. Music playback state persists across
        // scenes (U072: stopped stays stopped), and the user's local note stays.
        const keep = {
          musicOn: !!lifeState.flags.musicOn,
          musicPlayed: !!lifeState.flags.musicPlayed,
          note: lifeState.flags.note,
          includeNote: !!lifeState.flags.includeNote,
        };
        lifeState = { objects: {}, flags: keep, events: lifeState.events.slice(-40) };
        persistState();
      }
      sceneKey = key;
      syncRecordButtons();
    }
    return applyMix(immediate);
  }

  function applySettings(next) {
    settings = { ...(next || {}) };
    return applyMix(false);
  }

  function setDialogueState(state) {
    dialogueState = state || 'ready';
    const nextDuck = ['speaking', 'preparing', 'tts_preparing'].includes(dialogueState);
    if (nextDuck !== ducking) {
      ducking = nextDuck;
      applyMix(false);
    }
  }

  function objectHover(def) {
    if (!def || ended) return;
    lifeState = reduceLifeState(lifeState, def, { kind: 'hover' });
    persistState();
  }

  function objectClick(def, el) {
    if (!def || !el || ended) return;
    unlock();
    const pressed = el.getAttribute('aria-pressed') === 'true'
      || el.classList.contains('on') || el.classList.contains('playing');
    const playing = el.classList.contains('playing');
    const isRecord = def.id === 'room.record' || def.id === 'desk.record';
    lifeState = reduceLifeState(lifeState, def, {
      kind: 'click', pressed, playing: isRecord ? playing : undefined,
      at: Date.now(),
    });
    persistState();
    const item = lifeState.objects[def.id] || {};
    el.dataset.lifeState = item.state || 'touched';
    let message = '';
    switch (def.id) {
      case 'room.tea': case 'desk.tea':
        playFx('tea'); message = '茶还温着，慢慢来。'; break;
      case 'room.record': case 'desk.record':
        userMusicOn = playing; applyMix(false); syncRecordButtons();
        message = playing ? '唱片开始转动 · 窗边琴声' : '唱片停下了'; break;
      case 'room.cat':
        message = '呼噜呼噜…它翻了个身。'; break;
      case 'room.curtain':
        message = item.state === 'open' ? '窗帘被风吹开了一点。' : '窗帘慢慢合上了。'; break;
      case 'room.lamp': case 'lake.lamp':
        playFx('lamp'); message = pressed ? '灯亮了，屋子暖了一点。' : '灯熄了。'; break;
      case 'room.memo': case 'desk.memo':
        playFx('paper'); break;
      case 'desk.envelope':
        playFx('paper'); message = '拆开信封，看看普绪喀写给你的回信。'; break;
      default:
        if (pressed) playFx('lamp');
        else if (String(def.id).includes('water') || def.id === 'lake.boat') playFx('water');
        else if (String(def.id).includes('memo')) playFx('paper');
    }
    if (message) lifeNote(message, def);
  }

  function resolveLetterSource(source) {
    if (source && typeof source === 'object' && typeof source.roleName === 'string' && source.roleName) {
      return { roleId: typeof source.roleId === 'string' ? source.roleId : '', roleName: source.roleName };
    }
    const roleId = (window.__psycheRole && window.__psycheRole()) || '';
    const roleName = (window.__psycheRoleName && window.__psycheRoleName()) || '助手';
    return { roleId, roleName };
  }

  function buildLetter({ turns = 0, messages = [], source = null } = {}) {
    const flags = lifeState.flags || {};
    const baseLines = composeLetter({
      turns,
      tea: !!flags.tea,
      music: !!(flags.musicPlayed || flags.musicOn),
      note: flags.note || '', include: !!(flags.note && flags.includeNote),
    });
    const sceneLabel = SCENE_LABELS[sceneKey] || sceneKey;
    const discovered = (window.__psyche && window.__psyche.discovered) ? window.__psyche.discovered() : [];
    const extra = ['今天我们在「' + sceneLabel + '」里待了一会儿。'];
    if (discovered.length) extra.push('你点开过 ' + discovered.length + ' 个场景小物，它们都还记得你。');
    if (flags.envelopeOpened && !flags.note) extra.push('信封已经被你拆开过一次，回信一直放在桌上。');
    const userTurns = messages.filter((m) => m.role === 'user').length;
    const lines = [baseLines[0], extra[0], ...(extra[1] ? [extra[1]] : []), ...(extra[2] ? [extra[2]] : []), ...baseLines.slice(1)];
    // Never retain a copy of the note text in the letter object: only the
    // explicitly included lines (when includeNote is checked) may contain it.
    return {
      lines, turns: userTurns || turns, scene: sceneKey, source: resolveLetterSource(source),
      flags: { tea: !!flags.tea, music: !!(flags.musicPlayed || flags.musicOn), noteIncluded: !!(flags.note && flags.includeNote) },
    };
  }

  function setNote(text, include) {
    const note = String(text || '').trim().slice(0, 80);
    lifeState.flags.note = note;
    lifeState.flags.includeNote = !!(note && include);
    // Editing/unchecking the note invalidates any unsaved preview/export source.
    lastLetter = null;
    document.querySelectorAll('dialog.letter-wrap').forEach((dialog) => {
      try { dialog.close(); } catch (error) {}
      try { dialog.remove(); } catch (error) {}
    });
    lifeState.events.push({ id: 'desk.memo', type: note ? 'memo-written' : 'memo-cleared', at: Date.now() });
    window.__psycheTelemetry?.log('object', 'memo', { chars: note.length, include: !!include });
    return note;
  }

  function safeStoredLines(stored) {
    let lines = Array.isArray(stored?.lines) ? stored.lines.map(String) : [];
    const flags = stored && typeof stored.flags === 'object' && stored.flags ? stored.flags : {};
    const hiddenNote = typeof flags.note === 'string' ? flags.note.trim() : '';
    // Legacy records may hide an unselected note. It was never authorized for
    // display, so strip note-bearing lines and never carry flags forward.
    if (hiddenNote && flags.includeNote !== true) {
      lines = lines.filter((line) => !line.includes(hiddenNote));
    }
    return lines;
  }
  function storedLetter(kind) {
    const key = kind === 'saved' ? SAVED_LETTER_KEY : LAST_LETTER_KEY;
    let raw = null;
    try { raw = localStorage.getItem(key); } catch (error) { return null; }
    if (raw == null) return null;
    try {
      const stored = JSON.parse(raw);
      const lines = safeStoredLines(stored);
      if (lines.length) return { ...stored, lines };
      return { broken: true, lines: [], turns: 0 };
    } catch (error) {
      return { broken: true, lines: [], turns: 0 };
    }
  }
  function sanitizeStoredLetter(letter) {
    const src = resolveLetterSource(letter && letter.source);
    // Allowed local card fields only: version, display lines, current scene, share count.
    return {
      version: 2, lines: (letter?.lines || []).map(String), turns: Number(letter?.turns || 0),
      scene: letter?.scene || sceneKey, source: { roleId: src.roleId, roleName: src.roleName },
    };
  }
  function saveCurrentLetter(letter = lastLetter) {
    if (!letter || !Array.isArray(letter.lines) || !letter.lines.length) return false;
    try {
      const clean = sanitizeStoredLetter(letter);
      localStorage.setItem(SAVED_LETTER_KEY, JSON.stringify(clean));
      const readBack = JSON.parse(localStorage.getItem(SAVED_LETTER_KEY) || 'null');
      if (!readBack || JSON.stringify(readBack.lines) !== JSON.stringify(clean.lines)
          || Number(readBack.turns) !== clean.turns) return false;
      window.__psycheTelemetry?.log('letter', 'saved', { turns: Number(letter.turns || 0), lines: letter.lines.length });
      return true;
    } catch (error) { return false; }
  }
  function previewLetter() {
    const messages = (typeof window.__psycheConversation === 'function' && window.__psycheConversation()) || [];
    const turns = messages.filter((m) => m.role === 'user').length;
    const built = buildLetter({ turns, messages });
    lastLetter = built;
    // Preview is memory-only: no localStorage write until explicit save.
    showLetter(built.lines, built.turns, built.source, { onSave: () => saveCurrentLetter(built), needsOverwriteConfirm: () => !!storedLetter('saved') });
    lifeState.events.push({ id: 'desk.envelope', type: 'letter-opened', at: Date.now() });
    window.__psycheTelemetry?.log('letter', 'opened', { scene: sceneKey, turns: built.turns, lines: built.lines.length });
    return built;
  }

  function contextState() {
    const mix = mixSnapshot();
    const flags = lifeState.flags || {};
    // Only finite current-scene object states; never note/letter contents,
    // click counts, positions, engine paths or other scenes' objects.
    const states = Object.entries(lifeState.objects || {})
      .filter(([, item]) => item && typeof item.state === 'string' && item.state)
      .slice(0, 6)
      .map(([id, item]) => id + ':' + item.state);
    const raw = [
      'scene=' + sceneKey,
      'ambience=' + mix.ambience,
      'wind=' + (mix.windGain > 0.15 ? 'breeze' : 'calm'),
      'music=' + (flags.musicOn ? 'on' : 'off'),
      'ducking=' + (mix.ducking ? 'on' : 'off'),
      'lamp=' + (flags.lampLit ? 'on' : 'off'),
      'tea=' + (flags.tea ? 'warm' : 'cold'),
      ...(states.length ? ['objects=' + states.join(',')] : []),
    ].join(';');
    return sanitizeEnvironment(raw, sceneKey) || ('scene=' + sceneKey);
  }

  function finish(context = {}) {
    ended = true;
    clearTimeout(noteTimer);
    clearTimeout(suspendTimer);
    if (noteEl) noteEl.hidden = true;
    if (ctx) {
      const now = ctx.currentTime;
      for (const bus of [ambientBus, musicBus, fxBus]) {
        if (bus) bus.gain.setTargetAtTime(0, now, 0.09);
      }
      suspendTimer = setTimeout(() => {
        suspendTimer = 0;
        try { ctx?.suspend(); } catch (error) {}
      }, 320);
    }
    lastLetter = buildLetter(context);
    // End-session letter is previewed in memory; only the explicit save button writes storage.
    return lastLetter.lines;
  }

  // Start a fresh page-level conversation without reloading: keep persisted
  // object states and loaded audio buffers, clear session flags/letter/note.
  function beginSession() {
    ended = false;
    clearTimeout(noteTimer);
    clearTimeout(suspendTimer);
    suspendTimer = 0;
    if (noteEl) noteEl.hidden = true;
    lifeState = { objects: lifeState.objects || {}, flags: {}, events: [] };
    lastLetter = null;
    ducking = false;
    dialogueState = 'ready';
    userMusicOn = null;
    if (ctx) {
      try { ctx.resume().catch(() => {}); } catch (error) {}
    }
    applyMix(true);
    window.__psycheTelemetry?.log('session', 'new-conversation', { scene: sceneKey });
    return true;
  }

  function showCurrentLetter() {
    if (!lastLetter) return false;
    showLetter(lastLetter.lines, lastLetter.turns, lastLetter.source, { onSave: () => saveCurrentLetter(lastLetter), needsOverwriteConfirm: () => !!storedLetter('saved') });
    return true;
  }

  function showStoredLetter(kind) {
    const stored = storedLetter(kind);
    if (!stored || stored.broken || !stored.lines.length) return false;
    showLetter(stored.lines, stored.turns || 0, stored.source || resolveLetterSource(), {});
    return true;
  }

  function showLastLetter() {
    for (const kind of ['saved', 'legacy']) {
      if (showStoredLetter(kind)) return true;
    }
    return false;
  }

  function storedLetterInfo() {
    const out = [];
    for (const [kind, label] of [['saved', '已保存的回信'], ['legacy', '旧版回信']]) {
      const stored = storedLetter(kind);
      if (stored) out.push({ kind, label: stored.broken ? label + '（记录损坏）' : label, broken: !!stored.broken, turns: Number(stored.turns || 0), lines: stored.lines.length });
    }
    return out;
  }

  function clearStoredLetter(kind) {
    const key = kind === 'saved' ? SAVED_LETTER_KEY : LAST_LETTER_KEY;
    try { localStorage.removeItem(key); } catch (error) { return false; }
    // Drop in-memory preview references and any open letter dialog for this entry.
    lastLetter = null;
    document.querySelectorAll('dialog.letter-wrap').forEach((dialog) => {
      try { dialog.close(); } catch (error) {}
      try { dialog.remove(); } catch (error) {}
    });
    return true;
  }

  const gesture = () => unlock();
  document.addEventListener('pointerdown', gesture, { capture: true, passive: true });
  document.addEventListener('keydown', gesture, { capture: true });
  window.addEventListener('pagehide', () => {
    if (ctx) { try { ctx.suspend(); } catch (error) {} }
  });
  window.addEventListener('storage', (event) => {
    if (event.key !== SAVED_LETTER_KEY && event.key !== LAST_LETTER_KEY) return;
    if (event.newValue == null) {
      lastLetter = null;
      document.querySelectorAll('dialog.letter-wrap').forEach((dialog) => {
        try { dialog.close(); } catch (error) {}
        try { dialog.remove(); } catch (error) {}
      });
      try { window.__psycheRenderProfile?.(); } catch (error) {}
    }
  });

  setScene(sceneKey, { immediate: true });
  applySettings((typeof window.__psycheGetSettings === 'function' && window.__psycheGetSettings()) || {});

  return {
    profile: () => profileFor(sceneKey),
    mix: () => mixSnapshot(),
    state: () => ({
      objects: lifeState.objects, flags: { ...lifeState.flags }, events: [...lifeState.events],
      engineState, engineError, unlocked, scene: sceneKey, ended,
    }),
    contextState,
    setNote,
    previewLetter,
    setScene, applySettings, setDialogueState,
    objectClick, objectHover,
    unlock,
    finish,
    beginSession,
    buildLetter,
    showLetter: showCurrentLetter,
    showLastLetter,
    showStoredLetter,
    storedLetterInfo,
    clearStoredLetter,
    saveCurrentLetter,
    lastLetter: () => lastLetter,
  };
}
