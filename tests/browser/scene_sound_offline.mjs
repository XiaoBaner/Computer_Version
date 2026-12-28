// Node + Playwright, isolated Chromium. No network, mic, TTS or speaker capture.
// node tests/browser/scene_sound_offline.mjs --chrome=... [--root=...]
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');
const option = name => process.argv.find(x => x.startsWith('--'+name+'='))?.split('=').slice(1).join('=');
const candidate = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const root = resolve(option('root') || candidate);
const chrome = option('chrome') || process.env.PSYCHE_BROWSER || undefined;
const browser = await chromium.launch({ headless:true, executablePath:chrome, args:['--mute-audio'] });
try {
  const page = await browser.newPage();
  const origin = 'http://127.0.0.1:8420';
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname.slice(1);
    if (path === '') return route.fulfill({ contentType:'text/html', body:'<div id="stage"></div>' });
    if (path.endsWith('music.wav')) return route.fulfill({ status:404, body:'' });
    if (!/^(?:web\/avatar-preview\/(?:v4\/)?[\w-]+\.mjs|web\/avatar-preview\/sound-room\/[\w-]+\.wav|assets\/scene\/listening-room-v1\/ambience\/[\w-]+\.wav)$/.test(path)) {
      return route.abort();
    }
    const source = existsSync(resolve(candidate,path)) ? candidate : root;
    return route.fulfill({ contentType:path.endsWith('.wav')?'audio/wav':'application/javascript',
      body:await readFile(resolve(source,path)) });
  });
  await page.goto(origin);
  const results = await page.evaluate(async () => {
    const { initSceneLife, profileFor, SCENE_PROFILES } = await import('/web/avatar-preview/v4/scene-life.mjs');
    const { createSceneSound } = await import('/web/avatar-preview/v4/scene-sound.mjs');
    const rate = 24000, decode = new OfflineAudioContext(2,1,rate);
    const buffers = {};
    for (const name of ['rain','quiet','default','lake']) {
      const path = name === 'lake' ? '/web/avatar-preview/sound-room/lake.wav'
        : '/assets/scene/listening-room-v1/ambience/'+name+'.wav';
      buffers[name] = await decode.decodeAudioData(await (await fetch(path)).arrayBuffer());
    }
    async function measure(scene, gain=1, rapid=false) {
      const ctx = new OfflineAudioContext(2, rate*4, rate);
      const mix = createSceneSound(ctx,buffers,ctx.destination);
      const select = key => {
        const profile = profileFor(key);
        mix.update({scene:key,ambience:profile.ambience,ambienceGain:.204*gain,
          windGain:profile.wind*.6*gain,ducking:gain===.35},true);
      };
      if (rapid) for (let i=0;i<6;i++) for (const key of Object.keys(SCENE_PROFILES)) select(key);
      select(scene);
      const data = await ctx.startRendering(), l = data.getChannelData(0), r = data.getChannelData(1);
      let a=0,b=0,d=0,peak=0;
      for(let i=rate;i<l.length;i++) {
        a+=l[i]*l[i]; b+=r[i]*r[i]; d+=(l[i]-r[i])**2;
        peak=Math.max(peak,Math.abs(l[i]),Math.abs(r[i]));
      }
      const rms = power => Math.sqrt(power/(l.length-rate));
      return {scene,left:rms(a),right:rms(b),side:rms(d),peak};
    }
    const scenes=[];
    for(const key of Object.keys(SCENE_PROFILES)) scenes.push(await measure(key));
    const speech=await measure('hills',.35), muted=await measure('hills',0), rapid=await measure('hills',1,true);
    const gains=[];
    let context;
    window.AudioContext=class extends AudioContext {
      constructor(){super();context=this;}
      createGain(){const gain=super.createGain();gains.push(gain);return gain;}
    };
    const life=initSceneLife();
    life.unlock();
    const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
    for (let i=0;i<100 && life.state().engineState!=='ready';i++) await delay(20);
    const ready=life.state().engineState;
    const count=gains.length;
    for(const key of Object.keys(SCENE_PROFILES)) life.setScene(key);
    const stable = count===gains.length;
    life.finish();
    await delay(410);
    const off = gains.slice(1,4).map(g => g.gain.value);
    life.beginSession();
    await delay(390);
    const on = gains.slice(1,4).map(g => g.gain.value);
    await context.close();
    return {scenes,speech,muted,rapid,ready,stable,off,on};
  });
  console.log(JSON.stringify(results));
  assert.equal(results.scenes.length,14);
  for (const row of results.scenes) {
    assert.ok(row.left>.0005 && row.right>.0005 && row.side>.00005 && row.peak<.5,row.scene);
  }
  assert.equal(new Set(results.scenes.map(row=>row.left.toFixed(6))).size,14);
  const ref=results.scenes.find(row=>row.scene==='hills');
  assert.ok(Math.abs(results.speech.left/ref.left-.35)<.001);
  assert.equal(results.muted.peak,0);
  assert.ok(Math.abs(results.rapid.left/ref.left-1)<.001);
  assert.equal(results.ready,'ready');
  assert.equal(results.stable,true);
  assert.ok(results.off.every(v=>v<.01) && results.on.every(v=>v>.95));
} finally {
  await browser.close();
}
