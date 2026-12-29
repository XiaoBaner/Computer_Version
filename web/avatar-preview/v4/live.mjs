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
import { createMicMode } from "./mic-mode.mjs";
import { stopAnswer } from "./turn-control.mjs";
import { createTelemetry, summarizeLatency } from "./telemetry.mjs";
import { createPlaybackTracker } from "./playback-timing.mjs";
import { dialogueCue, CUE_LABELS, speakingLevel, captionPatch, captionText, effectiveAudioState, conversationLabel, conversationMixState } from "./dialogue-motion.mjs";
import { validateContractCatalog } from "./contract-check.mjs";
import { applyRoleVoiceChoice, resolveBootstrapVoice, resolveRefreshedVoice, voiceServiceIssue } from "./voice-role.mjs";
import { computeMixTargets } from "./audio-mix.mjs";
import { createVoicePreviewController } from "./voice-preview.mjs";
import { buildDeviceMatrix } from "./device-status.mjs";
import { sanitizeContext } from "./context-whitelist.mjs";
import {
  MODE_INSTRUCTIONS, MODE_LABELS, INTERACTION_MODES, modeForInstruction,
  practiceExitInstruction, supportedModes, allModesSupported, feedbackForErrorCode,
} from "./modes.mjs";

import { bindComposer } from './composer.mjs';
import { bindLKPanel } from './live-lk-panel.mjs';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const lkPanel = bindLKPanel(document);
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
let previewActive = explicitDemo;
let previewExamplesGeneration = 0;
let bootAttempt = 0;
let liveConnection = null;
let bootUi = null;
let dialogueStatus = {
  connected: false, dialogueReady: false, label: '尚未连接真实会话',
  dialogue: null, source: 'boot', history: [],
};
class ContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
  }
}
async function loadEventsCatalog() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    let res;
    try {
      res = await fetch('/contracts/events.v1.json', { cache: 'no-store', signal: controller.signal });
    } catch (error) {
      if (error && error.name === 'AbortError') throw new ContractError('CONTRACT_TIMEOUT', '事件契约请求超时（5 秒）');
      throw new ContractError('CONTRACT_NETWORK', '无法连接真实会话服务');
    }
    if (!res.ok) throw new ContractError('CONTRACT_HTTP', '事件契约请求失败（HTTP ' + res.status + '）');
    let data;
    try {
      data = await res.json();
    } catch (error) {
      if (error && error.name === 'AbortError') throw new ContractError('CONTRACT_TIMEOUT', '事件契约请求超时（5 秒）');
      throw new ContractError('CONTRACT_STRUCTURE', '事件契约结构无效（响应不是有效 JSON）');
    }
    const checked = validateContractCatalog(data);
    if (!checked.ok) {
      const reason = checked.error || '字段不符合要求';
      if (/版本|version/i.test(reason)) throw new ContractError('CONTRACT_VERSION', '事件契约版本无效（' + reason + '）');
      throw new ContractError('CONTRACT_STRUCTURE', '事件契约结构无效（' + reason + '）');
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}
function normalizeDialogue(status) {
  const dialogue = status && status.components && status.components.dialogue;
  if (!dialogue || typeof dialogue !== 'object') return null;
  return { ...dialogue, ready: dialogue.ready === true };
}
function setDialogueCapability({ connected, status, source }) {
  const dialogue = normalizeDialogue(status);
  const ready = !!(dialogue && dialogue.ready);
  const label = !connected ? '尚未连接真实会话' : (ready ? '真实对话可用' : '当前仅能使用内置回复');
  const signature = (connected ? '1' : '0') + '|' + (ready ? '1' : '0');
  const history = (dialogueStatus.history || []).slice();
  const last = history[history.length - 1];
  if (!last || last.signature !== signature) {
    history.push({
      at: Date.now(), connected: !!connected, dialogueReady: ready,
      label, source: source || 'ready', signature,
    });
  }
  dialogueStatus = {
    connected: !!connected, dialogueReady: ready, label,
    dialogue: dialogue ? { ...dialogue } : null,
    source: source || 'ready', history,
  };
  const chip = $('capability-chip');
  const labelEl = $('dialogue-status');
  if (labelEl) labelEl.textContent = label;
  if (chip) chip.hidden = !connected || (ready && stage.dataset.ui === 'user');
  const retry = $('capability-retry');
  if (retry) retry.hidden = ready;
  try { liveUiSync?.(); } catch (e) {}
}
let liveUiSync = null;
window.__psycheDialogueStatus = () => ({
  connected: dialogueStatus.connected,
  dialogueReady: dialogueStatus.dialogueReady,
  label: dialogueStatus.label,
  source: dialogueStatus.source,
  dialogue: dialogueStatus.dialogue ? { ...dialogueStatus.dialogue } : null,
  history: dialogueStatus.history.map(({ signature, ...rest }) => ({ ...rest })),
});

const rolePop = ensureRolePopover();
wireRoleMenu();
const composer = bindComposer($('v4-input'), stage, $('composer-limit'));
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
const sceneryEntry = initSceneryEntry();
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
let currentSettingsCache = {};
function currentSettings() {
  try {
    if (window.__psycheGetSettings) {
      const s = window.__psycheGetSettings();
      if (s && typeof s === 'object') currentSettingsCache = s;
      return s || currentSettingsCache;
    }
  } catch (error) { /* fall back to last known settings */ }
  return currentSettingsCache;
}
window.__psycheAudioTargets = () => computeMixTargets(currentSettings());
window.__psycheVoicePreview = createVoicePreviewController({
  getGain: () => computeMixTargets(currentSettings()).previewGain,
  setStatus: (text) => {
    const el = document.querySelector('#voice-popover [data-preview-status]');
    if (el) el.textContent = text;
  },
});
window.__psycheApplySettings = (next) => {
  if (sceneLife) sceneLife.applySettings(next);
  if (liveSettingsHook) liveSettingsHook(next);
  try { window.__psycheVoicePreview?.setGain?.(computeMixTargets(next || currentSettings()).previewGain); } catch (error) { /* ignore */ }
};
if (sceneLife && window.__psycheGetSettings) sceneLife.applySettings(window.__psycheGetSettings());

bootV4();
async function bootV4() {
  await clockReady;
  if (explicitDemo) { enterPreview(); return; }
  const overlay = $('boot-error');
  const message = $('boot-error-msg');
  const retry = $('boot-retry');
  const showError = (error) => {
    previewActive = false;
    const code = error && error.code ? error.code : 'UNKNOWN';
    const detail = error && error.message ? error.message : '无法连接真实会话服务';
    stage.classList.add('boot-failed');
    if (overlay) { overlay.hidden = false; overlay.dataset.errorCode = code; }
    if (message) message.textContent = '暂时无法连接：' + detail + '。请检查网络后重试。';
    if (retry) { retry.disabled = false; retry.textContent = '重试'; }
    window.__psycheBootDiagnostics = { code, detail, at: Date.now() };
  };
  const clearError = () => {
    stage.classList.remove('boot-failed');
    if (overlay) overlay.hidden = true;
    if (retry) { retry.disabled = false; retry.textContent = '重试'; }
  };
  bootUi = { overlay, message, retry, showError, clearError };
  const tryLoad = async () => {
    if (previewActive) return;
    const attempt = ++bootAttempt;
    if (retry) { retry.disabled = true; retry.textContent = '正在重试…'; }
    try {
      const data = await loadEventsCatalog();
      if (attempt !== bootAttempt || previewActive) return;
      catalog = data;
      clearError();
      if (!liveStarted) { liveStarted = true; startLive(); }
    } catch (error) {
      if (attempt !== bootAttempt || previewActive) return;
      showError(error);
    }
  };
  retry?.addEventListener('click', () => {
    if (previewActive) return;
    if (liveStarted) {
      clearError();
      liveConnection?.retry?.();
      return;
    }
    tryLoad();
  });
  $('boot-demo')?.addEventListener('click', () => {
    enterPreview();
    toast('本地预览模式', '不会发送消息；示例仅在本地预览中显示。');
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
  const nativeActive = cur === 'custom' && $('avatar')?.dataset.look === 'cubism';
  const customActive = cur === 'custom' && !nativeActive;
  html += '<button type="button" id="role-native" class="role-custom' + (nativeActive ? ' active' : '') +
    '" aria-pressed="' + nativeActive + '" hidden><svg width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 10 5-10 5L2 8Z M2 12l10 5 10-5 M2 16l10 5 10-5"/></svg>' +
    '<b>Live2D 半身</b><span>' + (nativeActive ? '使用中' : '切换形象') + '</span></button>';
  html += '<button type="button" class="role-custom' + (customActive ? ' active' : '') + '" id="role-custom-open" aria-pressed="' + customActive + '">'
    + '<span class="role-custom-ico" aria-hidden="true">✦</span>'
    + '<span class="role-custom-txt"><b>' + (customActive ? '自定义形象 · 使用中' : '自定义数字人') + '</b><small>照片 · 动态立绘 · Live2D 模型 · 3D 捏脸 · 不限音色</small></span>'
    + '<span class="role-custom-go">打开 ›</span></button>';
  rolePop.innerHTML = html;
  const native = rolePop.querySelector('#role-native');
  const current = () => !rolePop.hidden && native?.isConnected;
  if (native && window.__psycheSelectCubism) {
    import('./cubism-portrait.mjs').then(adapter => adapter.hasCubismAssets())
      .then(ok => { if (ok && current()) native.hidden = false; }).catch(() => {});
    native.addEventListener('click', async () => {
      native.disabled = true;
      native.setAttribute('aria-busy','true');
      const label = native.querySelector('span');
      label.textContent = '载入中…';
      try {
        if (await window.__psycheSelectCubism(current)) {
          closeRolePopover(true);
        } else if (current()) {
          label.textContent = '重试';
          toast('形象未切换', $('look-status')?.textContent || '请稍后重试。');
        }
      } finally {
        native.disabled = false;
        native.removeAttribute('aria-busy');
      }
    });
  }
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
  const extra = catalog
    ? (list.length ? ' · 可用音色：' + list.map((x) => x[1]).join(' / ')
      : ' · ' + r.name + '的音色暂不可用，不会用其它声音代替')
    : ' · 音色：' + r.tag;
  toast('已切换角色：' + r.name, r.tag + extra);
}
window.__psycheOpenRole = () => {
  if (rolePop.hidden) toggleRolePopover(); else renderRolePopover();
};
window.__psycheRenderRolePopover = () => { if (!rolePop.hidden) renderRolePopover(); };
window.__psycheCloseRolePopover = () => closeRolePopover(true);
function closeRolePopover(restore = true) {
  if (rolePop.hidden) return;
  const trigger = rolePop.__trigger || null;
  const hadFocus = rolePop.contains(document.activeElement);
  rolePop.hidden = true;
  try { window.__psycheLayerClosed?.(rolePop); } catch (e) {}
  rolePop.__trigger = null;
  if (restore && hadFocus && trigger && typeof trigger.focus === 'function') {
    try { trigger.focus({ preventScroll: true }); } catch (e) {}
  }
}
function toggleRolePopover() {
  const show = rolePop.hidden;
  if (!show) { closeRolePopover(true); return; }
  rolePop.__trigger = document.activeElement;
  document.querySelectorAll('#stage > .popover').forEach((p) => { if (p !== rolePop && p.hidden === false) p.hidden = true; });
  rolePop.hidden = false;
  try { window.__psycheLayerOpened?.(rolePop); } catch (e) {}
  renderRolePopover();
  if (!rolePop.hasAttribute('tabindex')) rolePop.setAttribute('tabindex', '-1');
  try { rolePop.focus({ preventScroll: true }); } catch (e) {}
}
function wireRoleMenu() {
  const item = $('menu-role');
  if (!item) return;
  item.addEventListener('click', (e) => { e.stopPropagation(); try { item.focus({ preventScroll: true }); } catch (err) {} toggleRolePopover(); });
  item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleRolePopover(); } });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest || (!e.target.closest('#role-popover') && !e.target.closest('#menu-role'))) closeRolePopover(false);
  });
  document.addEventListener("keydown", (e) => { if (e.key === 'Escape') closeRolePopover(true); });
}

