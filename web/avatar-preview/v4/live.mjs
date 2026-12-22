// v4 — real business bridge for the single Liquid Glass UI.
// When served by the Flask app, connects the v4 shell to the real WebSocket session
// (connection.mjs + live-session.mjs + player.mjs + devices.mjs), real memories API and
// real end-session API. When /contracts is unavailable (plain static hosting), stays in
// the clearly-labelled local prototype mode.
import { createConnection } from "../connection.mjs";
import { mount as mountSession } from "../live-session.mjs";
import { bindDevices, resolveCameraAction } from "../devices.mjs";
import { closeRemoteSession } from "../user-ui.mjs";
import { deriveUnifiedState, stateLabel, STATE_TONE } from "./session-state.mjs";
import { initAvatar } from "./avatar.mjs";
import { initSceneryEntry } from "./scenery-entry.mjs";
import { initSceneLife } from "./scene-life.mjs";
import { initClockWeather } from "./clock-weather.mjs";
import { decideHalfDuplex, shouldReleaseInterrupt } from "./half-duplex.mjs";
import { createTelemetry, summarizeLatency } from "./telemetry.mjs";
import { validateContractCatalog } from "./contract-check.mjs";

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const params = new URLSearchParams(location.search);
const telemetry = createTelemetry();
window.__psycheTelemetry = telemetry;
// One page clock for input.audio, camera unavailable and vision events (clock.js origin).
let clockNow = () => performance.now();
const clockReady = import('/web/audio/clock.js').then((m) => { clockNow = m.nowMs; return m; }).catch(() => null);
window.__psycheClientTimings = () => telemetry.snapshot().turns;
const VOICE_NAMES = { B: '小红', '01': '小卡', '13': '小优', ao: '小奥', lin: '小林' };
const ROLE_VOICES = { psyche: ['B', '01', '13'], lin: ['ao', 'lin'] };

let catalog = null;
let liveStarted = false;
const explicitDemo = params.get('live') === '0';
async function loadContracts() {
  const res = await fetch('/contracts/events.v1.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('事件契约加载失败（HTTP ' + res.status + '）');
  let data;
  try { data = await res.json(); } catch (e) { throw new Error('事件契约不是有效 JSON'); }
  const checked = validateContractCatalog(data);
  if (!checked.ok) throw new Error(checked.error);
  try {
    const ex = await fetch('/contracts/examples.v1.json', { cache: 'no-store' });
    if (ex.ok) await ex.json();
  } catch (e) { /* 样例仅用于本地回放，缺失不阻塞真实会话 */ }
  return data;
}

const rolePop = ensureRolePopover();
wireRoleMenu();
wireDemoDock();
let liveSettingsHook = null;

// Custom digital human (photo -> dynamic portrait, 3D forge, presets) lives inside v4.
// Both live and local prototype modes share the same avatar controller and role sync.
let avatarCtl = null;
window.__psycheOnRole = (id, role, opts) => {
  if (window.__psycheLiveVoices) window.__psycheLiveVoices.setRole(id, role.voices);
  if (avatarCtl) avatarCtl.onRole(id, role, opts);
};
avatarCtl = initAvatar();
window.__psycheAvatar = avatarCtl;
initSceneryEntry();
const sceneLife = initSceneLife();
window.__psycheSceneLife = sceneLife;
if (sceneLife) telemetry.setScene({
  scene: (window.__psyche && window.__psyche.scene && window.__psyche.scene()) || stage.dataset.scene || 'lake',
  profile: sceneLife.profile ? sceneLife.profile() : null,
  mix: sceneLife.mix ? sceneLife.mix() : null,
});
// Real local clock + weather for the top-left card (city picker lives in 设置).
const clockWeather = initClockWeather({ onUpdate: () => window.__psycheWeatherChanged?.() });
window.__psycheClockWeather = clockWeather;
window.__psycheApplySettings = (next) => {
  if (sceneLife) sceneLife.applySettings(next);
  if (liveSettingsHook) liveSettingsHook(next);
};
if (sceneLife && window.__psycheGetSettings) sceneLife.applySettings(window.__psycheGetSettings());

bootV4();
async function bootV4() {
  await clockReady;
  if (explicitDemo) { demoMode(); return; }
  const overlay = $('boot-error');
  const message = $('boot-error-msg');
  const retry = $('boot-retry');
  const showError = (error) => {
    stage.classList.add('boot-failed');
    if (overlay) overlay.hidden = false;
    if (message) message.textContent = '无法载入真实会话契约 /contracts/events.v1.json：' + (error && error.message ? error.message : '网络错误') + '。请确认通过 Flask 应用打开本页。';
    if (retry) { retry.disabled = false; retry.textContent = '重试'; }
  };
  const tryLoad = async () => {
    if (retry) { retry.disabled = true; retry.textContent = '正在重试…'; }
    try {
      catalog = await loadContracts();
      stage.classList.remove('boot-failed');
      if (overlay) overlay.hidden = true;
      if (!liveStarted) { liveStarted = true; startLive(); }
    } catch (error) {
      showError(error);
    }
  };
  retry?.addEventListener('click', tryLoad);
  $('boot-demo')?.addEventListener('click', () => {
    stage.classList.remove('boot-failed');
    if (overlay) overlay.hidden = true;
    demoMode();
    toast('本地原型模式', '未连接真实会话；刷新页面可重新尝试连接。');
  });
  await tryLoad();
}

let lastToastKey = '', lastToastAt = 0;
function toast(title, body) {
  const key = String(title || '') + '|' + String(body || '');
  const now = Date.now();
  if (key === lastToastKey && now - lastToastAt < 1200) return;
  lastToastKey = key; lastToastAt = now;
  if (window.__psycheToast) window.__psycheToast({ title, body });
}

function ensureRolePopover() {
  let el = $('role-popover');
  if (!el) {
    el = document.createElement('div');
    el.id = 'role-popover';
    el.className = 'popover glass';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '角色');
    stage.appendChild(el);
  }
  return el;
}
function renderRolePopover() {
  const roles = window.__psycheRoles || {};
  const ids = window.__psycheRoleIds || Object.keys(roles);
  const cur = window.__psycheRole ? window.__psycheRole() : 'psyche';
  const live = !!catalog;
  let html = '<h3>角色 <span class="sub" style="font-weight:400;margin-left:6px">' + (live ? '切换后同步头像、音色清单与真实语音参数' : '本地原型 · 切换后同步头像与音色清单') + '</span></h3><div class="role-grid">';
  for (const id of ids) {
    const r = roles[id]; if (!r) continue;
    const url = (window.__psycheAssetUrl && window.__psycheAssetUrl('avatar', r.avatar)) || '';
    html += '<button type="button" class="role-card' + (r.kind === 'illustration' ? ' illustration' : '') + (id === cur ? ' active' : '') + '" data-role="' + id + '" aria-pressed="' + (id === cur) + '"><span class="thumb"><img src="' + url + '" alt=""></span><span><b>' + r.name + '</b><small>' + r.tag + '</small></span>' + (id === cur ? '<span class="badge">当前</span>' : '') + '</button>';
  }
  html += '</div>';
  const customActive = cur === 'custom';
  html += '<button type="button" class="role-custom' + (customActive ? ' active' : '') + '" id="role-custom-open" aria-pressed="' + customActive + '">'
    + '<span class="role-custom-ico" aria-hidden="true">✦</span>'
    + '<span class="role-custom-txt"><b>' + (customActive ? '自定义形象 · 使用中' : '自定义数字人') + '</b><small>上传照片生成动态形象 · 3D 捏脸 · 可使用全部可用音色</small></span>'
    + '<span class="role-custom-go">打开 ›</span></button>';
  rolePop.innerHTML = html;
  rolePop.querySelectorAll('[data-role]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.role; if (!window.__psycheSetRole) return;
    window.__psycheSetRole(id);
    showRoleToast(id);
  }));
  rolePop.querySelector('#role-custom-open')?.addEventListener('click', () => {
    rolePop.hidden = true;
    if (window.__psycheOpenCustom) window.__psycheOpenCustom();
    else toast('自定义数字人', '形象系统尚未加载完成，请稍后重试。');
  });
}
function showRoleToast(id) {
  const r = (window.__psycheRoles || {})[id]; if (!r) return;
  const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(id) : 'female';
  const list = window.__psycheLiveVoices ? window.__psycheLiveVoices.list(id, group) : [];
  const extra = catalog ? (list.length ? ' · 可用音色：' + list.map((x) => x[1]).join(' / ') : ' · 后端暂未提供该角色音色，不会用其它声音代替') : ' · 音色：' + r.tag;
  toast('已切换角色：' + r.name, r.tag + extra);
}
window.__psycheOpenRole = () => {
  if (rolePop.hidden) toggleRolePopover(); else renderRolePopover();
};
window.__psycheRenderRolePopover = () => { if (!rolePop.hidden) renderRolePopover(); };
function toggleRolePopover() {
  const show = rolePop.hidden;
  document.querySelectorAll('#stage > .popover').forEach((p) => { if (p !== rolePop && p.hidden === false) p.hidden = true; });
  rolePop.hidden = !show;
  if (show) renderRolePopover();
}
function wireRoleMenu() {
  const item = $('menu-role');
  if (!item) return;
  item.addEventListener('click', (e) => { e.stopPropagation(); toggleRolePopover(); });
  item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRolePopover(); } });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest || (!e.target.closest('#role-popover') && !e.target.closest('#menu-role'))) rolePop.hidden = true;
  });
}

