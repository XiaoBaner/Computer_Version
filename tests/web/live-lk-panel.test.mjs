import test from 'node:test';
import assert from 'node:assert/strict';
import { bindLKPanel, projectVectors } from '../../web/avatar-preview/v4/live-lk-panel.mjs';

const vectors = [
  {x:.41,y:.48,dx:.012,dy:-.01,rx:.003,ry:.002},
  {x:.59,y:.52,dx:.01,dy:-.01,rx:-.002,ry:.004},
];
const sample = {status:'tracking', vectors, raw:.0265, residual:.0041, tracked:27, total:32, cost_ms:2.84};

function fixture(ui = 'defense', setup) {
  const events = {}, nodes = {}, calls = [];
  const ctx = new Proxy({}, {get:(_,k)=>(...args)=>calls.push([k,...args])});
  const doc = {
    addEventListener:(key,cb)=>{ events[key]=cb; },
    getElementById:id=>nodes[id] ??= {dataset:{ui},getContext:()=>ctx},
  };
  let expiry;
  const timers = {
    setTimeout(cb,ms) { expiry = {cb,ms}; return 1; },
    clearTimeout() { expiry = undefined; },
  };
  setup?.(doc.getElementById);
  const panel = bindLKPanel(doc,timers);
  return {doc,events,nodes,calls,panel,expiry:()=>expiry};
}

test('LK is not rendered on the user page', () => {
  const f=fixture('user');
  assert.equal(f.panel,null);
  assert.equal(f.nodes['lk-plot'],undefined);
  assert.deepEqual(f.events,{});
});

test('defense reuses the capture video and plots only the current, unscaled LK endpoints', () => {
  const videoEvents = {};
  const {panel,nodes,calls,expiry} = fixture('defense', get => {
    get('camera-viewport').prepend = node => assert.equal(node,get('observation-video'));
    get('camera-viewport').setAttribute = () => {};
    get('defense-camera').classList = {contains:()=>false, toggle() {}};
    get('camera-preview-toggle').setAttribute = () => {};
    for (const id of ['camera-points-toggle','camera-preview-toggle']) get(id).addEventListener = () => {};
    Object.assign(get('observation-video'), {
      setAttribute() {}, addEventListener:(type,fn)=>{ videoEvents[type]=fn; },
      videoWidth:640, videoHeight:480, readyState:2, paused:false, srcObject:{},
    });
  });
  const visible = () => !nodes['defense-camera'].hidden;
  const state = state => videoEvents['camera-state']({detail:{state}});
  const cleared = () => calls.some(c => c[0]==='clearRect' && c[3]===800 && c[4]===600);
  state('on');
  assert.ok(visible());
  panel.update(sample,4/3);
  const p = vectors[0];
  assert.ok(calls.some(c => c[0]==='arc' && c[1]===(p.x+p.dx)*800 && c[2]===(p.y+p.dy)*600));
  calls.length = 0;
  expiry().cb();
  assert.ok(cleared() && visible());
  for (const reason of ['no_face','speaking','quality']) {
    calls.length = 0;
    panel.update({...sample,status:reason});
    assert.ok(cleared() && visible());
  }
  for (const reason of ['off','denied','stopping','error','disconnected']) {
    state('on');
    state(reason);
    videoEvents.playing();
    assert.equal(visible(),false);
  }
});

test('raw and stabilized vectors use the same viewport and account for video aspect', () => {
  const result=projectVectors(vectors,16/9);
  const a=result[0];
  assert.ok(Math.abs(a.dx/a.rx-4)<1e-6);
  assert.ok(Math.abs(a.dx/a.dy-(-1.2*16/9))<1e-6);
  assert.ok(a.dy<0 && a.ry>0);
  for(const p of result) {
    for(const x of [p.x+p.dx,p.x+p.rx]) assert.ok(x>0&&x<300);
    for(const y of [p.y+p.dy,p.y+p.ry]) assert.ok(y>0&&y<92);
  }
});

test('a camera starting without a face exits requesting even before its first LK callback', () => {
  const {panel,nodes} = fixture();
  const status = () => nodes['lk-panel'].dataset.status;
  panel.reset('requesting');
  panel.onVisionFrame({face:false});
  assert.equal(status(),'no_face');
  panel.onVisionFrame({face:true});
  assert.equal(status(),'warmup');
  assert.equal(nodes['lk-count'].textContent,'—');
  panel.update(sample);
  panel.onVisionFrame({face:true});
  assert.equal(status(),'tracking');
  panel.onVisionFrame({face:false});
  assert.equal(nodes['lk-count'].textContent,'—');
  panel.reset();
  panel.onVisionFrame({face:false});
  assert.equal(status(),'off');
});

test('LK displays measured values, clears missing data, stale frames, hidden pages and camera stop', () => {
  const {doc,events,nodes,calls,panel,expiry}=fixture();
  const status=()=>nodes['lk-panel'].dataset.status;
  assert.equal(status(),'off');
  panel.update(sample,16/9);
  assert.equal(status(),'tracking');
  assert.equal(nodes['lk-raw'].textContent,'2.65%');
  assert.equal(nodes['lk-residual'].textContent,'0.41%');
  assert.equal(nodes['lk-count'].textContent,'27 / 32');
  assert.equal(nodes['lk-cost'].textContent,'2.8 ms');
  assert.ok(calls.some(c=>c[0]==='lineTo'));
  assert.equal(expiry().ms,1000);
  expiry().cb();
  assert.equal(status(),'stale');
  for(const key of ['raw','residual','cost','count']) assert.equal(nodes['lk-'+key].textContent,'—');
  assert.equal(calls.at(-1)[0],'clearRect');
  for (const reason of ['speaking','anchors','coverage','no_face','quality','texture']) {
    panel.update(sample);
    panel.update({...sample,status:reason});
    assert.equal(status(),reason);
    assert.equal(nodes['lk-raw'].textContent,'—');
    assert.equal(calls.at(-1)[0],'clearRect');
  }
  panel.update(null);
  assert.equal(status(),'unavailable');
  panel.update(sample);
  doc.hidden=true;
  events.visibilitychange();
  assert.equal(status(),'paused');
  panel.update(sample);
  assert.equal(status(),'paused');
  panel.reset();
  assert.equal(status(),'off');
  assert.equal(expiry(),undefined);
});
