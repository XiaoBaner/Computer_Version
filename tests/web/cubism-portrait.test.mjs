import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCubismPortrait, hasCubismAssets } from '../../web/avatar-preview/v4/cubism-portrait.mjs';

// Exercise the adapter against the Pixi 6 + pixi-live2d-display 0.4 event
// contract. Running real model files in WebGL remains a separate smoke test.
const origin = 'http://127.0.0.1:8422';
function fixture(t, patch = {}, {mouthForm=true} = {}) {
  const scene = { calls: [], params: {}, rendererDestroyed: 0, modelDestroyed: 0 };
  const manifest = {
    FileReferences: {
      Moc: 'test.moc3', Textures: ['textures/main.png'],
      Motions: { Idle: [{ File: 'unused.motion3.json', Sound: 'unused.wav' }] },
      ...patch,
    },
    Groups: [
      { Name: 'LipSync', Target: 'Parameter', Ids: ['ParamA'] },
      { Name: 'EyeBlink', Target: 'Parameter', Ids: ['Left', 'Right'] },
    ],
    url: 'https://example.org/ignored.model3.json',
  };
  const globals = {
    location: { origin },
    Live2DCubismCore: {},
    fetch: async (url, options) => {
      scene.calls.push({ url, options });
      return { ok: !scene.unavailable, headers: new Headers(), json: async () => manifest };
    },
    PIXI: {
      VERSION: '6.5.10',
      Renderer: class {
        view = new EventTarget();
        constructor(options) { scene.options = options; scene.view = this.view; }
        render(model) {
          scene.params.ParamA = .99; // default animation must not override silence
          model.internalModel.emit('beforeModelUpdate');
        }
        destroy() { scene.rendererDestroyed++; }
      },
      live2d: { Live2DModel: { from: async (settings, opts) => {
        scene.settings = settings;
        scene.opts = opts;
        return {
          internalModel: Object.assign(new EventEmitter(), {
            width: 500, height: 1000,
            coreModel: {
              getModel: () => ({ parameters: { ids: ['ParamA', 'Left', 'Right',
                ...(mouthForm ? ['ParamMouthForm'] : []),
                'ParamAngleX', 'ParamAngleY', 'ParamAngleZ', 'ParamEyeBallX', 'ParamEyeBallY',
                'ParamBodyAngleX', 'ParamBreath', 'ParamJawOpen'] } }),
              setParameterValueById(id, n) { scene.params[id] = n; },
            },
            focusController: { focus(x, y) { scene.focus = [x, y]; } },
          }),
          scale: { set(s) { scene.scale = s; } },
          position: { set(x, y) { scene.pos = [x, y]; } },
          update(dt) { scene.dt = dt; },
          destroy() { scene.modelDestroyed++; },
        };
      } } },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
  }
  scene.ctx = { canvas: { width: 270, height: 360 }, clearRect() {}, drawImage() {} };
  return scene;
}

test('local model probes never trigger playback and fail closed on missing files', async t => {
  const scene = fixture(t);
  assert.equal(await hasCubismAssets(), true);
  assert.equal(scene.calls.length, 4);
  assert.ok(scene.calls.every(({ url, options }) =>
    url.startsWith(origin + '/web/avatar-preview/v4/cubism-local/') &&
    options.method === 'HEAD' && options.redirect === 'error' && options.mode === 'same-origin'));
  scene.unavailable = true;
  assert.equal(await hasCubismAssets(), false);
  assert.equal(scene.view, undefined);
});

test('rejects off-directory model assets before initializing the renderer', async t => {
  for (const path of ['https://example.org/a.png', '//example.org/a.png', '../a.png', '%2E%2E/a.png']) {
    await t.test(path, async sub => {
      const scene = fixture(sub, { Textures: [path] });
      await assert.rejects(createCubismPortrait(), /本机目录/);
      assert.equal(scene.view, undefined);
    });
  }
});

test('Cubism consumes the shared pose in model units and keeps breath, jaw and eyes independent', async t => {
  const scene = fixture(t);
  // The adapter caches its runtime. This fixture owns an independent Pixi instance.
  const adapter = await import('../../web/avatar-preview/v4/cubism-portrait.mjs?posture');
  const rig = await adapter.createCubismPortrait();
  const posture = { yaw:.05, pitch:.055, roll:.012, breath:.73 };
  const pose = {now:32,state:'speaking',eyeOpen:0,mouth:'wide',jawLevel:.6,gazeX:.24,gazeY:.15,posture};
  rig.draw(scene.ctx, pose, .8);
  const p=scene.params;
  assert.equal(p.Left,0);
  assert.equal(p.ParamA,.8);
  assert.equal(p.ParamJawOpen,.6);
  assert.equal(p.ParamBreath,.73);
  assert.equal(p.ParamEyeBallX,.24);
  assert.equal(p.ParamEyeBallY,-.15);
  assert.ok(p.ParamAngleX>2 && p.ParamAngleX<3);
  assert.ok(p.ParamAngleY < -3 && p.ParamAngleY > -4);
  assert.ok(p.ParamAngleZ>0 && p.ParamAngleZ<1);
  assert.ok(p.ParamBodyAngleX>0 && p.ParamBodyAngleX<p.ParamAngleX);
  rig.draw(scene.ctx,{...pose, now:48, motionLevel:'reduce'},.4);
  assert.equal(p.ParamAngleY,0);
  assert.equal(p.ParamA,.4);
  rig.draw(scene.ctx,{...pose, now:64, state:'cancelling'},.9);
  assert.equal(p.ParamA,0);
  assert.equal(p.ParamJawOpen,0);
  assert.equal(p.ParamBreath,0);
  rig.dispose();
});

test('single-axis models separate vowels at equal volume and honour explicit jaw and contact', async t => {
  const scene = fixture(t, {}, {mouthForm:false});
  const adapter = await import('../../web/avatar-preview/v4/cubism-portrait.mjs?single-axis');
  const rig = await adapter.createCubismPortrait();
  t.after(() => rig.dispose());
  const sample = (now,mouth,extra={}) => {
    rig.draw(scene.ctx, {now,state:'speaking',mouth,...extra}, .72);
    return scene.params.ParamA;
  };
  const wide = sample(0,'wide');
  const soft = sample(240,'slightly_open');
  const round = sample(480,'round',{jawLevel:.39});
  assert.equal(wide,.72);
  assert.ok(wide>soft && soft>round && round>0);
  assert.equal(scene.params.ParamJawOpen,.39);
  assert.equal(sample(496,'pressed'),0);
  assert.equal(scene.params.ParamJawOpen,0);
  assert.equal(sample(512,'round',{state:'cancelling'}),0);
  assert.equal(sample(528,'wide'),wide);
});

test('standalone blink uses the same lid curve and explicit stage eyeOpen takes precedence', async t => {
  const scene = fixture(t);
  const adapter = await import('../../web/avatar-preview/v4/cubism-portrait.mjs?lid-curve');
  const rig = await adapter.createCubismPortrait();
  t.after(() => rig.dispose());
  const sample = (age,extra={}) => {
    rig.draw(scene.ctx, {now:age,state:'ready',blinkAge:age,...extra}, 0);
    assert.equal(scene.params.Left,scene.params.Right);
    return scene.params.Left;
  };
  assert.equal(sample(0),1);
  const half = sample(44);
  assert.ok(half>.45 && half<.55);
  assert.equal(sample(99),0);
  assert.equal(sample(105,{eyeOpen:.36,posture:{}}),.36);
  assert.equal(sample(315),1);
});

test('model groups override idle mouth and eyes, zoom stays chest-up, interrupt closes immediately', async t => {
  const scene = fixture(t);
  const rig = await createCubismPortrait();
  assert.equal(scene.options.backgroundAlpha, 0);
  assert.equal(scene.opts.autoUpdate, false);
  assert.equal(scene.opts.autoInteract, false);
  assert.ok(scene.settings.url.startsWith(origin + '/'));
  assert.equal(scene.settings.FileReferences.Motions, undefined);
  rig.thumbnail(scene.ctx);
  assert.equal(scene.params.ParamA, 0);
  assert.ok(Math.abs(1448 / scene.scale - 540) < .01);
  const init = scene.scale;
  rig.zoom(99);
  rig.draw(scene.ctx, { state: 'speaking', gazeX: .3, gazeY: -.4, mouth: 'wide',
    expression: 'relief', eyelid: 'closed' }, .78);
  assert.ok(scene.scale > init);
  assert.equal(scene.params.ParamA, .78);
  assert.equal(scene.params.Left, 0);
  assert.equal(scene.params.Right, 0);
  assert.ok(scene.params.ParamMouthForm > 0);
  assert.deepEqual(scene.focus, [.3, .4]);
  const affect = { smile: 0, brow: 0, accent: 0, knit: 0, asym: 0 };
  rig.draw(scene.ctx, { state: 'speaking', mouth: 'pressed', affect }, 0);
  assert.equal(scene.params.ParamA, 0);
  assert.ok(scene.params.ParamMouthForm < 0);
  rig.draw(scene.ctx, { state: 'interrupted', mouth: 'pressed', affect }, .5);
  assert.equal(scene.params.ParamA, 0);
  assert.equal(scene.params.ParamMouthForm, 0);
  for (const state of ['interrupted', 'closing']) {
    rig.draw(scene.ctx, { state, mouth: 'wide' }, .8);
    assert.equal(scene.params.ParamA, 0);
  }
  let lost;
  rig.setErrorHandler(error => { lost = error; });
  scene.view.dispatchEvent(new Event('webglcontextlost'));
  assert.ok(lost instanceof Error);
  rig.dispose();
  rig.dispose();
  assert.equal(scene.rendererDestroyed, 1);
  assert.equal(scene.modelDestroyed, 1);
});
