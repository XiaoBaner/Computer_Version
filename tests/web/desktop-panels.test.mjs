import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the app's actual closure functions with deterministic DOM and image doubles.
const read = name => readFileSync(new URL('../../web/avatar-preview/v4/' + name, import.meta.url), 'utf8');
const app = read('app.js'), entry = read('scenery-entry.mjs');
function section(code, start, end) {
  const from = code.indexOf(start), to = code.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return code.slice(from, to);
}

test('background completion follows decode, ignores outdated loads and preserves selection on failure', async () => {
  const requests = {}, errors = [];
  const env = {
    sceneRequestSeq: 0, sceneKey: 'lake', sceneLoadingKey: '', sceneLastError: '',
    SCENES: {lake: {}, rain: {}, room: {}}, SCENE_NAMES: {}, stage: {dataset: {}},
    performance, assetUrl: (_, key) => key, showToast: value => errors.push(value),
    loadImage: key => new Promise((resolve, reject) => { requests[key] = {resolve, reject}; }),
    commitScene: key => { env.sceneKey = key; }
  };
  runInNewContext(section(app, 'function setScene(key,', 'window.__psycheBgState ='), env);
  const old = env.setScene('rain'), current = env.setScene('room');
  assert.equal(env.sceneKey, 'lake');
  requests.room.resolve({});
  assert.equal(await current, true);
  requests.rain.resolve({});
  assert.equal(await old, false);
  assert.equal(env.sceneKey, 'room');
  const failed = env.setScene('rain');
  requests.rain.reject(new Error('decode'));
  assert.equal(await failed, false);
  assert.equal(env.sceneKey, 'room');
  assert.equal(errors.length, 1);
});

test('scenery choice waits for commit, Esc and skip cancel without selecting a scene', async () => {
  let done, cancelled = 0;
  const events = {}, calls = [];
  const button = {addEventListener() {}};
  const env = {
    panel: {open: false, querySelector: () => button, addEventListener: (event, cb) => { events[event] = cb; }},
    localButton: button, skipButton: {addEventListener: (_, cb) => { events.skip = cb; }},
    generation: 0, release() {}, showLoading() {}, hideLoading: () => calls.push('hidden'),
    cancel: () => cancelled++, currentStyle: () => ({}), CITY: '昆明', names: {lake: '湖'},
    choosePhoto: () => 'lake', toast: () => calls.push('success'),
    setScene: () => new Promise(resolve => { done = resolve; })
  };
  runInNewContext(section(entry, 'async function choose(source)', 'function cancel()'), env);
  events.cancel({preventDefault() {}});
  events.skip();
  assert.equal(cancelled, 2);
  const loading = env.choose('city');
  assert.deepEqual(calls, []);
  done(true);
  await loading;
  assert.deepEqual(calls, ['hidden', 'success']);
  const failed = env.choose('city');
  done(false);
  await failed;
  assert.deepEqual(calls, ['hidden', 'success', 'hidden']);
});

test('saved desktop position and scroll body stay bounded after mobile resize', () => {
  const env = { W: 1600, H: 900 };
  runInNewContext(section(app, 'function stageFit(', 'let layout;') +
    section(app, 'function clampWindow(', 'function placeWindow('), env);
  const body = { style: {} };
  const win = {style: {}, offsetWidth: 336, offsetHeight: 762,
    querySelector: sel => sel === '.win-body' ? body : {offsetHeight: 50}};
  for (const [w,h] of [[1920,945], [1366,768], [612,890], [820,490]]) {
    env.layout = env.stageFit(w, h);
    assert.equal(env.layout.mobile, w === 612);
    env.clampWindow(win, 1900, 810);
    assert.equal(body.style.overflowY, 'auto');
    assert.ok(parseFloat(win.style.left) + win.offsetWidth <= env.layout.w - 8);
    assert.ok(parseFloat(win.style.top) + win.offsetHeight <= env.layout.h - 8);
  }
});

test('mode menu resets expansion on Esc and on opening another layer', () => {
  let expanded;
  const button = {setAttribute: (_, value) => { expanded = value; }};
  const bar = {id: 'mode-bar', hidden: false, style: {}, isConnected: true};
  const env = {window: {}, bgPop: null, voicePop: null, endPop: null, historyPop: null,
    document: {getElementById: () => null}, $: id => ({'menu-mode': button, 'mode-bar': bar})[id]};
  runInNewContext(section(app, 'const popovers =', 'function togglePopover('), env);
  env.pushLayer(bar);
  assert.equal(expanded, 'true');
  env.closeLayer(env.topLayer());
  assert.equal(bar.hidden, true);
  assert.equal(expanded, 'false');
  bar.hidden = false;
  env.pushLayer(bar);
  env.pushLayer({id: 'role-popover', style: {}});
  assert.equal(bar.hidden, true);
  assert.equal(expanded, 'false');
});