// ------------------------------------------------------------------ demo (static) mode
function wireDemoDock() {
  const form = $('dock'); const input = $('v4-input');
  if (!form || !input) return;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (stage.classList.contains('live')) return;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    toast('本地原型 · 未连接会话', '当前输入仅作界面演示；由 Flask 应用提供页面时会接入真实对话。');
  });
  ['v4-mic', 'v4-cam', 'v4-speak', 'v4-interrupt'].forEach((id) => { const b = $(id); if (b) b.disabled = true; });
  $('v4-look')?.addEventListener('click', () => {
    const ok = !!(avatarCtl && avatarCtl.glance && avatarCtl.glance());
    const name = (window.__psycheRoleName && window.__psycheRoleName()) || '普绪喀';
    const state = $('state-text') ? $('state-text').textContent : '';
    toast('看一眼', ok ? name + ' 正看向你' + (state ? ' · 当前状态：' + state : '') : '形象尚未加载完成，请稍后再试。');
  });
}
function demoMode() {
  const speak = $('v4-speak'), label = $('v4-speak-label');
  if (label) label.textContent = '语音不可用';
  if (speak) speak.disabled = true;
  const rp = $('role-popover'); if (rp) rp.dataset.mode = 'demo';
}

// ------------------------------------------------------------------ live mode
function startLive() {
  const brand = $('brand-status'), brandDot = document.querySelector('#brand-pill .dot');
  const stateText = $('state-text'), stateDot = document.querySelector('#state-chip .dot'), stateChip = $('state-chip');
  const flowPrev = $('flow-prev'), flowCurrent = $('flow-current'), flowBar = $('flow-bar'), flowMeta = $('flow-meta'), flowNext = $('flow-next');
  const form = $('dock'), input = $('v4-input'), sendBtn = $('v4-send');
  const micBtn = $('v4-mic'), micLabel = $('v4-mic-label'), camBtn = $('v4-cam'), camLabel = $('v4-cam-label');
  const speakBtn = $('v4-speak'), speakLabel = $('v4-speak-label'), interruptBtn = $('v4-interrupt');
  const profileWin = $('profile-window');
  let session = null, devices = null, bootstrap = null, connection = null, memoryView = null, memoryBound = false;
  let connected = false, everConnected = false, speechOn = false, ttsOn = false, voiceId = null, currentView = null, lastError = '';
  let greeting = false, asrFinal = false, ended = false;
  let autoListen = false, micPermission = 'unknown', forceListen = false, micManualOff = false, halfState = null;
  let cameraState = 'off', cameraMessage = '';
  let clockNow = () => performance.now();
  let pendingSubmitAt = null;
  let lastPlaybackKey = null;
  let lastNotice = '';
  let appliedCameraSetting = null;
  let cameraSettingInitialized = false;
  let lastVisionEvent = '', lastVisionQuality = '';
  const shownLines = new Set();
  const loggedTurns = new Set();
  const conversation = [];
  const seenInputs = new Set();
  window.__psycheConversation = () => conversation.slice();

  function finishTurn(record, errorCode) {
    if (!record || record.logged) return;
    record.endedAt = Date.now();
    if (errorCode !== undefined) record.errorCode = errorCode;
    if (record.errorCode === undefined) record.errorCode = null;
    record.latency = summarizeLatency(record);
    record.logged = true;
    loggedTurns.add(record.turnId);
    try {
      console.info('turn_timing_client ' + JSON.stringify({
        turnId: record.turnId, submitAt: record.submitAt ?? null,
        firstDeltaAt: record.firstDeltaAt ?? null, firstTextAt: record.firstTextAt ?? null,
        firstAudioAt: record.firstAudioAt ?? null, playbackStartedAt: record.playbackStartedAt ?? null,
        captionShownAt: record.captionShownAt ?? null, endedAt: record.endedAt,
        errorCode: record.errorCode ?? null, latency: record.latency,
      }));
    } catch (e) {}
  }
  function trackTurnEvent(event) {
    const tid = event.turn_id;
    if (!tid) return;
    const at = Date.now();
    const rec = telemetry.ensureTurn(tid);
    if (event.type === 'turn.state') {
      if (event.state === 'preparing') {
        if (pendingSubmitAt != null && event.reason !== 'greeting') {
          rec.submitAt = pendingSubmitAt; pendingSubmitAt = null;
        }
        rec.preparingAt = rec.preparingAt || at;
        rec.preparingReason = event.reason || '';
      } else if (event.state === 'streaming') rec.streamingAt = rec.streamingAt || at;
      else if (event.state === 'tts_preparing') rec.ttsPreparingAt = rec.ttsPreparingAt || at;
      else if (event.state === 'speaking') rec.speakingAt = rec.speakingAt || at;
      else if (event.state === 'interrupting') rec.interruptAt = at;
      else if (event.state === 'interrupted') { rec.interruptedAt = at; finishTurn(rec); }
      else if (event.state === 'closing') rec.closingAt = at;
      else if (event.state === 'ready') finishTurn(rec);
    } else if (event.type === 'reply.delta') {
      if (event.text && rec.firstDeltaAt == null) rec.firstDeltaAt = at;
    } else if (event.type === 'reply.text') {
      if (rec.firstTextAt == null) rec.firstTextAt = at;
      rec.sentences = (rec.sentences || 0) + 1;
    } else if (event.type === 'reply.audio') {
      if (rec.firstAudioAt == null) rec.firstAudioAt = at;
      rec.audioFrames = (rec.audioFrames || 0) + 1;
      if (event.is_last) rec.lastAudioAt = at;
    } else if (event.type === 'session.error') {
      rec.errorCode = event.code || 'SESSION_ERROR';
      rec.errorMessage = event.message || '';
    }
  }
  function syncAudioTelemetry() {
    const s = settingsNow();
    telemetry.setAudio({
      speechOn, speechAvailable: ttsOn, voiceId: voiceId || null,
      autoListen, micOn: !!($('microphone') && $('microphone').checked),
      masterVolume: s.masterVolume ?? 100, voiceVolume: s.voiceVolume ?? 100,
      ambientVolume: s.ambientVolume ?? 60, musicVolume: s.musicVolume ?? 50,
      ambientEnabled: s.ambientEnabled !== false, musicEnabled: s.musicEnabled !== false,
    });
  }

  stage.classList.add('live');
  if (brand) brand.textContent = '连接中…';
  if (brandDot) brandDot.className = 'dot warn';
  if (stateText) stateText.textContent = '连接中';
  if (input) input.placeholder = '正在连接会话…';

  // --- memory manager is hosted inside the glass profile window ---
  function ensureMemoryHost() {
    const host = $('profile-memory');
    if (!host) return null;
    if (!host.dataset.skeleton) {
      host.dataset.skeleton = '1';
      host.innerHTML = '<h4>记忆与待确认事项</h4><p id="memory-status" class="hint" role="status"></p><ul id="memories"></ul><form id="draft" hidden><input id="draft-text" maxlength="300" required><button type="submit">确认保存</button><button id="discard" type="button">丢弃</button></form>';
    }
    if (!memoryBound && bootstrap && bootstrap.features && bootstrap.features.memory) attachMemory(host);
    return host;
  }
  async function attachMemory(host) {
    if (memoryBound) return;
    memoryBound = true;
    try {
      const { bindMemories } = await import('/static/memories.js');
      memoryView = bindMemories(host, { reveal: false });
      memoryView.refresh();
    } catch (e) { memoryBound = false; const s = $('memory-status'); if (s) s.textContent = '记忆接口不可用。'; }
  }
  new MutationObserver(() => ensureMemoryHost()).observe(profileWin, { childList: true, subtree: true });

  // --- real voice list (only voices the backend actually offers) ---
  window.__psycheLiveVoices = {
    list(roleId, group) {
      const have = (bootstrap && bootstrap.voices) || [];
      const allow = group === 'male' ? ['ao', 'lin'] : group === 'female' ? ['B', '01', '13'] : null;
      const byRole = bootstrap && bootstrap.role_voices && Array.isArray(bootstrap.role_voices[roleId])
        ? new Set(bootstrap.role_voices[roleId]) : null;
      return have.filter((v) => (!byRole || byRole.has(v.id)) && (!allow || allow.includes(v.id)))
        .map((v) => [v.id, v.name || VOICE_NAMES[v.id] || v.id]);
    },
    catalog(group) {
      const entries = (bootstrap && bootstrap.voice_catalog) || [];
      const allow = group === 'male' ? ['ao', 'lin'] : group === 'female' ? ['B', '01', '13'] : null;
      return entries.filter((v) => !allow || allow.includes(v.id));
    },
    current() { return voiceId; },
    select(id) {
      const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
      const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
      if (!window.__psycheLiveVoices.list(roleId, group).some((x) => x[0] === id)) return;
      voiceId = id; if (session) session.setVoiceId(id); updateDock();
    },
    async setRole(roleId, group) {
      const list = window.__psycheLiveVoices.list(roleId, group);
      if (list.length) {
        if (!list.some((x) => x[0] === voiceId)) { voiceId = list[0][0]; if (session) session.setVoiceId(voiceId); }
      } else {
        voiceId = null;
        if (speechOn) {
          speechOn = false;
          if (session) { try { await session.setVoice(false); } catch (e) {} }
        }
      }
      updateDock();
    }
  };
  window.__psycheOnRole = (id, role, opts) => {
    Promise.resolve(window.__psycheLiveVoices.setRole(id, role.voices))
      .catch(() => {})
      .finally(() => { if (session) { try { session.setRole?.(id); } catch (e) {} } });
    if (avatarCtl) avatarCtl.onRole(id, role, opts);
    if (currentView) renderFlow(currentView);
  };

  function settingsNow() {
    try { return window.__psycheGetSettings ? window.__psycheGetSettings() : {}; } catch (e) { return {}; }
  }
  function updateHalfDuplex() {
    const mic = $('microphone'), micOpt = $('microphone-option');
    const asrAvailable = !!(bootstrap && bootstrap.features && bootstrap.features.asr && micOpt && !micOpt.hidden);
    if (!autoListen) {
      halfState = decideHalfDuplex({ mode: 'manual', asrAvailable, connected, micOn: !!(mic && mic.checked) });
      if (micLabel) micLabel.textContent = halfState.label;
      return;
    }
    if (!connected) { forceListen = false; }
    if (forceListen && currentView && shouldReleaseInterrupt(currentView.state, connected)) forceListen = false;
    halfState = decideHalfDuplex({
      mode: 'auto', asrAvailable, permission: micPermission, connected,
      turnState: (currentView && currentView.state) || 'ready', speechOn,
      micOn: !!(mic && mic.checked), forceListen,
    });
    if (mic && halfState.wantMic && !mic.checked && !micManualOff && asrAvailable && connected) {
      mic.checked = true;
      mic.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (mic && !halfState.wantMic && mic.checked && micPermission === 'denied') {
      mic.checked = false;
      mic.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (micLabel) micLabel.textContent = halfState.label;
    const on = !!(mic && mic.checked);
    if (micBtn) { micBtn.classList.toggle('on', on); micBtn.classList.toggle('off', !on); }
  }
  function applyRuntimeSettings(s) {
    if (!s) return;
    const wasAuto = autoListen;
    autoListen = s.autoListen === true;
    if (autoListen && !wasAuto) { micPermission = 'unknown'; micManualOff = false; forceListen = false; }
    if (session && session.setVolume) {
      const master = Number.isFinite(Number(s.masterVolume)) ? Number(s.masterVolume) / 100 : 1;
      const voice = Number.isFinite(Number(s.voiceVolume)) ? Number(s.voiceVolume) / 100 : 1;
      session.setVolume(Math.max(0, Math.min(1, master * voice)));
    }
    const cam = $('camera'), camOpt = $('camera-option');
    if (cam && camOpt && !camOpt.hidden) {
      const want = s.camera === true;
      const action = resolveCameraAction({
        initialized: cameraSettingInitialized, applied: appliedCameraSetting, want, canObserve: true,
      });
      cameraSettingInitialized = true;
      if (action === 'enable') {
        appliedCameraSetting = true;
        if (!cam.checked) cam.checked = true;
        // P0-1: first mount / remount with settings.camera=true must call the
        // unified enableCamera() explicitly instead of waiting for a change event.
        Promise.resolve(devices?.enableCamera?.()).catch(() => {});
      } else if (action === 'disable') {
        appliedCameraSetting = false;
        if (cam.checked) cam.checked = false;
        Promise.resolve(devices?.disableCamera?.()).catch(() => {});
      } else if (action === 'init-off') {
        appliedCameraSetting = false;
        if (cam.checked) cam.checked = false;
      }
    }
    updateHalfDuplex();
    syncAudioTelemetry();
  }
  liveSettingsHook = applyRuntimeSettings;
  function updateDock() {
    const micBox = $('microphone'), micOpt = $('microphone-option');
    const camBox = $('camera'), camOpt = $('camera-option');
    const micOn = !!(micBox && micBox.checked), camOn = !!(camBox && camBox.checked);
    let micCan = !!(micOpt && !micOpt.hidden && connected) && !!(bootstrap && bootstrap.features && bootstrap.features.asr);
    let camCan = !!(camOpt && !camOpt.hidden && connected);
    if (ended) { micCan = false; camCan = false; }
    if (micBtn) { micBtn.disabled = !micCan; micBtn.classList.toggle('on', micOn); micBtn.classList.toggle('off', !micOn); micBtn.setAttribute('aria-pressed', String(micOn)); }
    const asrAvailable = !!(bootstrap && bootstrap.features && bootstrap.features.asr);
    if (micLabel) micLabel.textContent = !asrAvailable ? '麦克风不可用' : (autoListen && halfState ? halfState.label : (micOn ? '麦克风开' : '麦克风关'));
    if (camBtn) { camBtn.disabled = !camCan; camBtn.classList.toggle('on', camOn); camBtn.classList.toggle('off', !camOn); camBtn.setAttribute('aria-pressed', String(camOn)); }
    if (camLabel) {
      camLabel.textContent = !camCan ? '摄像头不可用'
        : cameraState === 'requesting' ? '正在打开'
          : cameraState === 'ready' ? '摄像头就绪'
            : cameraState === 'on' ? '摄像头开'
              : cameraState === 'stopping' ? '正在关闭'
                : cameraState === 'denied' ? '权限被拒'
                  : cameraState === 'no-device' ? '无摄像头'
                    : cameraState === 'unsupported' ? '不支持'
                      : cameraState === 'insecure-context' ? '需 HTTPS'
                        : cameraState === 'disconnected' ? '已断开'
                          : cameraState === 'error' ? '打不开' : '摄像头关';
    }
    const foot = document.querySelector('.foot-note');
    if (foot) {
      foot.textContent = '可用键盘输入 · ' + (
        cameraState === 'requesting' ? '正在打开摄像头'
          : cameraState === 'ready' ? '摄像头已就绪'
            : cameraState === 'on' ? '摄像头已开启'
              : cameraState === 'stopping' ? '正在关闭摄像头'
                : cameraState === 'disconnected' ? '摄像头已断开'
                  : ['denied', 'no-device', 'unsupported', 'insecure-context', 'error'].includes(cameraState)
                    ? '摄像头不可用' : '摄像头已关闭');
    }
    const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const roleGroup = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
    const roleVoices = bootstrap ? window.__psycheLiveVoices.list(roleId, roleGroup) : [];
    if (speakBtn) { speakBtn.disabled = ended || !ttsOn || !connected || (!!bootstrap && !roleVoices.length); speakBtn.classList.toggle('on', speechOn); speakBtn.classList.toggle('off', !speechOn); speakBtn.setAttribute('aria-pressed', String(speechOn)); }
    if (speakLabel) speakLabel.textContent = !ttsOn ? '语音不可用' : (bootstrap && !roleVoices.length ? '该角色暂无已部署音色' : (speechOn ? '播报开' : '播报关'));
    if (ended) { if (interruptBtn) interruptBtn.disabled = true; if (sendBtn) sendBtn.disabled = true; if (input) input.disabled = true; return; }
    if (interruptBtn) {
      const active = !!(session && session.getActiveTurn && session.getActiveTurn());
      const busy = !!(currentView && ['preparing', 'streaming', 'tts_preparing', 'speaking', 'interrupting'].includes(currentView.state));
      interruptBtn.disabled = !(connected && (active || busy));
    }
    if (sendBtn) sendBtn.disabled = !connected;
    if (input) input.disabled = !connected;
    updateHalfDuplex();
    syncAudioTelemetry();
  }
  function renderFlow(view) {
    if (!view) return;
    const roleName = (window.__psycheRoleName && window.__psycheRoleName()) || '普绪喀';
    const lines = view.replyProgress?.lines || [];
    const streamed = view.streamText || '';
    let prevText = '', curText = '', nextText = '', meta = '', barPct = 0, speaking = false;
    let textOnly = false;
    let streaming = false;
    if (lines.length) {
      const started = lines.findIndex((l) => l.status === 'started');
      const done = lines.filter((l) => l.status === 'ended' || l.status === 'shown').length;
      const total = Math.max(lines.length, Number(view.replyProgress?.received) || 0);
      const line = lines[started >= 0 ? started : 0];
      if (started < 0 && done === lines.length && !streamed) {
        // no audio was played (TTS unavailable / text-only): show the whole shown reply together
        textOnly = true;
        curText = lines.map((l) => l.text).join('');
        barPct = 100;
        meta = roleName + ' · 第 1–' + lines.length + ' 句 · 仅字幕';
      } else if (started < 0 && streamed) {
        // Model is still streaming: prefer real reply.delta text over stale lines.
        const approved = lines.map((l) => l.text).join('');
        const tail = streamed.startsWith(approved) ? streamed.slice(approved.length) : streamed;
        curText = tail || streamed;
        prevText = '';
        barPct = Math.min(92, Math.max(12, Math.round(done / Math.max(1, total + (tail ? 1 : 0)) * 100)));
        meta = roleName + ' · 文字生成中' + (tail ? ' · 第 ' + (lines.length + 1) + ' 句' : '');
        streaming = true;
      } else {
        const cur = started >= 0 ? started : 0;
        const before = lines.slice(0, cur).filter((l) => l.text);
        prevText = before.length ? before[before.length - 1].text : '';
        curText = line ? line.text : '';
        speaking = !!(line && line.status === 'started');
        barPct = Math.round(done / Math.max(1, total) * 100);
        const zh = { started: '正在说', queued: '准备中', pending: '准备中', ended: '已播完', shown: '已显示', cancelled: '已打断', failed: '语音失败 · 仅字幕' }[line?.status] || '准备中';
        meta = roleName + ' · 第 ' + (cur + 1) + ' 句 / 共 ' + total + ' 句 · ' + zh;
        // TTS 正在播当前句时，后续句子可能还在模型流里：显示真实 reply.delta 尾巴。
        if (streamed) {
          const approvedAll = lines.map((l) => l.text).join('');
          const tail = streamed.startsWith(approvedAll) ? streamed.slice(approvedAll.length) : '';
          if (tail) { nextText = tail; meta += ' · 后续生成中'; }
        }
      }
    } else if (streamed) {
      curText = streamed;
      const waitingTts = view.state === 'tts_preparing';
      meta = roleName + ' · ' + (waitingTts ? '语音准备中' : (view.streaming ? '文字生成中' : '等待语音'));
      barPct = waitingTts ? 22 : 16;
      streaming = !!view.streaming;
    } else if (view.caption) { curText = view.caption; meta = roleName + ' · 字幕'; }
    if (view.transcriptDraft) prevText = '你：' + view.transcriptDraft;
    else if (view.transcript) prevText = '你：' + view.transcript;
    flowPrev.textContent = prevText;
    flowMeta.textContent = meta || roleName + ' · 等待回应';
    flowBar.style.width = barPct + '%';
    if (flowNext) { flowNext.textContent = nextText ? '接下来：' + nextText : ''; flowNext.hidden = !nextText; }
    const chars = Array.from(curText || '');
    flowCurrent.replaceChildren(...chars.map((ch) => { const s = document.createElement('span'); s.className = 'ch' + (speaking || streaming || textOnly || !lines.length ? ' on' : ''); s.textContent = ch; return s; }));
  }
  function renderState(view) {
    const unified = deriveUnifiedState(view, { everConnected, errorCode: lastError, asrFinal, greeting });
    if (!connected && everConnected) { if (stateText) stateText.textContent = '重连中'; if (stateDot) stateDot.className = 'dot thinking'; return unified; }
    if (stateText) stateText.textContent = stateLabel(unified);
    if (stateDot) stateDot.className = 'dot ' + (STATE_TONE[unified] || '');
    return unified;
  }

  function onBootstrap(data) {
    bootstrap = data;
    window.__psycheReadiness = data.readiness || null;
    window.__psycheBuild = data.build || null;
    ttsOn = !!(data.features && data.features.tts);
    const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
    const allowed = window.__psycheLiveVoices.list(roleId, group);
    voiceId = allowed.some((v) => v[0] === data.voice) ? data.voice : (allowed[0]?.[0] || null);
    window.__psycheBootFeatures = Object.assign({}, data.features || {});
    telemetry.log('session', 'bootstrap', {
      asr: !!(data.features && data.features.asr), tts: ttsOn,
      vision: !!(data.features && data.features.vision),
      memory: !!(data.features && data.features.memory),
      voices: (data.voices || []).map((v) => v.id), voice: data.voice || null,
    });
    syncAudioTelemetry();
    updateDock();
  }
  function onStatus(state, message) {
    if (ended) return;
    telemetry.log('session', 'status', { state, message: message || '' });
    if (state === 'online') {
      connected = true; everConnected = true;
      if (brand) brand.textContent = '会话已连接';
      if (brandDot) brandDot.className = 'dot';
      if (input) input.placeholder = '说说你此刻的想法…';
    } else if (state === 'offline') {
      connected = false;
      // P1-04: drop local camera/mic tracks and vision loop on connection loss;
      // persisted camera is written back to false via onCameraState.
      try { devices?.disconnect?.(); } catch (e) {}
      const initFailed = String(message || '').includes('初始化失败');
      if (brand) brand.textContent = initFailed ? '初始化失败 · 重试中' : '连接中断 · 重连中';
      if (brandDot) brandDot.className = 'dot off';
      if (input) input.placeholder = initFailed ? '会话初始化失败，正在自动重试…' : '连接中断，正在重连…';
      if (stateText) stateText.textContent = initFailed ? '初始化失败' : '重连中';
      if (stateDot) stateDot.className = 'dot thinking';
    } else if (state === 'connecting') {
      if (brand && !everConnected) brand.textContent = '连接中…';
    }
    updateDock();
  }
  function onView(next) {
    if (ended) return;
    currentView = next;
    if (next.connected) devices?.ready?.();
    if (avatarCtl) avatarCtl.setView(next);
    if (window.__psycheSceneLife) window.__psycheSceneLife.setDialogueState(next.state);
    if (next.playback && next.playback !== lastPlaybackKey) {
      lastPlaybackKey = next.playback;
      try {
        const [tid, sid] = JSON.parse(next.playback);
        telemetry.turn(tid, { playbackStartedAt: Date.now() });
        telemetry.log('playback', 'started', { turnId: tid, sentenceId: sid });
      } catch (e) {}
    } else if (!next.playback) lastPlaybackKey = null;
    const notice = next.notice || '';
    if (notice && notice !== lastNotice) {
      lastNotice = notice;
      let title = '会话提示';
      if (/首包/.test(notice)) title = '语音合成 · 首包超时';
      else if (/超时/.test(notice)) title = '语音合成 · 超时';
      else if (/语音|音频/.test(notice)) title = '语音提示';
      toast(title, notice);
      telemetry.log('notice', title, { message: notice });
    } else if (!notice) lastNotice = '';
    const progress = next.replyProgress;
    if (progress && Array.isArray(progress.lines)) {
      progress.lines.forEach((line, index) => {
        if (line.status !== 'shown') return;
        const key = String(progress.turn || next.turn || '') + ':' + index;
        if (shownLines.has(key)) return;
        shownLines.add(key);
        const tid = progress.turn || next.turn;
        if (tid) {
          const rec = telemetry.ensureTurn(tid);
          if (rec.captionShownAt == null) rec.captionShownAt = Date.now();
        }
      });
    }
    if (next.connected && !connected) { connected = true; if (brand) brand.textContent = '会话已连接'; if (brandDot) brandDot.className = 'dot'; }
    if (next.transcriptDraft || next.transcript) asrFinal = false;
    renderState(next);
    renderFlow(next);
    updateDock();
  }
  function onEvent(event, result) {
    const summary = { result };
    if (event.turn_id) summary.turnId = event.turn_id;
    if (event.sentence_id) summary.sentenceId = event.sentence_id;
    if (event.type === 'reply.audio') { summary.seq = event.seq; summary.isLast = !!event.is_last; summary.bytes = event.data ? event.data.length : 0; }
    else if (event.type === 'reply.delta') { summary.seq = event.seq; summary.chars = (event.text || '').length; summary.isFinal = !!event.is_final; }
    else if (event.type === 'reply.text') { summary.chars = (event.text || '').length; }
    else if (event.type === 'turn.state') { summary.state = event.state; summary.reason = event.reason || ''; }
    else if (event.type === 'session.error') { summary.code = event.code; summary.message = event.message || ''; }
    else if (event.type === 'transcript') { summary.isFinal = !!event.is_final; summary.chars = (event.text || '').length; }
    telemetry.log('ws', event.type, summary);
    if (result !== 'handle') return;
    trackTurnEvent(event);
    if (event.type === 'transcript' && event.is_final && event.text && !seenInputs.has(event.input_id)) {
      seenInputs.add(event.input_id);
      conversation.push({ role: 'user', text: event.text });
      window.__psycheRenderHistory?.();
    }
    if (event.type === 'reply.text' && event.text) {
      const last = conversation[conversation.length - 1];
      if (last && last.role === 'assistant' && last.turnId && last.turnId === event.turn_id) last.text += event.text;
      else conversation.push({ role: 'assistant', text: event.text, turnId: event.turn_id });
      window.__psycheRenderHistory?.();
    }
    if (event.type === 'turn.state' && event.state === 'preparing' && event.reason === 'greeting') greeting = true;
    if (event.type === 'turn.state' && ['speaking', 'ready', 'interrupted', 'closing'].includes(event.state)) greeting = false;
    if (event.type === 'transcript' && event.is_final) { asrFinal = true; setTimeout(() => { asrFinal = false; if (currentView) renderState(currentView); }, 900); }
    if (event.type === 'session.error') {
      lastError = event.code || 'MODEL_ERROR';
      let title = '会话提示';
      if (event.code === 'AUDIO_GAP') {
        title = String(event.message || '').includes('积压') ? '语音识别 · 音频积压' : '语音识别 · 音频不连续';
      } else if (event.code === 'TTS_UNAVAILABLE') {
        const detail = String(event.message || '');
        title = /首包/.test(detail) ? '语音合成 · 首包超时' : (/超时/.test(detail) ? '语音合成 · 超时' : '语音合成 · 已降级字幕');
      } else if (event.code === 'ASR_UNAVAILABLE') title = '语音识别不可用';
      else if (String(event.code || '').startsWith('MODEL_')) title = '对话模型暂不可用';
      toast(title, event.message || event.code || '服务暂时不可用');
      if (currentView) renderState(currentView);
      setTimeout(() => { lastError = ''; if (currentView) renderState(currentView); }, 2600);
    }
    if (event.type.startsWith('memory.')) { memoryView?.apply(event); if (event.type === 'memory.propose') toast('有一条待确认的记忆', '打开「我的档案」确认保存或丢弃。'); }
  }

  function sceneContextNow() {
    const life = window.__psycheSceneLife;
    return {
      role: window.__psycheRole ? window.__psycheRole() : 'psyche',
      scene_id: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : undefined,
      discovered: window.__psyche && window.__psyche.discovered ? window.__psyche.discovered() : [],
      object_id: window.__psyche && window.__psyche.lastObject ? window.__psyche.lastObject() : undefined,
      environment: life && life.contextState ? life.contextState() : undefined,
    };
  }

  function bind(conn, getSession, getBootstrap) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim(); if (!text) return;
      if (!connected) { toast('尚未连接会话', '连接恢复后再发送，输入内容已保留。'); return; }
      if (autoListen && currentView && ['speaking', 'tts_preparing', 'preparing'].includes(currentView.state)) {
        forceListen = true; updateHalfDuplex();
      }
      const context = sceneContextNow();
      pendingSubmitAt = Date.now();
      telemetry.log('input', 'text', { chars: text.length, scene: context.scene_id || null });
      const ok = conn.submit(text, context);
      if (ok === false) { pendingSubmitAt = null; toast('发送失败', '连接暂不可用，输入内容已保留。'); return; }
      input.value = '';
    });
    micBtn.addEventListener('click', () => { const box = $('microphone'); if (!$('microphone-option').hidden) box.click(); setTimeout(updateDock, 60); });
    camBtn.addEventListener('click', () => { const box = $('camera'); if (!$('camera-option').hidden) box.click(); setTimeout(updateDock, 60); });
    $('microphone')?.addEventListener('change', updateDock);
    $('camera')?.addEventListener('change', updateDock);
    let voiceBusy = false;
    speakBtn.addEventListener('click', async () => {
      const s = getSession(); if (!s || !ttsOn || voiceBusy) return;
      const rid = window.__psycheRole ? window.__psycheRole() : 'psyche';
      const rg = window.__psycheRoleGroup ? window.__psycheRoleGroup(rid) : 'female';
      if (!window.__psycheLiveVoices.list(rid, rg).length) { toast('该角色暂无已部署音色', '后端没有为该角色提供已通过自检的音色，不会用其它角色的声音代替。'); return; }
      const next = !speechOn;
      voiceBusy = true; speakBtn.disabled = true;
      try {
        const applied = await s.setVoice(next);
        speechOn = applied === true;
        if (next && !speechOn) toast('浏览器未允许播放语音', '请检查浏览器自动播放权限后重试。');
      } catch (error) {
        speechOn = false;
        toast('播报开关失败', '浏览器音频未能启用，已保持字幕模式。');
      } finally {
        voiceBusy = false;
        updateDock();
      }
    });
    interruptBtn.addEventListener('click', () => {
      const s = getSession();
      if (autoListen) { forceListen = true; updateHalfDuplex(); }
      if (s) s.interrupt('barge_in', s.getActiveTurn?.());
      if (autoListen) setTimeout(() => updateHalfDuplex(), 250);
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });

    // real end-session (take over the menu item from the local prototype handler)
    const endItem = $('menu-end');
    endItem.addEventListener('click', (e) => {
      e.preventDefault(); e.stopImmediatePropagation();
      openEndPopover(getSession, getBootstrap);
    }, true);
    endItem.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopImmediatePropagation(); openEndPopover(getSession, getBootstrap); }
    }, true);

  }
  function openEndPopover(getSession, getBootstrap) {
    const pop = $('end-popover');
    document.querySelectorAll('#stage > .popover').forEach((p) => { if (p !== pop) p.hidden = true; });
    const data = getBootstrap();
    pop.hidden = false;
    if (!connected || !data) {
      pop.innerHTML = '<h3>结束对话</h3><div style="font-size:12.5px;line-height:1.7;opacity:.9;position:relative">当前未连接会话，没有可结束的对话。</div><div class="row"><button type="button" data-end-ok>知道了</button></div>';
      pop.querySelector('[data-end-ok]').onclick = () => { pop.hidden = true; };
      return;
    }
    pop.innerHTML = '<h3>结束本次对话？</h3><div style="font-size:12.5px;line-height:1.7;opacity:.9;position:relative">将停止当前播报、关闭服务端会话' + (data.features.archive_close ? '并按归档授权收尾' : '') + '。</div><div class="row"><button type="button" data-end-cancel>再聊一会</button><button type="button" data-end-confirm>结束对话</button></div>';
    pop.querySelector('[data-end-cancel]').onclick = () => { pop.hidden = true; };
    pop.querySelector('[data-end-confirm]').onclick = async () => {
      pop.querySelector('[data-end-confirm]').disabled = true;
      pop.querySelector('[data-end-cancel]').disabled = true;
      const s = getSession();
      try { s?.interrupt('user_end', s.getActiveTurn?.()); } catch (e) {}
      // P0-07: release camera/microphone/vision/audio synchronously BEFORE any
      // network await. A slow or hanging remote close must never keep tracks live.
      ended = true;
      try { devices?.dispose?.(); } catch (e) {}
      devices = null;
      try { session?.disconnect?.(); } catch (e) {}
      try { s?.dispose?.(); } catch (e) {}
      try { connection?.dispose?.(); } catch (e) {}
      connected = false; speechOn = false;
      updateDock();
      const status = await closeRemoteSession({ session_id: data.session_id, features: data.features }).catch(() => '本页对话已结束，未能确认服务端关闭状态。');
      if (brand) brand.textContent = '会话已结束';
      if (brandDot) brandDot.className = 'dot off';
      if (stateText) stateText.textContent = '已结束';
      if (stateDot) stateDot.className = 'dot';
      updateDock();
      pop.innerHTML = '<h3>对话已结束</h3><div style="font-size:12.5px;line-height:1.7;opacity:.9;position:relative" data-end-status>' + status + '</div><div class="row"><button type="button" data-end-restart>重新开始</button></div>';
      pop.querySelector('[data-end-restart]').onclick = () => location.reload();
      const life = window.__psycheSceneLife;
      if (life) {
        try {
          const userTurns = conversation.filter((m) => m.role === 'user').length;
          life.finish({ turns: userTurns, messages: conversation.slice() });
          setTimeout(() => { try { life.showLetter(); } catch (e) {} }, 80);
        } catch (e) {}
      }
    };
  }

  // --- mount real session ---
  const startCapture = async (options) => { const audio = await import('/web/audio/index.js'); return audio.startCapture(options); };
  // Port of the legacy page's vision adapter: same runtime, same local-model check,
  // same CDN fallback. devices.mjs only shows 摄像头 when startVision is supplied.
  const startVision = async (video, observe, isCurrent, reportState) => {
    const [runtime, clock] = await Promise.all([
      import('/vision/runtime/index.js'), import('/web/audio/clock.js'),
    ]);
    clockNow = clock.nowMs;
    let lastVisionError = '';
    const settings = {
      now: clockNow,
      onError(message) {
        if (!isCurrent()) return;
        lastVisionError = String(message || '');
        telemetry.setVision({ lastError: lastVisionError, cameraState: 'error' });
        telemetry.log('vision', 'error', { message: lastVisionError });
        if (lastVisionError) toast('视觉提示', lastVisionError);
      },
      onDebug(snapshot) {
        if (!isCurrent() || !snapshot) return;
        telemetry.setVision({ debug: {
          face: snapshot.face, quality: snapshot.quality, brightness: snapshot.brightness,
          faceRatio: snapshot.faceRatio, yaw: snapshot.yaw, mouthActive: snapshot.mouthActive,
        } });
      },
      onEmotion(state) {
        if (!isCurrent()) return;
        reportState(state);
        telemetry.setVision({ state: state ? {
          t_ms: state.t_ms, event: state.event, quality: state.quality,
          confidence: state.confidence, affect: state.affect || null,
          labels: Array.isArray(state.labels) ? state.labels.slice(0, 3) : undefined,
          model_version: state.model_version,
        } : null });
      },
      onCalibration(result) {
        if (!isCurrent()) return;
        telemetry.setVision({ calibrated: true, calibrationIssues: result?.issues || [] });
        telemetry.log('vision', 'calibrated', { issues: result?.issues || [] });
      },
      onStats(stats) {
        if (!isCurrent() || !stats) return;
        telemetry.setVision({ fps: stats.fps, processed: stats.processed, delegate: stats.delegate,
          useWorker: stats.useWorker, errors: stats.errors, level: stats.level });
      },
      onNotice(message) {
        if (!isCurrent() || !message) return;
        telemetry.log('vision', 'notice', { message });
        toast('视觉模块', message);
      },
      onClassifierError(message) {
        if (!isCurrent() || !message) return;
        telemetry.log('vision', 'classifier_error', { message });
        toast('视觉分类器', message);
      },
    };
    const models = '/vision/runtime/models';
    const moduleUrl = models + '/vendor/vision_bundle.mjs';
    const local = await fetch(moduleUrl, { method: 'HEAD' }).then((r) => r.ok, () => false);
    if (!local) {
      // P0-06/P0-08: never silently fall back to a CDN runtime; report the
      // missing local vision package so /ready, UI and logs stay consistent.
      throw Object.assign(new Error('本地视觉模型缺失：请由部署者安装 /vision/runtime/models 后重试。'),
        { name: 'VisionModelMissingError' });
    }
    return runtime.startVision(video, observe, {
      ...settings,
      moduleUrl,
      umdUrlLocal: models + '/vendor/vision_bundle.js',
      wasmRoot: models + '/wasm',
      modelUrl: models + '/face_landmarker.task',
    });
  };
  connection = createConnection({
    catalog,
    mount(data, send) {
      // session.ready(new bootstrap) after SESSION_EXPIRED re-mounts here:
      // release the old devices/session and start a clean history for the new session.
      if (devices) { try { devices.dispose(); } catch (e) {} devices = null; }
      if (session) { try { session.dispose(); } catch (e) {} session = null; }
      conversation.length = 0; seenInputs.clear(); shownLines.clear(); loggedTurns.clear();
      pendingSubmitAt = null; lastPlaybackKey = null; lastNotice = '';
      // P1-04: never silently reopen camera from a persisted flag on a fresh
      // page load; the user must visibly click camera again.
      appliedCameraSetting = false; cameraSettingInitialized = true;
      try { window.__psycheSetCameraState?.(false); } catch (e) {}
      cameraState = 'off'; cameraMessage = '';
      telemetry.clear();
      bootstrap = data;
      onBootstrap(data);
      session = mountSession(data, send, {
        startCapture,
        streaming: true,
        onTiming(mark) { telemetry.log('playback', (mark && mark.kind) || 'timing', mark || {}); },
        sceneContext: () => sceneContextNow(),
        onView(next) { onView(next); },
        onEvent(event, result) { onEvent(event, result); },
      });
      if (voiceId && voiceId !== data.voice) session.setVoiceId(voiceId);
      if (data.features && data.features.memory) {
        ensureMemoryHost();
        if (!memoryBound) import('/static/memories.js').then(({ bindMemories }) => {
          const host = $('profile-memory'); if (!host || memoryBound) return;
          memoryBound = true; memoryView = bindMemories(host, { reveal: false }); memoryView.refresh();
        }).catch(() => {});
      }
      devices = bindDevices(data, session, {
        startCapture, startVision, nowMs: () => clockNow(),
        resetAudioEpoch: () => connection?.resetAudioEpoch?.(),
        onCameraState(state, message) {
          cameraState = state || 'off';
          cameraMessage = message || '';
          const active = cameraState === 'requesting' || cameraState === 'on' || cameraState === 'ready';
          appliedCameraSetting = active;
          cameraSettingInitialized = true;
          try { window.__psycheSetCameraState?.(active); } catch (e) {}
          telemetry.setVision({ cameraState, cameraMessage });
          telemetry.log('vision', 'camera', { state: cameraState, message: cameraMessage });
          if (cameraState === 'denied' && cameraMessage) toast('摄像头权限被拒绝', cameraMessage);
          else if (['no-device', 'unsupported', 'insecure-context'].includes(cameraState) && cameraMessage) toast('摄像头不可用', cameraMessage);
          else if (cameraState === 'disconnected' && cameraMessage) toast('摄像头已断开', cameraMessage);
          else if (cameraState === 'error' && cameraMessage) toast('摄像头未能打开', cameraMessage);
          else if (cameraState === 'off' && cameraMessage) toast('摄像头', cameraMessage);
          updateDock();
        },
        onVisionObservation(observation) {
          avatarCtl?.observeVision?.(observation);
          if (!observation) return;
          telemetry.setVision({ lastObservation: {
            event: observation.event, quality: observation.quality,
            confidence: observation.confidence, t_ms: observation.t_ms,
          } });
          if (observation.event !== lastVisionEvent || observation.quality !== lastVisionQuality) {
            lastVisionEvent = observation.event || '';
            lastVisionQuality = observation.quality || '';
            telemetry.log('vision', 'observation', {
              event: lastVisionEvent, quality: lastVisionQuality,
              confidence: observation.confidence, tMs: observation.t_ms,
            });
          }
        },
        shouldSuppressAudio: () => autoListen && !!halfState && halfState.suppressAudio,
        onMicrophoneState(ok, error) {
          if (ok) { micPermission = 'granted'; micManualOff = false; }
          else if (error) { micPermission = 'denied'; toast('麦克风未能打开', '请检查浏览器麦克风权限或设备占用，仍可继续键盘输入。'); }
          else { micManualOff = true; }
          telemetry.log('device', 'microphone', { ok: !!ok, error: error ? (error.name || 'error') : null });
          syncAudioTelemetry();
          updateDock();
        },
      });
      applyRuntimeSettings(settingsNow());
      updateDock();
      return session;
    },
    onStatus(state, message) { onStatus(state, message); },
    onSend(event) { if (event.type === 'input.text') input.value = ''; },
    onUnconfirmed(texts) { if (texts && texts.length) input.value = texts[texts.length - 1]; },
  });
  bind(connection, () => session, () => bootstrap);
  connection.open();
  window.addEventListener('pagehide', () => {
    try { devices?.dispose(); } catch (e) {}
    try { session?.dispose(); } catch (e) {}
    try { connection?.dispose?.(); } catch (e) {}
  }, { once: true });
}
