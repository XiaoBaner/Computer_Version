// Explicit browser smoke test. Only project artwork is used, never a hardware camera.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const port = Number(process.argv[2] || 8424);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const browser = await chromium.launch({channel:'chrome', headless:true,
  args:['--enable-unsafe-swiftshader','--mute-audio']});
try {
  const page = await browser.newPage({viewport:{width:1600,height:900}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{
      value:async () => { throw Error('No hardware permitted in this test'); }
    });
  });
  await page.goto(origin+'/demo', {waitUntil:'domcontentloaded'});
  for (const useWorker of [true, false]) {
    const result = await page.evaluate(async useWorker => {
      const [runtime, assets, clock] = await Promise.all([
        import('/vision/runtime/index.js'), import('/vision/runtime/local-assets.js'),
        import('/web/audio/clock.js')
      ]);
      const image = new Image();
      image.src = '/web/avatar-preview/characters/lin.png';
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(24);
      const video = document.createElement('video');
      video.muted = true;
      video.srcObject = stream;
      let blank = false, animation, stop;
      const start = performance.now();
      function paint() {
        const t = (performance.now() - start) * .001;
        ctx.fillStyle = '#b7b4b4';
        ctx.fillRect(0,0,640,480);
        if (!blank) ctx.drawImage(image,40+14*Math.cos(t*2),-10+9*Math.sin(t*2),560,746);
        animation = requestAnimationFrame(paint);
      }
      paint();
      try {
        await video.play();
        const signals = [], failures = [];
        let observed = 0, leaked = false, workerActive = false;
        const inspect = obs => {
          observed++;
          if (/vectors|liveLK|residual/.test(JSON.stringify(obs))) leaked = true;
        };
        const paths = assets.localAssetPaths();
        stop = await runtime.startVision(video, inspect, {
          ...paths, useWorker, now:clock.nowMs, localOnly:true, umdUrlRemote:null,
          emotion:true, emotionTemporal:true,
          onError:msg => failures.push(String(msg).slice(0,100)),
          onStats:stats => { if (stats.useWorker) workerActive = true; },
          onLiveLK:diag => signals.push(diag)
        });
        const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
        await wait(5200);
        const tracked = signals.filter(d => d?.status === 'tracking');
        const avg = key => tracked.reduce((sum,d) => sum+d[key],0)/tracked.length;
        const before = signals.length;
        blank = true;
        await wait(1300);
        const cleared = signals.length > before && signals.at(-1) == null;
        return {useWorker, workerActive, observed, leaked, cleared, failures, frames:tracked.length,
          points:avg('tracked'), raw:avg('raw'), residual:avg('residual'), cost_ms:avg('cost_ms')};
      } finally {
        stop?.();
        cancelAnimationFrame(animation);
        stream.getTracks().forEach(track => track.stop());
      }
    }, useWorker);
    console.log(JSON.stringify(result));
    assert.deepEqual(result.failures, []);
    assert.ok(result.observed > 0 && result.frames >= 5);
    assert.equal(result.leaked, false);
    assert.equal(result.cleared, true);
    assert.equal(result.workerActive, useWorker);
    assert.ok(result.raw > 0 && result.residual < result.raw);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
