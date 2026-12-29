// Run against a local fixture or local-ui --no-creds server. No speech, chat or hardware.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const port = Number(process.argv[2] || 8424);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = 'http://127.0.0.1:' + port;
const browser = await chromium.launch({channel:'chrome', headless:true,
  args:['--enable-unsafe-swiftshader','--mute-audio','--use-fake-device-for-media-stream']});
try {
  const page = await browser.newPage({viewport:{width:1600,height:900}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:\/\//, route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.addInitScript(() => {
    window.cameraCalls = 0;
    window.emptyFrame = true;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: async opts => {
      if (!opts.video || opts.audio) throw Error('Only synthetic video is permitted');
      window.cameraCalls++;
      const image = new Image();
      image.src = '/web/avatar-preview/characters/lin.png';
      await image.decode();
      const canvas = Object.assign(document.createElement('canvas'), {width:640,height:480});
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(24);
      const [track] = stream.getVideoTracks();
      window.cameraTrack = track;
      function paint(ms) {
        if (track.readyState !== 'live') return;
        ctx.fillStyle = '#b7b4b4';
        ctx.fillRect(0,0,640,480);
        if (!window.emptyFrame) ctx.drawImage(image,40+14*Math.cos(ms*.002),-10+9*Math.sin(ms*.002),560,746);
        requestAnimationFrame(paint);
      }
      paint(0);
      return stream;
    }});
  });

  async function open(path) {
    await page.goto(origin+path, {waitUntil:'domcontentloaded'});
    await page.locator('#brand-status').filter({hasText:'会话已连接'}).waitFor({state:'attached'});
    const keep = page.locator('#scenery-choice .keep-room');
    if (await keep.isVisible()) await keep.click();
    assert.equal(await page.evaluate(() => window.cameraCalls), 0);
    await page.locator('#v4-cam').click();
    await page.waitForFunction(() => {
      const v = document.querySelector('#observation-video');
      return v.videoWidth && !v.paused && v.srcObject?.getVideoTracks()[0] === window.cameraTrack;
    });
  }
  async function closeCamera() {
    await page.locator('#v4-cam').click();
    await page.waitForFunction(() => window.cameraTrack.readyState === 'ended'
      && !document.querySelector('#observation-video').srcObject);
    assert.equal(await page.evaluate(() => window.cameraCalls), 1);
  }

  await open('/demo');
  const preview = page.locator('#defense-camera');
  const video = preview.locator('#observation-video');
  const points = page.locator('#camera-points-toggle');
  const fold = page.locator('#camera-preview-toggle');
  await preview.waitFor();
  await video.waitFor();
  await page.locator('#lk-panel[data-status="no_face"]').waitFor();
  assert.equal(await page.locator('#lk-count').textContent(), '—');
  await page.evaluate(() => { window.emptyFrame = false; });
  await page.locator('#lk-panel[data-status="tracking"]').waitFor();
  async function checkPoints() {
    assert.equal(await points.getAttribute('aria-pressed'), 'true');
    await page.locator('#camera-points').waitFor();
    await page.waitForFunction(() => {
      const c = document.querySelector('#camera-points');
      return c.width && c.height && c.getContext('2d').getImageData(0,0,c.width,c.height)
        .data.some((v,i) => i % 4 === 3 && v > 0);
    }, null, {polling:200});
  }
  await checkPoints();
  const input = page.locator('#v4-input');
  await input.fill('现场演示时输入多行草稿。'.repeat(30));
  await page.waitForFunction(() => parseFloat(getComputedStyle(document.querySelector('#stage'))
    .getPropertyValue('--draft-growth')) > 0);
  for (const [width,height] of [[1366,768], [854,480], [641,500], [390,844], [1600,900]]) {
    await page.setViewportSize({width,height});
    await page.waitForFunction(() => {
      const box = id => document.getElementById(id).getBoundingClientRect();
      const p = box('defense-camera');
      return box('defense-panel').bottom <= box('dock').top && p.width > 0 && p.right <= innerWidth && box('camera-preview-toggle').right <= p.right
        && ['flow','dock'].every(id => p.bottom <= box(id).top || p.left >= box(id).right);
    }, null, {timeout:3000});
  }
  await input.fill('');
  await points.click();
  assert.equal(await points.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#camera-points').isVisible(), false);
  await points.click();
  await checkPoints();
  await fold.click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  await video.waitFor({state:'hidden'});
  const raw = await page.locator('#lk-raw').textContent();
  await page.waitForFunction(previous => document.querySelector('#lk-panel').dataset.status === 'tracking'
    && document.querySelector('#lk-raw').textContent !== previous, raw);
  await fold.click();
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
  await video.waitFor();
  await checkPoints();
  await closeCamera();
  await video.waitFor({state:'hidden'});
  assert.equal(await preview.isVisible(), false);

  await open('/user');
  assert.equal(await preview.isVisible(), false);
  assert.equal(await page.locator('#live-hidden #observation-video').count(), 1);
  await closeCamera();
  assert.deepEqual(errors, []);
  console.log('PASS /demo synthetic camera, LK points, collapse, cleanup and /user isolation');
} finally {
  await browser.close();
}