// ------------------------------------------------------------------ demo (static) mode
function wireDemoDock() {
  const form = $('dock'); const input = $('v4-input');
  if (!form || !input) return;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (previewActive || stage.classList.contains('preview-mode')) {
      toast('本地预览，不会发送消息', '示例仅在本地预览中显示；返回真实对话后才会连接会话。');
      return;
    }
    if (stage.classList.contains('live')) return;
    const text = input.value.trim();
    if (!text) return;
    toast('尚未连接', '连接完成后再发送，输入内容已保留。');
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
  previewActive = true;
  stage.classList.add('preview-mode');
  stage.classList.remove('live');
  const banner = $('preview-banner'); if (banner) banner.hidden = false;
  const examples = $('preview-examples'); if (examples) examples.hidden = false;
  const input = $('v4-input');
  if (input) { input.disabled = false; input.placeholder = '本地预览，不会发送消息…'; }
  const send = $('v4-send'); if (send) send.disabled = false;
  const capability = $('capability-chip'); if (capability) capability.hidden = true;
  const speak = $('v4-speak'), label = $('v4-speak-label');
  if (label) label.textContent = '语音不可用';
  if (speak) speak.disabled = true;
  const rp = $('role-popover'); if (rp) rp.dataset.mode = 'demo';
}
function loadPreviewExamples() {
  const examples = $('preview-examples');
  const list = $('preview-example-list');
  if (!examples || !list) return;
  examples.hidden = false;
  const generation = ++previewExamplesGeneration;
  list.innerHTML = '<li>正在载入本地示例…</li>';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  fetch('/contracts/examples.v1.json', { cache: 'no-store', signal: controller.signal })
    .then((res) => {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then((data) => {
      if (generation !== previewExamplesGeneration) return;
      const items = Array.isArray(data) ? data.slice(0, 8) : [];
      const nodes = items.map((item) => {
        const li = document.createElement('li');
        li.textContent = (item && typeof item.title === 'string' && item.title)
          || (item && typeof item.id === 'string' && item.id) || '本地示例';
        if (item && typeof item.id === 'string') li.dataset.exampleId = item.id;
        return li;
      });
      if (!nodes.length) {
        const li = document.createElement('li');
        li.textContent = '暂无本地示例';
        nodes.push(li);
      }
      list.replaceChildren(...nodes);
    })
    .catch(() => {
      if (generation !== previewExamplesGeneration) return;
      list.innerHTML = '<li>示例暂不可用</li>';
    })
    .finally(() => clearTimeout(timer));
}
function enterPreview() {
  bootAttempt += 1;
  previewActive = true;
  stage.classList.remove('live', 'boot-failed');
  stage.classList.add('preview-mode');
  if (bootUi) bootUi.clearError();
  try { liveConnection?.dispose?.(); } catch (e) {}
  liveConnection = null;
  liveStarted = false;
  const brand = $('brand-status'), brandDot = document.querySelector('#brand-pill .dot');
  if (brand) brand.textContent = '本地预览 · 不会发送';
  if (brandDot) brandDot.className = 'dot off';
  const stateText = $('state-text');
  if (stateText) stateText.textContent = '本地预览';
  demoMode();
  loadPreviewExamples();
}

// ------------------------------------------------------------------ live mode
function startLive() {
  const brand = $('brand-status'), brandDot = document.querySelector('#brand-pill .dot');
  const stateText = $('state-text'), stateDot = document.querySelector('#state-chip .dot'), stateChip = $('state-chip');
  const flowPrev = $('flow-prev'), flowCurrent = $('flow-current'), flowBar = $('flow-bar'), flowMeta = $('flow-meta'), flowNext = $('flow-next');
  const flowPerson = document.createElement('span');
  flowPerson.id = 'flow-person';
  flowMeta.after(flowPerson);
  const indicators = [$('flow')?.querySelector('.wv'), stateChip?.querySelector('.wave')].filter(Boolean);
  let lastCaption = null, lastLevel = -1, emphasizedLine = -1, heldPosition = false;
  function showLevel(level) {
    if (level === lastLevel) return;
    lastLevel = level;
    for (const indicator of indicators) indicator.style.setProperty('--aperture', String(level));
  }
  function showCue(cue, level = 0) {
    if (stage.dataset.dialogue !== cue) stage.dataset.dialogue = cue;
    showLevel(cue === 'speaking' ? level : 0);
  }
  const form = $('dock'), input = $('v4-input'), sendBtn = $('v4-send');
  const micBtn = $('v4-mic'), micLabel = $('v4-mic-label'), camBtn = $('v4-cam'), camLabel = $('v4-cam-label');
  const speakBtn = $('v4-speak'), speakLabel = $('v4-speak-label'), interruptBtn = $('v4-interrupt');
  const profileWin = $('profile-window');
  const endItem = $('menu-end');
  const newChatBtn = $('v4-new-chat'), draftStatus = $('draft-status');
  const unsentPanel = $('unsent-panel'), unsentList = $('unsent-list'), unsentMerge = $('unsent-merge');
  const modeTrigger = $('menu-mode');
  const modeBar = $('mode-bar'), modeNote = $('mode-note'), modeStatus = $('mode-status');
  const modePopover = $('mode-popover'), replyFeedback = $('reply-feedback'), srStatus = $('sr-status'), stateLive = $('state-live');
  let session = null, devices = null, bootstrap = null, connection = null, memoryView = null, memoryBound = false;
  let archiveView = null, archiveBound = false;
  const pendingMemoryEvents = [];
  let connected = false, everConnected = false, speechOn = false, ttsOn = false, voiceId = null, currentView = null, lastError = '';
  let greeting = false, asrFinal = false, ended = false, ending = false;
  let autoListen = false, micPermission = 'unknown', forceListen = false, micManualOff = false, halfState = null;
  let micMode = createMicMode();
  // B027: editor revision / composition / unsent recovery / end session lifecycle.
  let editorRevision = 0, composing = false, draftUnsent = false;
  const unsentItems = [];
  let unsentSeq = 0, mergeTargetId = null;
  let endToken = 0, letterTimer = null, asrFinalTimer = null, errorTimer = null;
  let mountGeneration = 0;
  const seenReplyKeys = new Set();
  const greetingTurns = new Set();
  let cameraState = 'off', cameraMessage = '';
  let clockNow = () => performance.now();
  let pendingSubmitAt = null;
  let lastPlaybackKey = null;
  const playbackTracker = createPlaybackTracker(telemetry);
  let lastNotice = '';
  let appliedCameraSetting = null;
  let cameraSettingInitialized = false;
  let lastVisionEvent = '', lastVisionQuality = '';
  const shownLines = new Set();
  const loggedTurns = new Set();
  const conversation = [];
  const seenInputs = new Set();
  window.__psycheConversation = () => conversation.slice();
  // B028: interaction modes, local failure feedback, screen-reader status,
  // and per-session records of finished sessions (so late close results never
  // bleed into a newer session).
  let activeMode = null, pendingMode = null, modePreviewMode = null, modeDraft = null;
  let lastSrText = '', lastStateAnnounced = '', lastStateLiveText = '';
  // B029: per-turn role snapshot (03.4), saved voice preference state, and
  // server-rejection rollback.  None of this writes background/long-term prefs.
  const turnRoleSnapshots = new Map();
  const pendingTurnRoles = [];
  const lastGoodByRole = new Map();
  let pendingVoiceAttempt = null;
  let staleVoiceNotice = null;
  let voiceRejectNotice = null;
  let appliedRoleId = null;
  const endedSessions = new Map();
  window.__psycheEndedSessions = () => Array.from(endedSessions.values()).map((record) => ({ ...record }));
  function announce(text) {
    const value = String(text || '').trim();
    if (!value || !srStatus || value === lastSrText) return;
    lastSrText = value;
    srStatus.textContent = value;
  }
  function announceState(text) {
    const value = String(text || '').trim();
    if (!value || !stateLive || value === lastStateLiveText) return;
    lastStateLiveText = value;
    stateLive.textContent = value;
  }
  function updateReplyFeedback() {
    if (!replyFeedback) return;
    const phrase = ended ? '' : (feedbackForErrorCode(lastError) || feedbackForErrorCode(currentView && currentView.noticeCode));
    if (phrase) {
      replyFeedback.textContent = phrase;
      replyFeedback.hidden = false;
    } else {
      replyFeedback.textContent = '';
      replyFeedback.hidden = true;
    }
  }
  function hideModeBar() {
    if (!modeBar || modeBar.hidden) return;
    modeBar.hidden = true;
    window.__psycheLayerClosed?.(modeBar);
  }
  // Older servers accept ordinary messages without advertising native modes.
  // Keep their mode buttons disabled and preview these as plain text only.
  const canSuggest = () => !ended && connected && dialogueStatus.dialogueReady;
  function updateModesUI() {
    const available = !ended && allModesSupported(dialogueStatus.dialogue, connected);
    if (modeTrigger) {
      modeTrigger.hidden = !canSuggest();
      modeTrigger.querySelector('span').textContent = available ? '模式' : '聊法';
      if (modeTrigger.hidden) hideModeBar();
    }
    if (modeNote) modeNote.hidden = true;
    if (modeStatus) modeStatus.hidden = !available;
    if (modeBar) {
      modeBar.querySelector('.mode-label').textContent = available ? '对话模式' : '选择一句开场白';
      for (const suggestion of modeBar.querySelectorAll('[data-suggestion]')) suggestion.hidden = available;
    }
    if (modeBar) {
      for (const btn of Array.from(modeBar.querySelectorAll('[data-mode]'))) {
        const mode = btn.dataset.mode;
        btn.hidden = !available;
        btn.disabled = !available;
        btn.setAttribute('aria-disabled', String(!available));
        btn.setAttribute('aria-pressed', String(activeMode === mode));
        btn.classList.toggle('active', activeMode === mode);
      }
    }
    if (modeStatus) {
      let text = '普通聊天';
      if (pendingMode) text = '正在确认模式：' + (MODE_LABELS[pendingMode.mode] || '');
      else if (activeMode) text = '当前模式：' + (MODE_LABELS[activeMode] || '');
      modeStatus.textContent = text;
    }
    window.__psycheModes = () => ({
      active: activeMode,
      pending: pendingMode ? pendingMode.mode : null,
      supported: supportedModes(dialogueStatus.dialogue),
      available,
      connected: !!connected,
    });
  }
  // --- B029 role/voice snapshots and preference resolution (03.4 / 01.5) ---
  function roleNameOf(roleId) {
    if (roleId === 'custom' && $('avatar')?.dataset.look === 'cubism') return 'Live2D';
    const roles = window.__psycheRoles || {};
    if (roleId && roles[roleId] && roles[roleId].name) return roles[roleId].name;
    if (!roleId && typeof window.__psycheRoleName === 'function') return window.__psycheRoleName();
    return '助手';
  }
  function snapshotRole() {
    const roleId = typeof window.__psycheRole === 'function' ? window.__psycheRole() : 'psyche';
    return { roleId, roleName: roleNameOf(roleId), voiceId: voiceId || null };
  }
  function rememberSubmittedRole() {
    pendingTurnRoles.push(snapshotRole());
  }
  function ensureTurnRole(turnId, fallbackNow) {
    if (!turnId) return null;
    if (!turnRoleSnapshots.has(turnId)) {
      const snap = pendingTurnRoles.shift() || snapshotRole();
      turnRoleSnapshots.set(turnId, snap);
    }
    return turnRoleSnapshots.get(turnId);
  }
  function resetRoleSnapshots() {
    turnRoleSnapshots.clear();
    pendingTurnRoles.length = 0;
    lastGoodByRole.clear();
    pendingVoiceAttempt = null;
    staleVoiceNotice = null;
    voiceRejectNotice = null;
    appliedRoleId = null;
  }
  function savedVoiceFor(roleId) {
    const s = settingsNow();
    return s && s.voice && typeof s.voice === 'object' ? s.voice[roleId] : null;
  }
  function roleGroupFor(roleId) {
    const roles = window.__psycheRoles || {};
    if (roles[roleId] && roles[roleId].voices) return roles[roleId].voices;
    return window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
  }
  function noteGoodVoice(roleId, nextVoiceId, nextSpeechOn) {
    if (!roleId) return;
    lastGoodByRole.set(roleId, { voiceId: nextVoiceId || null, speechOn: !!nextSpeechOn });
  }
  async function refreshVoiceManifest() {
    const conn = connection;
    if (!conn || typeof conn.refreshBootstrap !== 'function') return null;
    const data = await conn.refreshBootstrap();
    if (!data || ended || conn !== connection || !bootstrap || bootstrap.session_id !== data.session_id) return null;
    // Resolve after the await: the user may have changed roles or explicitly
    // chosen another voice while the probe was running.
    const roleId = window.__psycheRole?.() || 'psyche';
    const next = resolveRefreshedVoice({
      data, roleId, group: roleGroupFor(roleId), currentVoice: voiceId, speechOn,
      savedVoice: savedVoiceFor(roleId),
      staleVoice: staleVoiceNotice?.roleId === roleId ? staleVoiceNotice.voice : null,
      rejected: voiceRejectNotice?.roleId === roleId,
    });
    bootstrap = { ...bootstrap, ...data, features: { ...bootstrap.features, ...data.features } };
    window.__psycheReadiness = bootstrap.readiness || window.__psycheReadiness;
    window.__psycheBootFeatures = { ...bootstrap.features };
    ttsOn = bootstrap.features.tts;
    voiceId = next.voiceId;
    speechOn = next.speechOn;
    staleVoiceNotice = next.staleVoice ? { roleId, voice: next.staleVoice } : null;
    session?.syncVoiceState?.({ voiceId, audioOutput: speechOn });
    noteGoodVoice(roleId, voiceId, speechOn);
    updateDock();
    window.__psycheRenderVoicePopover?.();
    window.__psycheRenderRolePopover?.();
    return data;
  }
  function handleVoiceRejection(event) {
    const attempt = pendingVoiceAttempt;
    pendingVoiceAttempt = null;
    const roleId = (attempt && attempt.roleId)
      || (typeof window.__psycheRole === 'function' ? window.__psycheRole() : 'psyche');
    const previous = (attempt && attempt.previousGood) || lastGoodByRole.get(roleId) || {
      voiceId: null, speechOn: false,
    };
    // Restore the saved preference that was optimistically written by the
    // click handler; a rejected value must never stay persisted as effective.
    if (attempt && attempt.savedSnapshot && typeof window.__psycheRestoreVoicePreference === 'function') {
      window.__psycheRestoreVoicePreference(roleId, attempt.savedSnapshot.had, attempt.savedSnapshot.value);
    }
    const sameRole = (typeof window.__psycheRole === 'function' ? window.__psycheRole() : 'psyche') === roleId;
    if (sameRole) {
      const group = roleGroupFor(roleId);
      const list = window.__psycheLiveVoices ? window.__psycheLiveVoices.list(roleId, group) : [];
      const restoredVoice = previous.voiceId && list.some((v) => v[0] === previous.voiceId)
        ? previous.voiceId : null;
      voiceId = restoredVoice;
      speechOn = restoredVoice ? !!previous.speechOn : false;
      try { session?.syncVoiceState?.({ voiceId, audioOutput: speechOn }); } catch (e) {}
      noteGoodVoice(roleId, voiceId, speechOn);
      staleVoiceNotice = null;
    }
    const fallbackText = !sameRole ? !previous.voiceId : !voiceId;
    const message = String(event.message || '').trim();
    const note = message + (fallbackText
      ? ' 已退回文字回复并刷新可用音色。'
      : ' 已恢复上次可用的角色与音色，并刷新了可用音色。');
    voiceRejectNotice = { roleId, code: event.code || '', message, note, fallbackText, at: Date.now() };
    toast(fallbackText ? '音色未生效 · 已退回文字' : '音色未生效 · 已恢复上次配置', note);
    updateDock();
    if (currentView) renderFlow(currentView);
    if (typeof window.__psycheRenderVoicePopover === 'function') window.__psycheRenderVoicePopover();
    if (typeof window.__psycheRenderRolePopover === 'function') window.__psycheRenderRolePopover();
    // Refresh the deployed-voice manifest once; never auto-retry the rejected
    // combination.  If the previously used voice also disappeared, fall back
    // explicitly to text without overwriting the saved preference.
    refreshVoiceManifest().catch(() => {});
  }
  function snapshotEditorDraft() {
    modeDraft = {
      revision: editorRevision,
      value: input ? input.value : '',
      selectionStart: input ? input.selectionStart : null,
      selectionEnd: input ? input.selectionEnd : null,
      scrollLeft: input ? input.scrollLeft : 0,
      scrollTop: input ? input.scrollTop : 0,
    };
  }
  function restoreEditorDraft() {
    if (!modeDraft || !input) { modeDraft = null; return; }
    const draft = modeDraft;
    modeDraft = null;
    if (composing || draft.revision !== editorRevision) return;
    if (input.value !== draft.value) {
      input.value = draft.value;
      composer.sync();
      editorRevision += 1;
    }
    try {
      input.focus();
      if (draft.selectionStart != null && draft.selectionEnd != null) input.setSelectionRange(draft.selectionStart, draft.selectionEnd);
      input.scrollLeft = draft.scrollLeft || 0;
      input.scrollTop = draft.scrollTop || 0;
    } catch (e) {}
  }
  function closeModePopover(restoreDraft) {
    modePreviewMode = null;
    if (modePopover) { modePopover.hidden = true; try { window.__psycheLayerClosed?.(modePopover); } catch (e) {} }
    if (restoreDraft) restoreEditorDraft(); else modeDraft = null;
  }
  window.__psycheCloseModePopover = () => closeModePopover(true);
  function openModePreview(mode, asText = false) {
    if (ended) return;
    if (asText ? !canSuggest() : !allModesSupported(dialogueStatus.dialogue, connected)) {
      updateModesUI();
      toast('模式快捷方式不可用', '当前会话暂不支持切换模式，仍可直接输入文字。');
      return;
    }
    if (!MODE_INSTRUCTIONS[mode]) return;
    if (!modePreviewMode) snapshotEditorDraft();
    modePreviewMode = { mode, asText };
    hideModeBar();
    if (!modePopover) return;
    document.querySelectorAll('#stage > .popover').forEach((p) => { if (p !== modePopover) p.hidden = true; });
    const title = $('mode-title'), instr = $('mode-instruction');
    if (title) title.textContent = (asText ? '发送消息 · ' : '切换对话模式 · ') + (MODE_LABELS[mode] || '');
    $('mode-confirm').textContent = asText ? '发送' : '发送这条指令';
    if (instr) instr.textContent = MODE_INSTRUCTIONS[mode];
    modePopover.hidden = false;
    try { window.__psycheLayerOpened?.(modePopover); } catch (e) {}
  }
  function confirmModePreview() {
    if (!modePreviewMode) return;
    const { mode, asText } = modePreviewMode;
    if (ended || !connected || !connection || (asText ? !canSuggest() : !allModesSupported(dialogueStatus.dialogue, connected))) {
      closeModePopover(true);
      updateModesUI();
      return;
    }
    const instruction = MODE_INSTRUCTIONS[mode];
    const context = sceneContextNow();
    pendingSubmitAt = Date.now();
    telemetry.log('input', 'mode', { mode, chars: instruction.length, scene: context.scene_id || null });
    let ok = false;
    try { ok = connection.submit(instruction, context); } catch (error) { ok = false; }
    if (ok !== true) {
      pendingSubmitAt = null;
      toast('模式指令发送失败', '连接暂不可用，请稍后重试。');
      closeModePopover(true);
      return;
    }
    pendingMode = asText ? null : { mode, instruction };
    closeModePopover(false);
    lastSrText = '';
    updateModesUI();
  }
  liveUiSync = updateModesUI;

  // --- B027 helpers: end label, draft status, unsent recovery ---------------
  function setEndLabel(label) {
    if (!endItem) return;
    endItem.setAttribute('aria-label', label);
    const svg = endItem.querySelector('svg');
    const existing = Array.from(endItem.childNodes).find((node) => node.nodeType === Node.TEXT_NODE);
    if (existing) {
      existing.nodeValue = label;
      return;
    }
    endItem.append(document.createTextNode(label));
    void svg;
  }
  function setDraftStatus(text) {
    const msg = String(text || '');
    draftUnsent = !!msg;
    if (draftStatus) {
      draftStatus.textContent = msg || '未发送';
      draftStatus.hidden = !msg;
    }
    if (input) {
      if (msg) input.dataset.unsent = 'true';
      else delete input.dataset.unsent;
    }
  }
  function markUnsent(reason) {
    setDraftStatus(reason ? '未发送 · ' + reason : '未发送');
  }
  function hideMerge() {
    mergeTargetId = null;
    if (unsentMerge) unsentMerge.hidden = true;
  }
  function renderUnsent() {
    if (!unsentList || !unsentPanel) return;
    const nodes = unsentItems.map((item) => {
      const li = document.createElement('li');
      li.dataset.unsentId = item.id;
      const text = document.createElement('span');
      text.className = 'unsent-text';
      text.textContent = item.text;
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.dataset.unsentRestore = '';
      restore.textContent = '恢复到输入框';
      restore.addEventListener('click', () => requestRestore(item.id));
      const discard = document.createElement('button');
      discard.type = 'button';
      discard.dataset.unsentDiscard = '';
      discard.textContent = '丢弃';
      discard.addEventListener('click', () => discardUnsent(item.id));
      li.append(text, restore, discard);
      return li;
    });
    unsentList.replaceChildren(...nodes);
    unsentPanel.hidden = unsentItems.length === 0;
    if (!unsentItems.length || (mergeTargetId && !unsentItems.some((x) => x.id === mergeTargetId))) hideMerge();
  }
  function showUnsent(texts) {
    for (const raw of (texts || [])) {
      if (typeof raw !== 'string') continue;
      const text = raw.trim();
      if (!text) continue;
      unsentItems.push({ id: 'u' + (++unsentSeq), text });
    }
    renderUnsent();
  }
  function writeEditorValue(value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function setEditorCaretToEnd() {
    try {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    } catch (e) {}
  }
  function removeUnsentItem(id) {
    const index = unsentItems.findIndex((x) => x.id === id);
    if (index < 0) return null;
    return unsentItems.splice(index, 1)[0];
  }
  function restoreItem(id) {
    const item = removeUnsentItem(id);
    if (!item) return;
    hideMerge();
    writeEditorValue(item.text);
    setEditorCaretToEnd();
    setDraftStatus('');
    renderUnsent();
  }
  function requestRestore(id) {
    if (!unsentItems.some((x) => x.id === id)) return;
    if (String(input.value || '').trim()) {
      mergeTargetId = id;
      if (unsentMerge) unsentMerge.hidden = false;
      return;
    }
    restoreItem(id);
  }
  function confirmMerge() {
    const item = unsentItems.find((x) => x.id === mergeTargetId);
    if (!item) { hideMerge(); return; }
    const existing = String(input.value || '');
    const merged = existing.trim() ? existing.replace(/\s+$/, '') + ' ' + item.text : item.text;
    hideMerge();
    removeUnsentItem(item.id);
    writeEditorValue(merged);
    setEditorCaretToEnd();
    setDraftStatus('');
    renderUnsent();
  }
  function discardUnsent(id) {
    const item = removeUnsentItem(id);
    if (!item) return;
    if (mergeTargetId === id) hideMerge();
    renderUnsent();
  }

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
      else if (event.state === 'interrupted') { rec.interruptedAt = at; finishTurn(rec); playbackTracker.close(tid); }
      else if (event.state === 'closing') { rec.closingAt = at; playbackTracker.close(tid); }
      else if (event.state === 'ready') { finishTurn(rec); playbackTracker.close(tid); }
    } else if (event.type === 'reply.delta') {
      if (event.text && rec.firstDeltaAt == null) rec.firstDeltaAt = at;
    } else if (event.type === 'reply.text') {
      if (rec.firstTextAt == null) rec.firstTextAt = at;
      rec.sentences = (rec.sentences || 0) + 1;
    } else if (event.type === 'reply.audio') {
      // 首包也走只写一次的时间线：第二轮开始后旧轮迟到的首包只记原因。
      playbackTracker.firstPacket(tid, at);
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

  stage.classList.remove('preview-mode');
  stage.classList.add('live');
  if (brand) brand.textContent = '连接中…';
  if (brandDot) brandDot.className = 'dot warn';
  if (stateText) stateText.textContent = '连接中';
  if (input) input.placeholder = '正在连接，可以先打字…';

  let capabilityProbe = 0;
  let capabilityTimer = null;
  function stopCapabilityPoll() {
    if (capabilityTimer) { clearInterval(capabilityTimer); capabilityTimer = null; }
  }
  async function refreshDialogueCapability(source) {
    if (!connected || ended) return;
    const probe = ++capabilityProbe;
    try {
      const res = await fetch('/ready', { cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await res.json();
      if (probe !== capabilityProbe || !connected || ended) return;
      setDialogueCapability({ connected: true, status: data, source: source || 'ready' });
      if (dialogueStatus.dialogueReady) stopCapabilityPoll();
      const tts = data?.components?.tts;
      if (typeof tts?.ready === 'boolean' && tts.ready !== ttsOn) await refreshVoiceManifest();
    } catch (e) { /* keep the last confirmed capability */ }
  }
  function startCapabilityPoll() {
    stopCapabilityPoll();
    capabilityTimer = setInterval(() => {
      if (!connected || ended || dialogueStatus.dialogueReady) return;
      refreshDialogueCapability('poll');
    }, 700);
  }
  $('capability-retry')?.addEventListener('click', () => {
    if (connected) refreshDialogueCapability('manual');
  });

  // --- memory manager is hosted inside the glass profile window ---
  function ensureMemoryHost() {
    const host = $('profile-memory');
    if (!host) return null;
    if (!host.dataset.skeleton) {
      host.dataset.skeleton = '1';
      host.innerHTML = '<h4>记忆与待确认事项</h4><p id="memory-status" class="hint" role="status"></p><button type="button" id="memory-retry" hidden>重试</button><ul id="memories"></ul><form id="draft" hidden><input id="draft-text" maxlength="300" required><button type="submit">确认保存</button><button id="discard" type="button">丢弃</button></form>';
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
      for (const pending of pendingMemoryEvents) memoryView.apply(pending);
      memoryView.refresh();
    } catch (e) { memoryBound = false; const s = $('memory-status'); if (s) s.textContent = '记忆暂不可用，可重试。'; const r = $('memory-retry'); if (r) r.hidden = false; }
  }
  function dispatchMemory(event) {
    // The profile window may not be rendered yet: keep the event so opening it
    // later still shows the pending draft or located revoke record.
    pendingMemoryEvents.push(event);
    if (pendingMemoryEvents.length > 32) pendingMemoryEvents.shift();
    memoryView?.apply(event);
    if (event.type === 'memory.propose') toast('有一条待确认的记忆', '打开「我的档案」确认保存或丢弃。');
    else if (event.type === 'memory.revoke') toast('这条记录还没删除', '请打开「我的档案」在这条记录上确认。');
  }
  // --- conversation archive manager shares the profile window ---
  function ensureArchiveHost() {
    const host = $('profile-archives');
    if (!host) return null;
    const features = (bootstrap && bootstrap.features) || {};
    if (!archiveBound && (features.archive_close || features.archive_consent)) attachArchives(host);
    return host;
  }
  async function attachArchives(host) {
    if (archiveBound) return;
    archiveBound = true;
    try {
      const { bindArchives } = await import('/static/archives.js');
      if (!host || !host.isConnected) { archiveBound = false; return; }
      archiveView = bindArchives(host);
      archiveView.refresh();
    } catch (e) {
      archiveBound = false;
      const s = $('archive-status');
      if (s) s.textContent = '归档接口不可用。';
    }
  }
  new MutationObserver(() => { ensureMemoryHost(); ensureArchiveHost(); }).observe(profileWin, { childList: true, subtree: true });
  new MutationObserver(() => {
    if (profileWin && !profileWin.hidden) {
      ensureArchiveHost();
      archiveView?.refresh?.();
    }
  }).observe(profileWin, { attributes: true, attributeFilter: ['hidden'] });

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
    issue() { return voiceServiceIssue(bootstrap?.readiness?.components?.tts); },
    needsRefresh() {
      const status = bootstrap?.readiness?.components?.tts;
      if (!connected || ended || !status || status.reason === 'cloud_billing_restricted') return false;
      return Date.now() / 1000 - status.probed_at >= (status.ready ? 300 : 5);
    },
    refresh: refreshVoiceManifest,
    preference() {
      if (!bootstrap || !window.__psycheRole) return { ready: false, unavailable: false, staleVoice: null };
      const roleId = window.__psycheRole();
      return {
        ready: true,
        unavailable: !!(staleVoiceNotice && staleVoiceNotice.roleId === roleId),
        staleVoice: staleVoiceNotice && staleVoiceNotice.roleId === roleId ? staleVoiceNotice.voice : null,
      };
    },
    rejection() {
      if (!voiceRejectNotice || !window.__psycheRole) return null;
      return window.__psycheRole() === voiceRejectNotice.roleId ? { ...voiceRejectNotice } : null;
    },
    select(id) {
      const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
      const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
      if (!window.__psycheLiveVoices.list(roleId, group).some((x) => x[0] === id)) return false;
      const active = !!(session && session.getActiveTurn && session.getActiveTurn());
      const previousGood = lastGoodByRole.get(roleId) || { voiceId: voiceId || null, speechOn: !!speechOn };
      const savedNow = savedVoiceFor(roleId);
      pendingVoiceAttempt = {
        roleId,
        voice: id,
        previousGood: { ...previousGood },
        savedSnapshot: { had: savedNow !== null && savedNow !== undefined, value: savedNow },
      };
      if (active && id !== voiceId) toast('下一轮生效', '当前这一轮仍使用原来的音色，下一轮开始切换。');
      staleVoiceNotice = null;
      voiceRejectNotice = null;
      voiceId = id;
      noteGoodVoice(roleId, id, speechOn);
      if (session) session.setVoiceId(id);
      updateDock();
      if (typeof window.__psycheRenderVoicePopover === 'function') window.__psycheRenderVoicePopover();
      return true;
    },
    async setRole(roleId, group) {
      // applyRole() is re-entered when the avatar look sync fires for the same
      // role; one explicit role change must produce exactly one ready frame.
      if (roleId === appliedRoleId) {
        const cachedList = window.__psycheLiveVoices.list(roleId, roleGroupFor(roleId));
        const stale = staleVoiceNotice && staleVoiceNotice.roleId === roleId;
        return {
          voiceId, audioOutput: speechOn, speechOn, voiceCount: cachedList.length,
          voices: cachedList, unavailable: !!stale,
          staleVoice: stale ? staleVoiceNotice.voice : null,
        };
      }
      appliedRoleId = roleId;
      const saved = savedVoiceFor(roleId);
      const out = await applyRoleVoiceChoice({
        roleId, group,
        voices: (bootstrap && bootstrap.voices) || [],
        roleVoices: (bootstrap && bootstrap.role_voices) || {},
        currentVoice: voiceId,
        speechOn,
        session,
        savedVoice: saved,
        notify: (title, body) => {
          if (title === '该角色暂无已部署音色') {
            const rname = roleNameOf(roleId);
            toast(rname + '的音色暂不可用', '当前字幕保留，音色恢复后可重新开启播报。');
          } else if (title === '上次的音色暂不可用') {
            staleVoiceNotice = { roleId, voice: saved };
            voiceRejectNotice = null;
            toast(title, (body || '') + ' 已关闭语音播报，请重新选择音色；仍可继续文字聊天。');
          } else {
            toast(title, body);
          }
        },
        activeTurn: !!(session && session.getActiveTurn && session.getActiveTurn()),
      });
      pendingVoiceAttempt = null;
      voiceId = out.voiceId;
      speechOn = out.speechOn;
      if (out.unavailable) {
        staleVoiceNotice = { roleId, voice: out.staleVoice || saved };
      } else {
        staleVoiceNotice = null;
      }
      if (out.voiceId) voiceRejectNotice = null;
      noteGoodVoice(roleId, out.voiceId, out.speechOn);
      updateDock();
      if (typeof window.__psycheRenderVoicePopover === 'function') window.__psycheRenderVoicePopover();
      return out;
    }
  };
  window.__psycheOnRole = (id, role, opts) => {
    // setRole() already emits the single atomic session.ready for the new role.
    Promise.resolve(window.__psycheLiveVoices.setRole(id, role.voices)).catch(() => {});
    if (avatarCtl) avatarCtl.onRole(id, role, opts);
    if (currentView) renderFlow(currentView);
  };

  function settingsNow() {
    try { return window.__psycheGetSettings ? window.__psycheGetSettings() : {}; } catch (e) { return {}; }
  }
  function applyMicState(s) {
    autoListen = s.autoListen;
    micManualOff = s.manualOff;
    micPermission = s.permission;
    forceListen = s.forceListen;
  }
  // 只计算半双工决策与标签，绝不 dispatch change / 申请权限（01.2.1）。
  function updateHalfDuplex() {
    const mic = $('microphone'), micOpt = $('microphone-option');
    const asrAvailable = !!(bootstrap && bootstrap.features && bootstrap.features.asr && micOpt && !micOpt.hidden);
    if (!autoListen) {
      halfState = decideHalfDuplex({ mode: 'manual', asrAvailable, connected, micOn: !!(mic && mic.checked) });
      if (micLabel) micLabel.textContent = asrAvailable ? halfState.label : '麦克风不可用';
      const on = !!(mic && mic.checked);
      if (micBtn) { micBtn.classList.toggle('on', on); micBtn.classList.toggle('off', !on); }
      return halfState;
    }
    if (!connected && forceListen) {
      forceListen = false;
      applyMicState(micMode.setForceListen(false));
    }
    if (forceListen && currentView && shouldReleaseInterrupt(effectiveAudioState(currentView), connected)) {
      forceListen = false;
      applyMicState(micMode.setForceListen(false));
    }
    halfState = decideHalfDuplex({
      mode: 'auto', asrAvailable, permission: micPermission, connected,
      turnState: effectiveAudioState(currentView), speechOn,
      micOn: !!(mic && mic.checked), forceListen,
    });
    if (micLabel) micLabel.textContent = asrAvailable ? halfState.label : '麦克风不可用';
    const on = !!(mic && mic.checked);
    if (micBtn) { micBtn.classList.toggle('on', on); micBtn.classList.toggle('off', !on); }
    return halfState;
  }
  // 由事件入口（状态变化、用户操作）调用：自动监听需要开麦时走统一状态更新
  // 函数，而不是在渲染函数里派发 change 或申请权限。
  function syncAutoMic() {
    const mic = $('microphone'), micOpt = $('microphone-option');
    if (!mic || !micOpt || micOpt.hidden || !devices) return;
    const asrAvailable = !!(bootstrap && bootstrap.features && bootstrap.features.asr);
    if (!autoListen || !asrAvailable) return;
    if (micPermission === 'denied') {
      if (mic.checked) devices.disableMicrophone?.('auto');
      return;
    }
    if (!halfState) updateHalfDuplex();
    if (halfState && halfState.wantMic && !mic.checked && micMode.shouldAutoEnable({
      asrAvailable, connected, wantMic: halfState.wantMic, micOn: mic.checked,
    })) {
      devices.enableMicrophone?.('auto');
    }
  }
  function applyRuntimeSettings(s) {
    if (!s) return;
    applyMicState(micMode.applySetting(s.autoListen === true));
    const targets = computeMixTargets(s);
    if (session && session.setVolume) {
      session.setVolume(targets.voiceGain);
    }
    try { window.__psycheVoicePreview?.setGain?.(targets.previewGain); } catch (error) { /* ignore */ }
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
    syncAutoMic();
  }
  liveSettingsHook = applyRuntimeSettings;
  function deviceStateNow() {
    const micBox = $('microphone'), micOpt = $('microphone-option');
    const camBox = $('camera'), camOpt = $('camera-option');
    const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const roleGroup = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
    const roleVoices = bootstrap && window.__psycheLiveVoices ? window.__psycheLiveVoices.list(roleId, roleGroup) : [];
    const matrix = buildDeviceMatrix({
      connected, ended,
      features: (bootstrap && bootstrap.features) || {},
      micOptionHidden: !micOpt || micOpt.hidden,
      camOptionHidden: !camOpt || camOpt.hidden,
      insecureContext: window.isSecureContext === false,
      hasMediaDevices: !!(navigator.mediaDevices),
      micOn: !!(micBox && micBox.checked),
      camOn: !!(camBox && camBox.checked),
      autoListen,
      halfLabel: halfState ? halfState.label : '',
      cameraState,
      speechOn, ttsOn,
      roleName: roleNameOf(roleId),
      roleVoicesCount: roleVoices.length,
    });
    if (connected && !ended) {
      const issue = voiceServiceIssue(bootstrap?.readiness?.components?.tts);
      if (!ttsOn && issue) matrix.speak.reason = issue;
      if (ttsOn && roleVoices.length && !voiceId) {
        matrix.speak.available = false;
        matrix.speak.label = '请选择音色';
        matrix.speak.reason = '请在声音菜单选择当前角色的音色，再开启播报。';
      }
    }
    return matrix;
  }
  window.__psycheDeviceStatus = () => deviceStateNow();
  function syncDeviceButton(btn, entry, on) {
    if (!btn) return;
    btn.classList.toggle('on', !!on && entry.available);
    btn.classList.toggle('off', !on || !entry.available);
    if (entry.available) {
      btn.disabled = false;
      btn.removeAttribute('aria-disabled');
      btn.classList.remove('unavailable');
      btn.title = entry.label;
    } else {
      // Keep the entry focusable and clickable so it can explain the reason
      // instead of silently swallowing clicks on a disabled control.
      btn.disabled = false;
      btn.setAttribute('aria-disabled', 'true');
      btn.classList.add('unavailable');
      btn.title = entry.reason;
    }
  }
  let deviceHelpKind = null;
  function deviceHelpElement() {
    let el = $('device-help');
    if (!el) {
      el = document.createElement('div');
      el.id = 'device-help';
      el.className = 'popover glass';
      el.hidden = true;
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', '功能状态');
      stage.appendChild(el);
    }
    return el;
  }
  function closeDeviceHelp(restore = true) {
    const el = $('device-help');
    const trigger = el && el.__trigger ? el.__trigger : null;
    const hadFocus = !!(el && el.contains(document.activeElement));
    if (el) { el.hidden = true; el.__trigger = null; try { window.__psycheLayerClosed?.(el); } catch (e) {} }
    deviceHelpKind = null;
    if (restore && hadFocus && trigger && typeof trigger.focus === 'function') {
      try { trigger.focus({ preventScroll: true }); } catch (e) {}
    }
  }
  function renderDeviceHelp(kind, note = '') {
    const matrix = deviceStateNow();
    const entry = matrix[kind] || matrix.mic;
    const el = deviceHelpElement();
    el.dataset.kind = kind;
    const title = entry.title + (entry.available ? '可用' : '不可用');
    const reason = entry.available ? ('当前可用：' + entry.label) : entry.reason;
    const tip = note || (entry.available ? '可直接在底部工具栏操作。' : '修复后点击“重新检查”；仍不可用时会保留原因，不会假装恢复。');
    el.innerHTML = '<div class="device-help-head"><b data-device-help-title>' + title
      + '</b><button type="button" data-device-close aria-label="关闭">×</button></div>'
      + '<p class="device-help-reason" data-device-reason>' + reason + '</p>'
      + '<p class="sub" data-device-help-note>' + tip + '</p>'
      + '<div class="row"><button type="button" data-device-recheck>重新检查</button></div>';
    el.querySelector('[data-device-close]')?.addEventListener('click', (event) => { event.preventDefault(); closeDeviceHelp(); });
    el.querySelector('[data-device-recheck]')?.addEventListener('click', (event) => { event.preventDefault(); recheckDevices(kind); });
    return el;
  }
  function openDeviceHelp(kind) {
    const trigger = document.activeElement;
    document.querySelectorAll('#stage > .popover').forEach((p) => { if (p.id !== 'device-help') p.hidden = true; });
    deviceHelpKind = kind;
    const el = renderDeviceHelp(kind);
    el.__trigger = trigger;
    el.hidden = false;
    try { window.__psycheLayerOpened?.(el); } catch (e) {}
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    try { el.focus({ preventScroll: true }); } catch (e) {}
  }
  window.__psycheCloseDeviceHelp = () => closeDeviceHelp(true);
  async function recheckDevices(kind) {
    const el = $('device-help');
    const btn = el && el.querySelector('[data-device-recheck]');
    if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
    const prev = { ...bootstrap?.features };
    const data = await refreshVoiceManifest().catch(() => null);
    if (!connected) { try { connection?.retry?.(); } catch (error) { /* ignore */ } }
    const needsRebind = data && ((data.features.asr && !prev.asr) || (data.features.vision && !prev.vision));
    updateDock();
    try { window.__psycheRenderSettings?.(); } catch (error) { /* ignore */ }
    if (needsRebind) {
      // New ASR/vision capabilities require device adapters to be rebound;
      // a genuine reload re-runs bootstrap and device setup end to end.
      window.location.reload();
      return { ok: false, reload: true };
    }
    const matrix = deviceStateNow();
    const entry = matrix[kind] || matrix.mic;
    const elNow = $('device-help');
    if (elNow && !elNow.hidden && elNow.dataset.kind === kind) {
      renderDeviceHelp(kind, !data ? '未能获取最新状态，请稍后重试。' : entry.available ? '当前已可用。' : '仍未恢复。');
    }
    return { ok: !!data && entry.available, entry };
  }
  window.__psycheRecheckDevices = recheckDevices;

  function updateDock() {
    if (newChatBtn) newChatBtn.hidden = !ended;
    if (form) form.classList.toggle('ended', ended);
    setEndLabel(ended ? '开始新对话' : '结束对话');
    const micBox = $('microphone'), camBox = $('camera');
    const micOn = !!(micBox && micBox.checked), camOn = !!(camBox && camBox.checked);
    const matrix = deviceStateNow();
    if (micBtn) {
      syncDeviceButton(micBtn, matrix.mic, micOn);
      micBtn.setAttribute('aria-pressed', String(micOn));
    }
    if (micLabel) micLabel.textContent = matrix.mic.label;
    if (camBtn) {
      syncDeviceButton(camBtn, matrix.cam, camOn);
      camBtn.setAttribute('aria-pressed', String(camOn));
    }
    if (camLabel) camLabel.textContent = matrix.cam.label;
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
    if (speakBtn) {
      syncDeviceButton(speakBtn, matrix.speak, speechOn);
      speakBtn.setAttribute('aria-pressed', String(speechOn));
    }
    if (speakLabel) speakLabel.textContent = matrix.speak.label;
    if (ended) { if (interruptBtn) interruptBtn.disabled = true; if (sendBtn) sendBtn.disabled = true; if (input) input.disabled = true; return; }
    if (interruptBtn) {
      const active = !!(session && session.getActiveTurn && session.getActiveTurn());
      const busy = !!(currentView && ['preparing', 'streaming', 'tts_preparing', 'speaking', 'interrupting'].includes(currentView.state));
      interruptBtn.disabled = !(connected && (active || busy));
    }
    if (sendBtn) sendBtn.disabled = !connected;
    if (input) input.disabled = false;
    updateHalfDuplex();
    syncAudioTelemetry();
  }
  function renderFlow(view) {
    if (!view) return;
    const viewTurn = view.turn || (view.replyProgress && view.replyProgress.turn) || null;
    const sealedRole = viewTurn && turnRoleSnapshots.get(viewTurn);
    const roleName = (sealedRole && sealedRole.roleName)
      || (window.__psycheRoleName && window.__psycheRoleName()) || '普绪喀';
    const lines = view.replyProgress?.lines || [];
    const cue = dialogueCue(view, speechOn);
    const cueChanged = stage.dataset.dialogue !== cue;
    showCue(cue, speakingLevel(view));
    let prevText = '';
    const curText = captionText(view, lastCaption);
    const started = lines.findIndex((l) => l.status === 'started');
    const done = lines.filter((l) => l.status === 'ended' || l.status === 'shown' || l.status === 'failed').length;
    // Only count delivered sentences, never guess the TTS time or final length.
    const received = Math.max(lines.length, view.replyProgress?.received || 0);
    const barPct = received ? Math.round(done / received * 100) : 0;
    const sentence = cue === 'speaking' && started >= 0 ? '第 ' + (started + 1) + ' 句 · ' : '';
    const meta = roleName + ' · ' + sentence + CUE_LABELS[cue];
    // transcriptDraft only drives styling; both draft and final text come from transcript.
    if (view.transcript) prevText = '你：' + view.transcript;
    if (view.transcript && view.transcriptDraft) prevText = stage.dataset.ui === 'user' ? view.transcript : '草稿：' + view.transcript;
    const person = conversationLabel(cue, roleName, !!curText, view.transcriptDraft);
    if (flowPerson.textContent !== person) flowPerson.textContent = person;
    flowPrev.classList.toggle('draft', !!view.transcriptDraft);
    if (flowPrev.textContent !== prevText) flowPrev.textContent = prevText;
    if (flowMeta.textContent !== meta) flowMeta.textContent = meta;
    flowBar.style.width = barPct + '%';
    if (flowNext && !flowNext.hidden) {
      flowNext.textContent = '';
      flowNext.hidden = true;
    }
    const patch = captionPatch(lastCaption, viewTurn, curText);
    if (patch) {
      // The service only releases reviewed sentences. Stagger the new glyphs
      // within a bounded window. Neither audio start nor a pause replays it.
      const enter = !['interrupted','stopping','offline','closing'].includes(cue);
      const step = Math.min(27, 390 / Math.max(1,patch.value.length));
      const chars = Array.from(patch.value, (ch,i) => {
        const span = document.createElement('span');
        span.className = enter ? 'ch on arrive' : 'ch on';
        if (enter) span.style.setProperty('--enter', Math.round(step*i)+'ms');
        span.textContent = ch;
        return span;
      });
      if (patch.append) flowCurrent.append(...chars);
      else flowCurrent.replaceChildren(...chars);
      lastCaption = { turn:viewTurn, text:curText };
    }
    // Only the audio cursor moves on playback events. Never reinsert the transcript.
    const cursorChanged = started !== emphasizedLine;
    if (patch || cursorChanged) {
      emphasizedLine = started;
      const prefix = started < 0 ? '' : lines.slice(0, started).map(l => l.text || '').join('');
      const current = lines[started]?.text || '';
      const mark = current && curText.startsWith(prefix + current);
      const from = mark ? Array.from(prefix).length : 0;
      const to = mark ? from + Array.from(current).length : 0;
      const chars = flowCurrent.children;
      for (let i = 0; i < chars.length; i++) chars[i].classList.toggle('voiced', i >= from && i < to);
    }
    // While awaiting audio stay near the sentence the listener is about to
    // hear. Text-only streams follow the incoming words. Stopping must never
    // jump the reader forward to approved but as yet unspoken sentences.
    const hold = ['pause','stopping','interrupted','offline','closing'].includes(cue)
      || view.replyProgress?.interrupted === true
      || (stage.dataset.ui === 'user' && speechOn && ['writing','buffering'].includes(cue)
          && !lines.some(l => l.status === 'shown' || l.status === 'failed'));
    if (patch || cursorChanged || cueChanged || heldPosition !== hold) {
      heldPosition = hold;
      window.__psycheFlowAfterRender?.(cue, viewTurn, hold);
    }
  }
  function renderState(view) {
    const unified = deriveUnifiedState(view, { everConnected, errorCode: lastError, asrFinal, greeting });
    // Once the user ended the session, delayed ASR/model timers must not turn
    // the terminal label back into “重连中” or any live state.
    if (ended) return unified;
    if (!connected && everConnected) {
      if (stateText) stateText.textContent = '重连中';
      if (stateDot) stateDot.className = 'dot thinking';
      if (lastStateAnnounced !== '重连中') { lastStateAnnounced = '重连中'; announceState('重连中'); }
      updateReplyFeedback();
      return unified;
    }
    const cue = dialogueCue(view, speechOn);
    const cueOwnsChip = ['THINKING', 'TEXT_STREAMING', 'TTS_PREPARING', 'SPEAKING'].includes(unified)
      || (['IDLE', 'LISTENING'].includes(unified) && view.voiceQueued);
    const label = cueOwnsChip ? CUE_LABELS[cue] : stateLabel(unified);
    if (stateText) stateText.textContent = label;
    const cueTone = cue === 'speaking' ? 'speaking' : ['thinking', 'writing', 'buffering', 'pause'].includes(cue) ? 'thinking' : '';
    if (stateDot) stateDot.className = 'dot ' + (cueOwnsChip ? cueTone : STATE_TONE[unified] || '');
    if (label !== lastStateAnnounced) { lastStateAnnounced = label; announceState(label); }
    updateReplyFeedback();
    return unified;
  }

  function onBootstrap(data) {
    bootstrap = data;
    window.__psycheReadiness = data.readiness || null;
    window.__psycheBuild = data.build || null;
    setDialogueCapability({ connected, status: window.__psycheReadiness, source: 'bootstrap' });
    ttsOn = !!(data.features && data.features.tts);
    const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
    const saved = savedVoiceFor(roleId);
    const resolved = resolveBootstrapVoice({
      roleId, group,
      voices: data.voices || [],
      roleVoices: data.role_voices || {},
      serverDefault: data.voice,
      savedVoice: saved,
    });
    voiceId = resolved.voiceId;
    if (resolved.unavailable) {
      staleVoiceNotice = { roleId, voice: resolved.staleVoice };
      voiceRejectNotice = null;
      speechOn = false;
      toast('上次的音色暂不可用', `上次选择的音色「${resolved.staleVoice}」当前不可用，已停用语音播报，请重新选择音色；仍可继续文字聊天。`);
      announce('上次的音色暂不可用，请重新选择音色。');
    } else {
      if (staleVoiceNotice && staleVoiceNotice.roleId === roleId) staleVoiceNotice = null;
      noteGoodVoice(roleId, voiceId, speechOn);
    }
    window.__psycheBootFeatures = Object.assign({}, data.features || {});
    telemetry.log('session', 'bootstrap', {
      asr: !!(data.features && data.features.asr), tts: ttsOn,
      vision: !!(data.features && data.features.vision),
      memory: !!(data.features && data.features.memory),
      voices: (data.voices || []).map((v) => v.id), voice: data.voice || null,
      resolvedVoice: voiceId, voiceUnavailable: !!resolved.unavailable,
    });
    syncAudioTelemetry();
    updateDock();
    if (typeof window.__psycheRenderVoicePopover === 'function') window.__psycheRenderVoicePopover();
    return resolved;
  }
  function onStatus(state, message) {
    if (ended) return;
    telemetry.log('session', 'status', { state, message: message || '' });
    if (state === 'online') {
      connected = true; everConnected = true;
      if (bootUi) bootUi.clearError();
      if (brand) brand.textContent = '会话已连接';
      if (brandDot) brandDot.className = 'dot';
      if (input) input.placeholder = '说说你此刻的想法…';
      setDialogueCapability({ connected: true, status: window.__psycheReadiness, source: 'online' });
      refreshDialogueCapability('online');
      startCapabilityPoll();
    } else if (state === 'offline') {
      connected = false;
      lkPanel?.reset();
      showCue('offline');
      flowPerson.textContent = '正在重新连接';
      stopCapabilityPoll();
      capabilityProbe += 1;
      setDialogueCapability({ connected: false, status: window.__psycheReadiness, source: 'offline' });
      // P1-04: drop local camera/mic tracks and vision loop on connection loss;
      // persisted camera is written back to false via onCameraState.
      try { devices?.disconnect?.(); } catch (e) {}
      const initFailed = String(message || '').includes('初始化失败');
      if (modePreviewMode) closeModePopover(true);
      try { window.__psycheStopPreview?.('offline'); } catch (e) {}
      if (brand) brand.textContent = initFailed ? '初始化失败 · 重试中' : '连接中断，正在重连';
      if (brandDot) brandDot.className = 'dot off';
      if (input) input.placeholder = initFailed ? '会话初始化失败，请点击重试…' : '连接中断，正在重连…';
      if (stateText) stateText.textContent = initFailed ? '初始化失败' : '重连中';
      if (stateDot) stateDot.className = 'dot thinking';
      if (initFailed && bootUi) {
        bootUi.showError(new ContractError('SESSION_INIT', '会话初始化失败，请稍后重试'));
      }
    } else if (state === 'connecting') {
      if (brand && !everConnected) brand.textContent = '连接中…';
    }
    updateDock();
    syncAutoMic();
  }
  function onView(next, change) {
    if (ended) return;
    currentView = next;
    // The meter publishes many times per second. It cannot advance a
    // sentence, scroll captions, clear the draft or refresh the controls.
    if (change === 'mouth' && next.playback && next.playback === lastPlaybackKey) {
      avatarCtl?.setView(next);
      showLevel(speakingLevel(next));
      return;
    }
    if (['preparing', 'tts_preparing', 'speaking'].includes(next.state) && window.__psycheVoicePreview?.busy?.()) {
      try { window.__psycheStopPreview?.('reply-playback'); } catch (e) {}
    }
    if (next.connected) devices?.ready?.();
    if (avatarCtl) avatarCtl.setView(next);
    if (window.__psycheSceneLife) window.__psycheSceneLife.setDialogueState(conversationMixState(next, speechOn));
    if (next.playback && next.playback !== lastPlaybackKey) {
      lastPlaybackKey = next.playback;
      try {
        const [tid, sid] = JSON.parse(next.playback);
        // 首播回调只写一次；第二句的真实回调留给它自己的句子时间线。
        playbackTracker.started(tid, sid);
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
        if (line.status !== 'shown' && line.status !== 'failed') return;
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
    // 正常播完 / 被打断后清空采集层候选帧，旧帧不得跨轮。
    if (devices && !['speaking', 'tts_preparing', 'preparing'].includes(effectiveAudioState(next))) {
      try { devices.clearCaptureBuffer?.(); } catch (e) {}
    }
    renderState(next);
    renderFlow(next);
    updateDock();
    syncAutoMic();
    updateReplyFeedback();
    updateModesUI();
  }
  function onEvent(event, result) {
    if (ended) return;
    const summary = { result };
    if (event.turn_id) summary.turnId = event.turn_id;
    if (event.sentence_id) summary.sentenceId = event.sentence_id;
    if (event.type === 'reply.audio' && window.__psycheVoicePreview?.busy?.()) {
      try { window.__psycheStopPreview?.('reply-playback'); } catch (e) {}
    }
    if (event.type === 'reply.audio') { summary.seq = event.seq; summary.isLast = !!event.is_last; summary.bytes = event.data ? event.data.length : 0; }
    else if (event.type === 'reply.delta') { summary.seq = event.seq; summary.chars = (event.text || '').length; summary.isFinal = !!event.is_final; }
    else if (event.type === 'reply.text') { summary.chars = (event.text || '').length; }
    else if (event.type === 'turn.state') { summary.state = event.state; summary.reason = event.reason || ''; }
    else if (event.type === 'session.error') { summary.code = event.code; summary.message = event.message || ''; }
    else if (event.type === 'transcript') { summary.isFinal = !!event.is_final; summary.chars = (event.text || '').length; }
    telemetry.log('ws', event.type, summary);
    if (result !== 'handle') return;
    if (event.type === 'reply.text' && event.text) {
      // A replayed or duplicate confirmation must not duplicate the reply history.
      const replyKey = JSON.stringify([event.turn_id || '', event.sentence_id || '', event.text]);
      if (seenReplyKeys.has(replyKey)) return;
      seenReplyKeys.add(replyKey);
    }
    trackTurnEvent(event);
    if (event.type === 'transcript' && event.is_final && event.text && !seenInputs.has(event.input_id)) {
      seenInputs.add(event.input_id);
      conversation.push({ role: 'user', text: event.text });
      window.__psycheRenderHistory?.();
      lastSrText = '';
      announce('已识别：' + event.text);
      const accepted = String(event.text).trim();
      if (pendingMode) {
        if (accepted === pendingMode.instruction) activeMode = pendingMode.mode;
        pendingMode = null;
        updateModesUI();
      } else {
        const direct = allModesSupported(dialogueStatus.dialogue, connected) && modeForInstruction(accepted);
        if (direct) {
          activeMode = direct;
          updateModesUI();
        } else if (/^(切换到普通聊天|退出倾听模式|恢复普通聊天)[。！!]*$/.test(accepted)) {
          activeMode = null;
          updateModesUI();
        } else if (practiceExitInstruction(accepted, activeMode)) {
          // 03.2 / 02.4: leave practice -> ordinary listen.  No background,
          // history or saved-preference writes happen here.
          activeMode = null;
          updateModesUI();
          toast('已退出练习', '已回到普通聊天，背景保持不变。');
          announce('已退出练习，回到普通聊天。');
        }
      }
    }
    if (event.type === 'turn.state' && event.state === 'preparing' && event.turn_id) {
      ensureTurnRole(event.turn_id);
    }
    if (event.type === 'reply.text' && event.text) {
      // The opening greeting belongs to the live scene, not to the message history.
      if (!(event.turn_id && greetingTurns.has(event.turn_id))) {
        const snap = ensureTurnRole(event.turn_id) || snapshotRole();
        const last = conversation[conversation.length - 1];
        if (last && last.role === 'assistant' && last.turnId && last.turnId === event.turn_id) last.text += event.text;
        else conversation.push({
          role: 'assistant', text: event.text, turnId: event.turn_id,
          roleId: snap.roleId, roleName: snap.roleName, voiceId: snap.voiceId,
        });
        window.__psycheRenderHistory?.();
      }
      announce(event.text);
    }
    if (event.type === 'turn.state' && event.state === 'preparing' && event.reason === 'greeting') {
      greeting = true;
      if (event.turn_id) greetingTurns.add(event.turn_id);
    }
    if (event.type === 'turn.state' && ['speaking', 'ready', 'interrupted', 'closing'].includes(event.state)) greeting = false;
    if (event.type === 'turn.state' && event.state === 'ready' && connected) refreshDialogueCapability('turn-ready');
    if (event.type === 'transcript' && event.is_final) {
      asrFinal = true;
      const generation = mountGeneration;
      clearTimeout(asrFinalTimer);
      asrFinalTimer = setTimeout(() => {
        asrFinalTimer = null;
        asrFinal = false;
        if (!ended && generation === mountGeneration && currentView) renderState(currentView);
      }, 900);
    }
    if (event.type === 'session.error') {
      lastError = event.code || 'MODEL_ERROR';
      const voiceRejected = event.code === 'VOICE_NOT_ALLOWED' || event.code === 'VOICE_NOT_AVAILABLE';
      if (voiceRejected) {
        handleVoiceRejection(event);
      }
      let title = '会话提示';
      if (event.code === 'AUDIO_GAP') {
        title = String(event.message || '').includes('积压') ? '语音识别 · 音频积压' : '语音识别 · 音频不连续';
      } else if (event.code === 'TTS_UNAVAILABLE') {
        refreshVoiceManifest().catch(() => {});
        const detail = String(event.message || '');
        title = /首包/.test(detail) ? '语音合成 · 首包超时' : (/超时/.test(detail) ? '语音合成 · 超时' : '语音合成 · 已降级字幕');
      } else if (event.code === 'ASR_UNAVAILABLE') title = '语音识别不可用';
      else if (String(event.code || '').startsWith('MODEL_')) title = '对话模型暂不可用';
      if (!voiceRejected) toast(title, event.message || event.code || '服务暂时不可用');
      if (currentView) renderState(currentView);
      updateReplyFeedback();
      const generation = mountGeneration;
      clearTimeout(errorTimer);
      errorTimer = setTimeout(() => {
        errorTimer = null;
        lastError = '';
        if (!ended && generation === mountGeneration && currentView) renderState(currentView);
        updateReplyFeedback();
      }, 2600);
    }
    if (event.type.startsWith('memory.')) dispatchMemory(event);
  }

  function sceneContextNow() {
    const life = window.__psycheSceneLife;
    const raw = {
      role: window.__psycheRole ? window.__psycheRole() : 'psyche',
      scene_id: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : undefined,
      discovered: window.__psyche && window.__psyche.discovered ? window.__psyche.discovered() : [],
      object_id: window.__psyche && window.__psyche.lastObject ? window.__psyche.lastObject() : undefined,
      environment: life && life.contextState ? life.contextState() : undefined,
    };
    return { role: raw.role, ...sanitizeContext(raw) };
  }

  function bind() {
    const getSession = () => session;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (previewActive || composing || ended) return;
      const text = input.value.trim(); if (!text) return;
      if (!connected || !connection) {
        markUnsent('尚未连接会话');
        toast('尚未连接会话', '连接恢复后再发送，输入内容已保留。');
        return;
      }
      if (autoListen && currentView && ['speaking', 'tts_preparing', 'preparing'].includes(effectiveAudioState(currentView))) {
        applyMicState(micMode.setForceListen(true)); updateHalfDuplex(); syncAutoMic();
      }
      const context = sceneContextNow();
      const revision = editorRevision;
      if (window.__psycheVoicePreview?.busy?.()) {
        try { window.__psycheStopPreview?.('submit'); } catch (e) {}
      }
      pendingSubmitAt = Date.now();
      telemetry.log('input', 'text', { chars: text.length, scene: context.scene_id || null });
      let ok = false;
      try { ok = connection.submit(text, context); } catch (error) { ok = false; }
      if (ok !== true) {
        pendingSubmitAt = null;
        markUnsent('发送失败');
        toast('发送失败', '连接暂不可用，输入内容已保留。');
        return;
      }
      rememberSubmittedRole();
      // Only hand the text over after the transport accepted it AND the editor
      // revision is unchanged; a newer draft typed in the meantime stays put.
      if (editorRevision === revision) {
        input.value = '';
        composer.sync();
        editorRevision += 1;
        setDraftStatus('');
      }
      lastSrText = '';
    });
    input.addEventListener('input', () => {
      editorRevision += 1;
      if (draftUnsent) setDraftStatus('');
    });
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => { composing = false; });
    newChatBtn?.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (ended) startNewConversation();
    });
    unsentMerge?.querySelector('[data-merge-cancel]')?.addEventListener('click', (e) => { e.preventDefault(); hideMerge(); });
    unsentMerge?.querySelector('[data-merge-confirm]')?.addEventListener('click', (e) => { e.preventDefault(); confirmMerge(); });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (modePreviewMode && !ended) {
        closeModePopover(true);
        e.stopPropagation();
        return;
      }
      if (!ended) return;
      if (letterTimer) { clearTimeout(letterTimer); letterTimer = null; }
      const letter = document.querySelector('dialog.letter-wrap[open]');
      if (letter) { try { letter.close(); } catch (error) {} }
      const pop = $('end-popover');
      if (pop) pop.hidden = true;
    }, true);
    // Other panels can dismiss this non-modal preview without a cancel click.
    if (modePopover) new MutationObserver(() => {
      if (modePopover.hidden && modePreviewMode) closeModePopover(false);
    }).observe(modePopover, { attributes:true, attributeFilter:['hidden'] });
    modeTrigger?.addEventListener('click', () => {
      if (!modeBar || !canSuggest()) return;
      if (!modeBar.hidden) { hideModeBar(); return; }
      modeBar.hidden = false;
      window.__psycheLayerOpened?.(modeBar);
      modeBar.querySelector('button:not([hidden]):not(:disabled)')?.focus();
    });
    modeBar?.querySelectorAll('[data-mode]').forEach((btn) => {
      const suggestion = document.createElement('button');
      suggestion.type = 'button';
      suggestion.hidden = true;
      suggestion.dataset.suggestion = btn.dataset.mode;
      suggestion.textContent = btn.textContent;
      suggestion.addEventListener('click', () => openModePreview(suggestion.dataset.suggestion, true));
      btn.after(suggestion);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        openModePreview(btn.dataset.mode);
      });
    });
    modePopover?.querySelector('[data-mode-cancel]')?.addEventListener('click', (e) => {
      e.preventDefault();
      closeModePopover(true);
    });
    modePopover?.querySelector('[data-mode-confirm]')?.addEventListener('click', (e) => {
      e.preventDefault();
      confirmModePreview();
    });
    // 用户点击：走同一个同步状态更新函数（先记意图，再停/开采集），
    // 不通过 dispatchEvent('change') 绕一圈，render 也不会回写意图。
    micBtn.addEventListener('click', () => {
      if (!deviceStateNow().mic.available) { openDeviceHelp('mic'); return; }
      const box = $('microphone');
      if (!box || !$('microphone-option') || $('microphone-option').hidden) return;
      const desired = !box.checked;
      applyMicState(micMode.userIntent(desired));
      if (devices) {
        if (desired) Promise.resolve(devices.enableMicrophone?.('user')).catch(() => {});
        else Promise.resolve(devices.disableMicrophone?.('user')).catch(() => {});
      } else {
        box.checked = desired;
      }
      updateHalfDuplex();
      updateDock();
    });
    camBtn.addEventListener('click', () => {
      if (!deviceStateNow().cam.available) { openDeviceHelp('cam'); return; }
      const box = $('camera'); if (!$('camera-option').hidden) box.click(); setTimeout(updateDock, 60);
    });
    $('microphone')?.addEventListener('change', updateDock);
    $('camera')?.addEventListener('change', updateDock);
    let voiceBusy = false;
    speakBtn.addEventListener('click', async () => {
      if (!deviceStateNow().speak.available) { openDeviceHelp('speak'); return; }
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
        if (!ended && currentView) renderFlow(currentView);
        updateDock();
      }
    });
    interruptBtn.addEventListener('click', () => {
      const s = getSession();
      const auto = stopAnswer({
        autoListen,
        session: s,
        onForceListen: () => { applyMicState(micMode.setForceListen(true)); updateHalfDuplex(); syncAutoMic(); },
      });
      if (auto) setTimeout(() => { updateHalfDuplex(); syncAutoMic(); }, 250);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeDeviceHelp();
    });
    document.addEventListener('pointerdown', (e) => {
      if (!e.target || !e.target.closest) return;
      if (!e.target.closest('#device-help') && !e.target.closest('#v4-mic') && !e.target.closest('#v4-cam') && !e.target.closest('#v4-speak')) {
        closeDeviceHelp();
      }
    });


    // real end-session (take over the menu item from the local prototype handler)
    endItem.addEventListener('click', (e) => {
      e.preventDefault(); e.stopImmediatePropagation();
      if (ended) { startNewConversation(); return; }
      openEndPopover();
    }, true);
    endItem.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopImmediatePropagation();
        if (ended) { startNewConversation(); return; }
        openEndPopover();
      }
    }, true);

  }
  function openEndPopover() {
    const pop = $('end-popover');
    if (!pop) return;
    try { window.__psycheStopPreview?.('end-session'); } catch (e) {}
    document.querySelectorAll('#stage > .popover').forEach((p) => { if (p !== pop) p.hidden = true; });
    pop.hidden = false;
    const data = bootstrap;
    if (ended || !data || (!connected && !everConnected)) {
      pop.innerHTML = '<h3>结束对话</h3><div style="line-height:1.7;position:relative">当前未连接会话，没有可结束的对话。</div><div class="row"><button type="button" data-end-ok>知道了</button></div>';
      pop.querySelector('[data-end-ok]').onclick = () => { pop.hidden = true; };
      return;
    }
    const scope = '将停止当前播报、麦克风、摄像头与试听，并释放连接。未发送的文字会留在本页，不会自动发送；未保存的便签不会保留；回信按本次对话生成并在本页展示，关闭后清除。'
      + (data.features && data.features.archive_close ? ' 归档授权将按本会话单独收尾。' : '');
    pop.innerHTML = '<h3>结束本次对话？</h3><div style="line-height:1.7;position:relative">' + scope + '</div><div class="row"><button type="button" data-end-cancel>再聊一会</button><button type="button" data-end-confirm>结束对话</button></div>';
    pop.querySelector('[data-end-cancel]').onclick = () => { pop.hidden = true; };
    pop.querySelector('[data-end-confirm]').onclick = () => confirmEnd(pop, data);
  }
  function renderEndedPopover(pop, status) {
    if (!pop) return;
    pop.innerHTML = '<h3>对话已结束</h3><div style="line-height:1.7;position:relative" data-end-status></div><div class="row"><button type="button" data-end-new>开始新对话</button></div>';
    const statusEl = pop.querySelector('[data-end-status]');
    if (statusEl) statusEl.textContent = status || '';
    const next = pop.querySelector('[data-end-new]');
    if (next) next.onclick = () => { pop.hidden = true; startNewConversation(); };
  }
  function confirmEnd(pop, data) {
    if (ending || ended) return;
    ending = true;
    const token = ++endToken;
    const confirmBtn = pop.querySelector('[data-end-confirm]');
    const cancelBtn = pop.querySelector('[data-end-cancel]');
    if (confirmBtn) confirmBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    const s = session;
    const oldConn = connection;
    const oldDevices = devices;
    const snapshot = conversation.slice();
    const userTurns = snapshot.filter((m) => m.role === 'user').length;
    const life = window.__psycheSceneLife;
    // Freeze the reply-letter material before any network wait.  The letter is
    // signed by the role of the last assistant turn (or the current role when
    // no reply exists yet), never a hard-coded persona.
    const assistantSnaps = snapshot.filter((m) => m.role === 'assistant' && m.roleName);
    const lastSnap = assistantSnaps[assistantSnaps.length - 1];
    const letterSource = lastSnap
      ? { roleId: lastSnap.roleId || '', roleName: lastSnap.roleName }
      : { roleId: (window.__psycheRole ? window.__psycheRole() : ''), roleName: (window.__psycheRoleName ? window.__psycheRoleName() : '助手') };
    if (life) { try { life.finish({ turns: userTurns, messages: snapshot, source: letterSource }); } catch (e) {} }
    try { s?.interrupt?.('user_end', s.getActiveTurn?.()); } catch (e) {}
    ended = true;
    clearTimeout(letterTimer); letterTimer = null;
    clearTimeout(asrFinalTimer); asrFinalTimer = null;
    clearTimeout(errorTimer); errorTimer = null;
    asrFinal = false; lastError = '';
    stopCapabilityPoll();
    capabilityProbe += 1;
    try { window.__psycheStopPreview?.('end-session'); } catch (e) {}
    try { sceneryEntry?.cancel?.(); } catch (e) {}
    if (modePreviewMode) closeModePopover(false);
    activeMode = null; pendingMode = null; modePreviewMode = null; modeDraft = null;
    lastSrText = '';
    const closingSid = data.session_id;
    if (closingSid) {
      endedSessions.set(closingSid, {
        session_id: closingSid, status: 'pending', settled: false, settled_at: null,
      });
    }
    // P0-07: release devices/session/connection synchronously BEFORE any network await.
    try { oldDevices?.dispose?.(); } catch (e) {}
    if (devices === oldDevices) devices = null;
    try { s?.disconnect?.(); } catch (e) {}
    try { s?.dispose?.(); } catch (e) {}
    try { oldConn?.dispose?.(); } catch (e) {}
    if (connection === oldConn) connection = null;
    if (session === s) session = null;
    connected = false; everConnected = false; speechOn = false;
    setDialogueCapability({ connected: false, status: window.__psycheReadiness, source: 'ended' });
    if (brand) brand.textContent = '会话已结束';
    showCue('closing');
    flowMeta.textContent = CUE_LABELS.closing;
    flowPerson.textContent = '对话已结束';
    if (brandDot) brandDot.className = 'dot off';
    if (stateText) stateText.textContent = '已结束';
    if (stateDot) stateDot.className = 'dot';
    updateDock();
    updateReplyFeedback();
    updateModesUI();
    pop.hidden = false;
    renderEndedPopover(pop, '正在确认服务端关闭…');
    letterTimer = setTimeout(() => {
      letterTimer = null;
      if (token !== endToken || !ended || !life) return;
      try { life.showLetter?.(); } catch (e) {}
    }, 80);
    Promise.resolve()
      .then(() => closeRemoteSession({ session_id: data.session_id, features: data.features }))
      .catch(() => '本页已结束，服务端关闭未确认。')
      .then((status) => {
        // The finished session keeps its own record even after a new session opened.
        const record = closingSid ? endedSessions.get(closingSid) : null;
        if (record && !record.settled) {
          record.status = status;
          record.settled = true;
          record.settled_at = Date.now();
        }
        if (token !== endToken || !ended) return;
        if (bootstrap && closingSid && bootstrap.session_id !== closingSid) return;
        const statusEl = pop.querySelector('[data-end-status]');
        if (statusEl) statusEl.textContent = status;
        else renderEndedPopover(pop, status);
      });
  }
  function startNewConversation() {
    if (!ended) return false;
    endToken += 1;
    clearTimeout(letterTimer); letterTimer = null;
    clearTimeout(asrFinalTimer); asrFinalTimer = null;
    clearTimeout(errorTimer); errorTimer = null;
    try { window.__psycheStopPreview?.('new-session'); } catch (e) {}
    try { sceneryEntry?.cancel?.(); } catch (e) {}
    const oldConn = connection, oldSession = session, oldDevices = devices;
    connection = null; session = null; devices = null;
    try { oldDevices?.dispose?.(); } catch (e) {}
    try { oldSession?.disconnect?.(); } catch (e) {}
    try { oldSession?.dispose?.(); } catch (e) {}
    try { oldConn?.dispose?.(); } catch (e) {}
    document.querySelectorAll('dialog.letter-wrap').forEach((dialog) => {
      try { if (dialog.open) dialog.close(); } catch (e) {}
      try { dialog.remove(); } catch (e) {}
    });
    const pop = $('end-popover');
    if (pop) { pop.hidden = true; pop.innerHTML = ''; }
    conversation.length = 0; seenInputs.clear(); seenReplyKeys.clear(); greetingTurns.clear(); shownLines.clear(); loggedTurns.clear();
    resetRoleSnapshots();
    pendingSubmitAt = null; lastPlaybackKey = null; lastNotice = ''; lastError = '';
    greeting = false; asrFinal = false; connected = false; everConnected = false; speechOn = false;
    ended = false; ending = false; currentView = null; composing = false;
    activeMode = null; pendingMode = null; modePreviewMode = null; modeDraft = null;
    lastSrText = ''; lastStateAnnounced = ''; lastStateLiveText = '';
    if (modePopover) modePopover.hidden = true;
    micMode = createMicMode();
    applyMicState(micMode.snapshot());
    autoListen = false; micPermission = 'unknown'; forceListen = false; micManualOff = false; halfState = null;
    const micBox = $('microphone'), camBox = $('camera');
    if (micBox) micBox.checked = false;
    if (camBox) camBox.checked = false;
    cameraState = 'off'; cameraMessage = '';
    lkPanel?.reset();
    appliedCameraSetting = false; cameraSettingInitialized = true;
    try { window.__psycheSetCameraState?.(false); } catch (e) {}
    if (input) {
      input.value = '';
      input.disabled = false; input.hidden = false;
      composer.sync();
      input.placeholder = '正在连接，可以先打字…';
      delete input.dataset.unsent;
      editorRevision += 1;
    }
    setDraftStatus('');
    unsentItems.length = 0; hideMerge(); renderUnsent();
    bootstrap = null; window.__psycheReadiness = null; ttsOn = false; voiceId = null;
    if (brand) brand.textContent = '连接中…';
    if (brandDot) brandDot.className = 'dot warn';
    if (stateText) stateText.textContent = '连接中';
    if (stateDot) stateDot.className = 'dot thinking';
    try { sceneLife?.beginSession?.(); } catch (e) {}
    setDialogueCapability({ connected: false, status: null, source: 'new_session' });
    window.__psycheRenderHistory?.();
    updateDock();
    updateReplyFeedback();
    updateModesUI();
    connection = createLiveConnection();
    liveConnection = connection;
    connection.open();
    return true;
  }

  // --- mount real session ---
  let micActiveUntil = 0;
  const startCapture = async (options) => {
    const audio = await import('/web/audio/index.js');
    return audio.startCapture({ ...options, onVoiceActivity() { micActiveUntil = performance.now() + 160; } });
  };
  // 本地视觉适配：只允许同源本地资源清单，HEAD 预检 + 真实加载期 GET 失败都会
  // 变成可展示的缺件清单；不再尝试任何 CDN 回退。devices.mjs 只在提供 startVision
  // 时显示摄像头入口。
  const startVision = async (video, observe, isCurrent, reportState, control = {}) => {
    const [runtime, clock, assets] = await Promise.all([
      import('/vision/runtime/index.js'), import('/web/audio/clock.js'),
      import('/vision/runtime/local-assets.js'),
    ]);
    clockNow = clock.nowMs;
    let lastVisionError = '';
    const settings = {
      now: clockNow,
      emotionTemporal: true,
      speaking: () => performance.now() < micActiveUntil,
      onLiveLK(diag) {
        if (!isCurrent() || !lkPanel) return;
        lkPanel.update(diag, video.videoWidth / video.videoHeight || 1);
      },
      onError(message) {
        if (!isCurrent()) return;
        lkPanel?.reset('unavailable');
        lastVisionError = String(message || '');
        telemetry.setVision({ lastError: lastVisionError, cameraState: 'error' });
        telemetry.log('vision', 'error', { message: lastVisionError });
        if (lastVisionError) toast('视觉提示', lastVisionError);
      },
      onDebug(snapshot) {
        if (!isCurrent() || !snapshot) return;
        lkPanel?.onVisionFrame(snapshot);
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
    const paths = assets.localAssetPaths();
    // HEAD 只做早期预检；GET/加载期失败由 runtime 的真实 import / Worker 加载兜底。
    const probe = await assets.probeLocalAssets(fetch, {
      modelsRoot: assets.DEFAULT_LOCAL_MODELS_ROOT,
      verifyGet: false,
    });
    if (!probe.ok) {
      throw new assets.VisionModelMissingError(probe.missingFiles, '本地视觉资源预检失败');
    }
    return runtime.startVision(video, observe, {
      ...settings,
      localOnly: true,
      umdUrlRemote: null,
      moduleUrl: paths.moduleUrl,
      umdUrlLocal: paths.umdUrlLocal,
      wasmRoot: paths.wasmRoot,
      modelUrl: paths.modelUrl,
    }, { signal: control?.signal, cameraEpoch: control?.cameraEpoch });
  };
  function createLiveConnection() {
    let conn = null;
    conn = createConnection({
    catalog,
    mount(data, send) {
      // session.ready(new bootstrap) after SESSION_EXPIRED re-mounts here:
      // release the old devices/session and start a clean history for the new session.
      const generation = ++mountGeneration;
      if (devices) { try { devices.dispose(); } catch (e) {} devices = null; }
      if (session) { try { session.dispose(); } catch (e) {} session = null; }
      conversation.length = 0; seenInputs.clear(); seenReplyKeys.clear(); greetingTurns.clear(); shownLines.clear(); loggedTurns.clear();
      activeMode = null; pendingMode = null; modePreviewMode = null; modeDraft = null;
      lastSrText = ''; lastStateAnnounced = ''; lastStateLiveText = '';
      if (modePopover) modePopover.hidden = true;
      pendingSubmitAt = null; lastPlaybackKey = null; lastNotice = ''; lastError = '';
      greeting = false; asrFinal = false; currentView = null;
      clearTimeout(asrFinalTimer); asrFinalTimer = null;
      clearTimeout(errorTimer); errorTimer = null;
      // P1-04: never silently reopen camera from a persisted flag on a fresh
      // page load; the user must visibly click camera again.
      appliedCameraSetting = false; cameraSettingInitialized = true;
      try { window.__psycheSetCameraState?.(false); } catch (e) {}
      cameraState = 'off'; cameraMessage = '';
      lkPanel?.reset();
      telemetry.clear();
      playbackTracker.reset();
      lastCaption = null;
      showCue('idle');
      bootstrap = data;
      resetRoleSnapshots();
      onBootstrap(data);
      const sessionSend = (message) => {
        try { playbackTracker.receipt(message); } catch (e) {}
        return send(message);
      };
      session = mountSession(data, sessionSend, {
        startCapture,
        streaming: true,
        onTiming(mark) { telemetry.log('playback', (mark && mark.kind) || 'timing', mark || {}); },
        sceneContext: () => sceneContextNow(),
        onView(next, change) { if (generation !== mountGeneration || ended) return; onView(next, change); },
        onEvent(event, result) { if (generation !== mountGeneration || ended) return; onEvent(event, result); },
      });
      window.__psycheOnSceneContext = () => {
        if (!session || !connected || ended) return false;
        try { return session.syncSceneContext?.() === true; } catch (e) { return false; }
      };
      appliedRoleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
      if (voiceId !== data.voice) session.setVoiceId(voiceId);
      if (data.features && data.features.memory) {
        ensureMemoryHost();
        if (!memoryBound) import('/static/memories.js').then(({ bindMemories }) => {
          const host = $('profile-memory'); if (!host || memoryBound) return;
          memoryBound = true; memoryView = bindMemories(host, { reveal: false });
          for (const pending of pendingMemoryEvents) memoryView.apply(pending);
          memoryView.refresh();
        }).catch(() => {});
      }
      ensureArchiveHost();
      devices = bindDevices(data, session, {
        startCapture, startVision, nowMs: () => clockNow(),
        resetAudioEpoch: () => conn?.resetAudioEpoch?.(),
        onCameraState(state, message) {
          cameraState = state || 'off';
          if (!['ready', 'on'].includes(cameraState)) {
            lkPanel?.reset(cameraState === 'requesting' ? 'requesting' : cameraState === 'off' || cameraState === 'stopping' ? 'off' : 'unavailable');
          }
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
        onMicrophoneIntent(on, source) {
          if (source !== 'user') return;
          applyMicState(micMode.userIntent(on));
          updateHalfDuplex();
          syncAudioTelemetry();
        },
        onMicrophoneState(ok, error) {
          if (ok) { applyMicState(micMode.permissionOk()); }
          else if (error) {
            applyMicState(micMode.permissionDenied());
            toast('麦克风未能打开', '请检查浏览器麦克风权限或设备占用，仍可继续键盘输入。');
          }
          telemetry.log('device', 'microphone', { ok: !!ok, error: error ? (error.name || 'error') : null });
          syncAudioTelemetry();
          updateDock();
          syncAutoMic();
        },
      });
      applyRuntimeSettings(settingsNow());
      updateDock();
      return session;
    },
    onStatus(state, message) { onStatus(state, message); },
    onSend() {},
    onUnconfirmed(texts) { if (texts && texts.length) showUnsent(texts); },
  });
    return conn;
  }
  connection = createLiveConnection();
  liveConnection = connection;
  bind();
  updateModesUI();
  updateReplyFeedback();
  connection.open();
  window.addEventListener('pagehide', () => {
    try { devices?.dispose(); } catch (e) {}
    try { session?.dispose(); } catch (e) {}
    try { connection?.dispose?.(); } catch (e) {}
  }, { once: true });
}
