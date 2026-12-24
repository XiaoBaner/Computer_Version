// Shared client-side context whitelist (must mirror app/context_guard.py and
// spec/03-ui.md §03.7). Only current committed scene, whitelisted object IDs,
// finite enum states and complete environment key/value fields may leave the UI.
export const SCENE_IDS = Object.freeze([
  'lake', 'room', 'rainy', 'urban', 'dian', 'forest', 'hills',
  'fog', 'dawn', 'sunset', 'night', 'city', 'rain', 'snow',
]);

export const SCENE_ALLOWED = Object.freeze({
  lake: ['lake.reeds', 'lake.boat', 'lake.lamp', 'lake.water'],
  room: ['room.curtain', 'room.memo', 'room.lamp', 'room.cat', 'room.tea', 'room.record'],
  rainy: ['rainy.bokeh', 'rainy.glass'],
  urban: ['urban.sign', 'urban.taxi', 'urban.shop', 'urban.snow'],
  dian: ['dian.gulls', 'dian.boat', 'dian.water'],
  forest: ['forest.ferns', 'forest.leaves', 'forest.light'],
  hills: ['hills.cloud', 'hills.car', 'hills.sun'],
  fog: ['fog.ferns', 'fog.dew', 'fog.light'],
  dawn: ['dawn.grass', 'dawn.tree', 'dawn.sun'],
  sunset: ['sunset.reeds', 'sunset.trees', 'sunset.glow'],
  night: ['night.fireflies', 'night.star'],
  city: ['city.windows', 'city.tower'],
  rain: ['rain.umbrella', 'rain.puddle', 'rain.car'],
  snow: ['snow.frost', 'snow.pane'],
});

export const DESK_IDS = Object.freeze(['desk.memo', 'desk.tea', 'desk.record', 'desk.envelope']);
const AMBIENCE = new Set(['quiet', 'default', 'lake', 'rain']);
const ENV_KEYS = ['scene', 'ambience', 'wind', 'music', 'ducking', 'lamp', 'tea', 'objects'];
const ENUM_VALUES = {
  wind: ['calm', 'breeze'], music: ['on', 'off'], ducking: ['on', 'off'],
  lamp: ['on', 'off'], tea: ['warm', 'cold'],
};
const STATES = new Set([
  'on', 'off', 'open', 'closed', 'warm', 'cold', 'playing', 'stopped',
  'read', 'opened', 'awake', 'touched', 'lit', 'unlit', 'active', 'inactive',
]);
const MAX_DISCOVERED = 64;
const MAX_ID_LEN = 80;
const MAX_ENV_LEN = 240;
const MAX_OBJECTS = 10;

export function validScene(scene) {
  return typeof scene === 'string' && SCENE_IDS.includes(scene);
}

export function sanitizeDiscovered(list, scene) {
  if (!validScene(scene) || !Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_ID_LEN) continue;
    if (!SCENE_ALLOWED[scene].includes(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_DISCOVERED) break;
  }
  return out;
}

export function sanitizeObjectId(id, scene) {
  if (!validScene(scene) || typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LEN) return undefined;
  if (!SCENE_ALLOWED[scene].includes(id) && !DESK_IDS.includes(id)) return undefined;
  return id;
}

function assembleEnvironment(fields, objects) {
  const parts = ['scene=' + fields.scene];
  for (const key of ['ambience', 'wind', 'music', 'ducking', 'lamp', 'tea']) {
    if (fields[key]) parts.push(key + '=' + fields[key]);
  }
  if (objects.length) parts.push('objects=' + objects.join(','));
  return parts.join(';');
}

export function sanitizeEnvironment(raw, scene) {
  if (!validScene(scene) || typeof raw !== 'string') return '';
  const map = {};
  const seenKeys = new Set();
  let sceneMismatch = false;
  for (const token of raw.split(';').map((t) => t.trim()).filter(Boolean)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (!ENV_KEYS.includes(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (key === 'scene') {
      if (value === scene) map.scene = value; else sceneMismatch = true;
    } else if (key === 'ambience') {
      if (AMBIENCE.has(value)) map.ambience = value;
    } else if (ENUM_VALUES[key]) {
      if (ENUM_VALUES[key].includes(value)) map[key] = value;
    } else if (key === 'objects') {
      const items = [];
      const seen = new Set();
      for (const pair of value.split(',').map((v) => v.trim()).filter(Boolean)) {
        const colon = pair.indexOf(':');
        if (colon <= 0) continue;
        const id = pair.slice(0, colon);
        const state = pair.slice(colon + 1);
        if (id.length === 0 || id.length > MAX_ID_LEN) continue;
        if (!SCENE_ALLOWED[scene].includes(id) && !DESK_IDS.includes(id)) continue;
        if (!STATES.has(state) || seen.has(id)) continue;
        seen.add(id);
        items.push(id + ':' + state);
        if (items.length >= MAX_OBJECTS) break;
      }
      if (items.length) map.objects = items.join(',');
    }
  }
  if (sceneMismatch) return '';
  const fields = { scene };
  for (const key of ['ambience', 'wind', 'music', 'ducking', 'lamp', 'tea']) {
    if (map[key]) fields[key] = map[key];
  }
  let objects = map.objects ? map.objects.split(',') : [];
  let result = assembleEnvironment(fields, objects);
  // Drop complete optional items only; never cut a field/value in half.
  const dropOrder = ['tea', 'lamp', 'ducking', 'music', 'wind', 'ambience'];
  while (result.length > MAX_ENV_LEN) {
    if (objects.length) {
      objects = objects.slice(0, -1);
      result = assembleEnvironment(fields, objects);
      continue;
    }
    const key = dropOrder.find((item) => fields[item]);
    if (!key) return '';
    delete fields[key];
    result = assembleEnvironment(fields, objects);
  }
  return result;
}

export function sanitizeContext(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const scene = validScene(raw.scene_id) ? raw.scene_id : undefined;
  const out = {};
  if (!scene) return out;
  out.scene_id = scene;
  const discovered = sanitizeDiscovered(raw.discovered, scene);
  if (discovered.length) out.discovered = discovered;
  const objectId = sanitizeObjectId(raw.object_id, scene);
  if (objectId) out.object_id = objectId;
  const environment = sanitizeEnvironment(raw.environment, scene);
  if (environment) out.environment = environment;
  return out;
}
