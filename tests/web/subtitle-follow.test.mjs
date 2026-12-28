import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as dialogue from '../../web/avatar-preview/v4/dialogue-motion.mjs';

// Use the same render/follow closures as the page. The deterministic surface
// has 20 glyphs per line, 40px line height and a four-line viewport.
function source(file, start, end) {
  const code = readFileSync(new URL('../../web/avatar-preview/v4/' + file, import.meta.url), 'utf8');
  const lo = code.indexOf(start), hi = code.indexOf(end, lo);
  assert.ok(lo >= 0 && hi > lo, start);
  return code.slice(lo, hi);
}
function panel(voice) {
  let frame, scroll, top = 0;
  const element = () => ({
    textContent: '', style: { setProperty() {} }, classList: { toggle() {} },
    after() {}, addEventListener() {},
  });
  const current = {
    children: [],
    append(...chars) { this.children.push(...chars); },
    replaceChildren(...chars) { this.children = chars; },
    querySelector() {
      const i = this.children.findIndex(c => c.voiced);
      return i < 0 ? null : { getBoundingClientRect: () => ({ top: 10 + 40 * Math.floor(i/20) - top }) };
    },
  };
  const flow = {
    ...element(), clientHeight: 160, offsetHeight: 160, appendChild() {}, querySelector() {},
    get scrollHeight() { return Math.max(160, 40 * Math.ceil(current.children.length/20)); },
    get scrollTop() { return top; },
    set scrollTop(y) { top = Math.min(this.scrollHeight - 160, Math.max(0, y)); },
    getBoundingClientRect: () => ({ top: 0, height: 160 }),
    addEventListener(_, f) { scroll = f; },
  };
  const window = {};
  const env = {
    ...dialogue, window, stage: { dataset: { ui: 'user' } }, uiMode: 'user',
    speechOn: voice, turnRoleSnapshots: new Map(),
    document: { createElement() {
      const e = element();
      e.classList.toggle = (name, value) => { e[name] = value; };
      return e;
    }},
    $: id => id === 'flow' ? flow : id === 'flow-current' ? current : element(),
    requestAnimationFrame(f) { frame = f; return 1; },
    cancelAnimationFrame() { frame = null; },
  };
  runInNewContext([
    'const stateChip = null;',
    source('live.mjs', "const flowPrev = $('flow-prev')", "const form = $('dock')"),
    source('live.mjs', 'function renderFlow(view)', 'function renderState(view)'),
    source('app.js', "const flowEl = $('flow')", 'function wireMenu()'),
  ].join('\n'), env);
  return {
    state: window.__psycheFlowState,
    render(view) { env.renderFlow(view); frame?.(); frame = null; },
    review(y) { flow.scrollTop = y; scroll(); },
    mute() { env.speechOn = false; },
  };
}

const lines = Array.from({ length: 5 }, (_, n) => String(n) + '字'.repeat(49));
const text = lines.join('');
const playing = (turn, i) => ({
  turn, state: 'speaking', streamText: text, playback: 'audio',
  replyProgress: { turn, lines: lines.slice(0, i+1).map((text, j) => ({
    status: j === i ? 'started' : 'ended', text,
  })) },
});

test('text-only streams follow the tail and hold a manual review until the next turn', () => {
  const p = panel(false);
  const stream = { turn:'a', state:'streaming', streamText:text.slice(0,150), streaming:true };
  p.render(stream);
  assert.ok(p.state().atBottom && p.state().overflow);
  p.review(0);
  p.render({ ...stream, streamText:text });
  assert.equal(p.state().scrollTop,0);
  assert.equal(p.state().latestVisible,true);
  p.render({ ...stream, turn:'b', streamText:text });
  assert.ok(p.state().pinned && p.state().atBottom && !p.state().latestVisible);
});

test('muting while writing follows unchanged text without waiting for another delta', () => {
  const p = panel(true);
  const stream = { turn:'a', state:'streaming', streamText:text, streaming:true };
  p.render(stream);
  assert.equal(p.state().scrollTop,0);
  p.mute();
  p.render(stream);
  assert.ok(p.state().atBottom);
});

test('interrupting the first sentence does not jump to the unspoken tail', () => {
  const p = panel(true);
  p.render(playing('a',0));
  assert.equal(p.state().scrollTop,0);
  p.render({ turn:'a', state:'interrupted', replyProgress:{ turn:'a', interrupted:true } });
  assert.equal(p.state().scrollTop,0);
  p.render({ turn:'a', state:'listening', replyProgress:{ turn:'a', interrupted:true } });
  assert.equal(p.state().scrollTop,0);
});

test('manual review followed by interruption cannot disable following the next speaker', () => {
  const p = panel(true);
  p.render(playing('a',3));
  assert.ok(p.state().scrollTop>0);
  p.review(0);
  p.render({ turn:'a', state:'interrupted' });
  assert.equal(p.state().pinned,false);
  p.render({ turn:'b', state:'preparing' });
  p.render(playing('b',3));
  assert.ok(p.state().pinned && p.state().scrollTop>0 && !p.state().latestVisible);
});
