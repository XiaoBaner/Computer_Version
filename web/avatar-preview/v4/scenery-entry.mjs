// v4 entry background choice: "用摄像头为你搭配背景吗？" inside the new Liquid Glass UI.
// Mirrors the legacy landscape.mjs flow with the same 14 scene keys and PR65-era logic:
//   capture -> sample one local frame -> Places365 (places365.mjs) -> choosePhoto
//   local   -> cityScene(Kunming, current hour) + clear weather -> choosePhoto
//   manual  -> pick one of the 14 real photo backgrounds
//   original-> the original room
// Camera frames never enter the document, are never stored or uploaded, and tracks stop
// immediately after the single sample. If the scene model is unavailable or camera is
// denied, it falls back to the local time-based scene and clearly tells the user.
import { cityScene, names, choosePhoto } from '../scenery.mjs';
import { inferScene, sampleFrame, placesModelFailureMessage, placesModelStatus } from '../places365.mjs';

const CITY = '昆明';
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' });

export function initSceneryEntry() {
  const stage = document.getElementById('stage');
  if (!stage) return null;
  const bgUrl = (key) => (window.__psycheAssetUrl && window.__psycheAssetUrl('bg', key))
    || new URL('../photos/' + key + '.jpg', import.meta.url).href;
  const thumbUrl = (key) => (window.__psycheAssetUrl && window.__psycheAssetUrl('thumbs', key))
    || new URL('../photos/' + key + '.jpg', import.meta.url).href;

  const panel = document.createElement('dialog');
  panel.id = 'scenery-choice';
  panel.className = 'scenery-choice';
  panel.setAttribute('aria-labelledby', 'scenery-title');
  panel.innerHTML = `
    <div class="view-strip"><img alt=""></div>
    <div class="choice-body">
      <h2 id="scenery-title">选择场景或获取环境建议</h2>
      <p class="choice-desc" data-scenery-model-note>自动识别场景需要本地场景识别模型；不可用时不会假装识别成功。也可以直接手选实拍背景，或按当地时间配景。</p>
      <button type="button" class="scenery-primary capture-view" hidden disabled>允许短暂取景（本机自动识别）</button>
      <p class="scenery-unavailable" role="status" hidden>自动识别暂不可用</p>
      <button type="button" class="scenery-ghost local-view"></button>
      <details class="pick-photo"><summary>手选实拍背景 · 14 张</summary><div class="pick-grid"></div></details>
      <button type="button" class="scenery-ghost keep-room">使用原来的房间</button>
      <small class="scenery-credit">滇池摄影 © <a href="https://commons.wikimedia.org/wiki/File:20260222_Kunming_Dianchi_Lake,_looking_at_the_West_Mountain_from_the_East_Bank.jpg" target="_blank" rel="noopener noreferrer">Ngguls · CC BY-SA 4.0</a> · 其余来自 Unsplash</small>
    </div>`;
  document.body.append(panel);

  const cover = document.createElement('div');
  cover.className = 'scenery-loading glass';
  cover.hidden = true;
  cover.innerHTML = '<i aria-hidden="true"></i><span role="status"></span><button type="button">跳过取景</button>';
  stage.append(cover);
  const skipButton = cover.querySelector('button');
  const loadingText = cover.querySelector('span');

  const strip = panel.querySelector('.view-strip img');
  const captureButton = panel.querySelector('.capture-view');
  const unavailableNote = panel.querySelector('.scenery-unavailable');
  const modelNote = panel.querySelector('[data-scenery-model-note]');
  const localButton = panel.querySelector('.local-view');
  const details = panel.querySelector('.pick-photo');
  const grid = panel.querySelector('.pick-grid');

  let manual = null;
  let active = null;
  let cancelCapture = null;
  let generation = 0;
  let sceneModel = { ready: false, missing: ['未检查'] };

  const hour = () => Number(clock.format(new Date()));
  const currentStyle = () => cityScene(CITY, hour());
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const setScene = (key) => { if (window.__psyche && window.__psyche.setScene) window.__psyche.setScene(key); };
  const toast = (title, body) => { if (window.__psycheToast) window.__psycheToast({ title, body }); };

  for (const key of Object.keys(names)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.scenery = key;
    button.setAttribute('aria-label', '使用背景：' + names[key]);
    const thumb = new Image();
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.src = thumbUrl(key);
    const label = document.createElement('b');
    label.textContent = names[key];
    button.append(thumb, label);
    button.addEventListener('click', () => { manual = key; choose('manual'); });
    grid.append(button);
  }

  function renderSceneModel(status) {
    sceneModel = status;
    const ready = status?.ready === true;
    captureButton.hidden = !ready;
    captureButton.disabled = !ready;
    captureButton.textContent = ready ? '允许短暂取景（本机自动识别）' : '允许短暂取景（本机自动识别）';
    if (unavailableNote) {
      unavailableNote.hidden = ready;
      unavailableNote.textContent = '自动识别暂不可用';
    }
    modelNote.textContent = ready
      ? '允许后，摄像头会短暂开启，在本机取一帧用本地场景识别模型判断室内或室外。页面不展示、不保存或上传取景画面。对话摄像头单独控制。'
      : placesModelFailureMessage(status)
        + ' 可改用手选实拍背景或按当地时间配景。';
    modelNote.dataset.error = ready ? 'false' : 'true';
    const chip = document.getElementById('scene-recognition');
    if (chip) {
      chip.textContent = ready ? '自动识别可用' : '自动识别暂不可用';
      chip.dataset.ready = ready ? 'true' : 'false';
    }
    window.__psycheSceneModelStatus = {
      ready, reason: status?.reason || null,
    };
  }

  function openChoice() {
    if (!panel) return;
    localButton.textContent = '不用摄像头，按' + CITY + '当地时间与天气配景（手动建议）';
    strip.src = bgUrl(choosePhoto(currentStyle(), CITY, 'clear'));
    details.open = false;
    captureButton.hidden = true;
    captureButton.disabled = true;
    if (unavailableNote) unavailableNote.hidden = true;
    modelNote.textContent = '正在检查自动识别状态…';
    placesModelStatus().then(renderSceneModel).catch(() => renderSceneModel({
      ready: false, reason: 'readiness_unavailable', missing: [], mismatched: [],
    }));
    if (!panel.open) panel.showModal();
  }

  function showLoading(text, canSkip) {
    loadingText.textContent = text;
    skipButton.hidden = !canSkip;
    cover.hidden = false;
    stage.setAttribute('aria-busy', 'true');
  }
  function hideLoading() {
    cover.hidden = true;
    stage.removeAttribute('aria-busy');
  }

  function release() {
    cancelCapture?.();
    cancelCapture = null;
    active?.getTracks().forEach((track) => track.stop());
    active = null;
  }

  async function capture(id) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    let timeout;
    let expired = false;
    const cancelled = new Promise((resolve) => { cancelCapture = () => resolve(null); });
    async function read() {
      const live = document.querySelector('#observation-video')?.srcObject?.getVideoTracks().find((track) => track.readyState === 'live');
      if (!live && !navigator.mediaDevices?.getUserMedia) throw new DOMException('Camera unavailable', 'NotSupportedError');
      const stream = live ? new MediaStream([live.clone()]) :
        await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      if (id !== generation || expired) { stream.getTracks().forEach((track) => track.stop()); return null; }
      active = stream;
      stream.getVideoTracks()[0].onended = () => { if (id === generation) cancelCapture?.(); };
      loadingText.textContent = '正在本机匹配环境…';
      video.srcObject = stream;
      await video.play();
      if (expired || id !== generation || !video.videoWidth || !video.videoHeight) return null;
      // Let exposure settle before sampling. A cancelled request cannot read a late frame.
      await wait(400);
      if (expired || id !== generation || stream.getVideoTracks()[0]?.readyState === 'ended') return null;
      return sampleFrame(video);
    }
    try {
      return await Promise.race([
        cancelled,
        new Promise((resolve) => { timeout = setTimeout(() => resolve(null), 30000); }),
        read(),
      ]);
    } finally {
      expired = true;
      clearTimeout(timeout);
      if (id === generation) release();
      video.srcObject = null;
    }
  }

  function cameraReason(error) {
    return ({
      NotAllowedError: '摄像头权限被拒绝，请在地址栏允许后重试',
      NotFoundError: '未找到摄像头',
      NotReadableError: '摄像头被占用或无法读取',
      NotSupportedError: '此浏览器不支持摄像头',
    })[error?.name] || '摄像头不可用';
  }

  async function choose(source) {
    const id = ++generation;
    release();
    if (panel.open) panel.close();
    if (source === 'original') {
      hideLoading();
      setScene('room');
      return;
    }
    showLoading(source === 'capture' ? '正在请求摄像头权限…' : '正在为你搭配背景…', source === 'capture');
    let reason = '';
    let match = null;
    if (source === 'capture') {
      if (!sceneModel || sceneModel.ready !== true) {
        // P0-09: never claim auto recognition succeeded when the local model
        // package is missing; fail visibly instead of falling back silently.
        hideLoading();
        toast('自动识别暂不可用', '可改用手选实景背景或按当地时间配景。');
        return;
      }
      let frame;
      let result;
      try { frame = await capture(id); }
      catch (error) { reason = cameraReason(error); }
      if (id !== generation) { frame?.fill?.(0); return; }
      if (frame) {
        loadingText.textContent = '正在为你搭配背景…';
        let deadline;
        try {
          result = await Promise.race([
            inferScene(frame),
            new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('Scene timeout')), 20000); }),
          ]);
        } catch (error) {
          reason = '场景模型暂不可用';
        } finally {
          clearTimeout(deadline);
        }
      }
      if (id !== generation) return;
      match = result && result.environment !== 'unknown' ? result : null;
      if (!match) {
        source = 'city';
        if (!reason) reason = frame ? '场景不明确' : '未取得清晰画面';
      }
    }
    const style = match ? { ...match, light: currentStyle().light } : currentStyle();
    let key = source === 'manual' && manual ? manual : choosePhoto(style, match ? '' : CITY, 'clear');
    if (!Object.hasOwn(names, key)) key = 'lake';
    loadingText.textContent = '正在载入实拍背景 · ' + names[key] + '…';
    await wait(160);
    if (id !== generation) return;
    setScene(key);
    hideLoading();
    if (source === 'capture' && match) {
      toast('已用摄像头搭配背景', (match.environment === 'inside' ? '室内' : '室外') + ' · ' + match.top + ' → ' + names[key]);
    } else if (reason) {
      toast('未能自动取景', reason + '，已按' + CITY + '的时段配景：' + names[key]);
    } else if (source === 'city') {
      toast('已按' + CITY + '当地时间配景', '当前时段 → ' + names[key]);
    }
  }

  panel.querySelector('.capture-view').addEventListener('click', () => choose('capture'));
  localButton.addEventListener('click', () => choose('city'));
  skipButton.addEventListener('click', () => choose('city'));
  panel.querySelector('.keep-room').addEventListener('click', () => choose('original'));
  panel.addEventListener('cancel', (event) => {
    event.preventDefault();
    choose('city');
  });
  function cancel() {
    generation++;
    release();
    hideLoading();
    if (panel.open) {
      try { panel.close(); } catch (error) {}
    }
  }
  window.addEventListener('pagehide', () => { generation++; release(); hideLoading(); });

  window.__psycheOpenScenery = openChoice;
  // Probe readiness for the visible status chip only; never open the dialog or
  // request camera/location permission without an explicit user action.
  placesModelStatus().then(renderSceneModel).catch(() => renderSceneModel({
    ready: false, reason: 'readiness_unavailable', missing: [], mismatched: [],
  }));
  return { open: openChoice, choose, cancel };
}
