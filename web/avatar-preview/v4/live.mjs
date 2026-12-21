// v4 — real business bridge for the single Liquid Glass UI.
// When served by the Flask app, connects the v4 shell to the real WebSocket session
// (connection.mjs + live-session.mjs + player.mjs + devices.mjs), real memories API and
// real end-session API. When /contracts is unavailable (plain static hosting), stays in
// the clearly-labelled local prototype mode.
import { createConnection } from "../connection.mjs";
import { mount as mountSession } from "../live-session.mjs";
import { bindDevices } from "../devices.mjs";
import { closeRemoteSession } from "../user-ui.mjs";
import { deriveUnifiedState, stateLabel, STATE_TONE } from "./session-state.mjs";
import { initAvatar } from "./avatar.mjs";
import { initSceneryEntry } from "./scenery-entry.mjs";
import { initSceneLife } from "./scene-life.mjs";
import { decideHalfDuplex, shouldReleaseInterrupt } from "./half-duplex.mjs";

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const params = new URLSearchParams(location.search);
const VOICE_NAMES = { B: '小红', '01': '小卡', '13': '小优', ao: '小奥', lin: '小林' };
const ROLE_VOICES = { psyche: ['B', '01', '13'], lin: ['ao', 'lin'] };

let catalog = null;
if (params.get('live') !== '0') {
  try {
    const res = await fetch('/contracts/events.v1.json', { cache: 'no-store' });
    if (res.ok) {
      catalog = await res.json();
      const ex = await fetch('/contracts/examples.v1.json', { cache: 'no-store' });
      if (ex.ok) await ex.json();
    }
  } catch (e) { catalog = null; }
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
window.__psycheApplySettings = (next) => {
  if (sceneLife) sceneLife.applySettings(next);
  if (liveSettingsHook) liveSettingsHook(next);
};
if (sceneLife && window.__psycheGetSettings) sceneLife.applySettings(window.__psycheGetSettings());

if (catalog) startLive();
else demoMode();

function toast(title, body) {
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
  const flowPrev = $('flow-prev'), flowCurrent = $('flow-current'), flowBar = $('flow-bar'), flowMeta = $('flow-meta');
  const form = $('dock'), input = $('v4-input'), sendBtn = $('v4-send');
  const micBtn = $('v4-mic'), micLabel = $('v4-mic-label'), camBtn = $('v4-cam'), camLabel = $('v4-cam-label');
  const speakBtn = $('v4-speak'), speakLabel = $('v4-speak-label'), interruptBtn = $('v4-interrupt');
  const profileWin = $('profile-window');
  let session = null, devices = null, bootstrap = null, connection = null, memoryView = null, memoryBound = false;
  let connected = false, everConnected = false, speechOn = false, ttsOn = false, voiceId = null, currentView = null, lastError = '';
  let greeting = false, asrFinal = false, ended = false;
  let autoListen = false, micPermission = 'unknown', forceListen = false, micManualOff = false, halfState = null;
  const conversation = [];
  const seenInputs = new Set();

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
      return have.filter((v) => !allow || allow.includes(v.id)).map((v) => [v.id, v.name || VOICE_NAMES[v.id] || v.id]);
    },
    current() { return voiceId; },
    select(id) {
      const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
      const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
      if (!window.__psycheLiveVoices.list(roleId, group).some((x) => x[0] === id)) return;
      voiceId = id; if (session) session.setVoiceId(id); updateDock();
    },
    setRole(roleId, group) {
      const list = window.__psycheLiveVoices.list(roleId, group);
      if (list.length) {
        if (!list.some((x) => x[0] === voiceId)) { voiceId = list[0][0]; if (session) session.setVoiceId(voiceId); }
      } else {
        voiceId = null;
        if (speechOn) { speechOn = false; if (session) session.setVoice(false); }
      }
      updateDock();
    }
  };
  window.__psycheOnRole = (id, role, opts) => {
    window.__psycheLiveVoices.setRole(id, role.voices);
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
      if (cam.checked !== want) { cam.checked = want; cam.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    updateHalfDuplex();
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
    if (micLabel) micLabel.textContent = autoListen && halfState ? halfState.label : (micOn ? '麦克风开' : '麦克风关');
    if (camBtn) { camBtn.disabled = !camCan; camBtn.classList.toggle('on', camOn); camBtn.classList.toggle('off', !camOn); camBtn.setAttribute('aria-pressed', String(camOn)); }
    if (camLabel) camLabel.textContent = camOn ? '摄像头开' : '摄像头关';
    const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const roleGroup = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
    const roleVoices = bootstrap ? window.__psycheLiveVoices.list(roleId, roleGroup) : [];
    if (speakBtn) { speakBtn.disabled = ended || !ttsOn || !connected || (!!bootstrap && !roleVoices.length); speakBtn.classList.toggle('on', speechOn); speakBtn.classList.toggle('off', !speechOn); speakBtn.setAttribute('aria-pressed', String(speechOn)); }
    if (speakLabel) speakLabel.textContent = !ttsOn ? '语音不可用' : (bootstrap && !roleVoices.length ? '该角色暂无音色' : (speechOn ? '播报开' : '播报关'));
    if (ended) { if (interruptBtn) interruptBtn.disabled = true; if (sendBtn) sendBtn.disabled = true; if (input) input.disabled = true; return; }
    if (interruptBtn) {
      const active = !!(session && session.getActiveTurn && session.getActiveTurn());
      const busy = !!(currentView && ['preparing', 'streaming', 'tts_preparing', 'speaking', 'interrupting'].includes(currentView.state));
      interruptBtn.disabled = !(connected && (active || busy));
    }
    if (sendBtn) sendBtn.disabled = !connected;
    if (input) input.disabled = !connected;
    updateHalfDuplex();
  }
  function renderFlow(view) {
    if (!view) return;
    const roleName = (window.__psycheRoleName && window.__psycheRoleName()) || '普绪喀';
    const lines = view.replyProgress?.lines || [];
    const streamed = view.streaming ? (view.streamText || '') : '';
    let prevText = '', curText = '', meta = '', barPct = 0, speaking = false;
    let textOnly = false;
    let streaming = false;
    if (lines.length) {
      const started = lines.findIndex((l) => l.status === 'started');
      const done = lines.filter((l) => l.status === 'ended' || l.status === 'shown').length;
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
        barPct = Math.min(92, Math.max(12, Math.round(done / Math.max(1, lines.length + (tail ? 1 : 0)) * 100)));
        meta = roleName + ' · 文字生成中' + (tail ? ' · 第 ' + (lines.length + 1) + ' 句' : '');
        streaming = true;
      } else {
        const cur = started >= 0 ? started : 0;
        const before = lines.slice(0, cur).filter((l) => l.text);
        prevText = before.length ? before[before.length - 1].text : '';
        curText = line ? line.text : '';
        speaking = !!(line && line.status === 'started');
        barPct = Math.round(done / lines.length * 100);
        const zh = { started: '正在说', queued: '准备中', pending: '准备中', ended: '已播完', shown: '已显示', cancelled: '已打断', failed: '语音失败 · 仅字幕' }[line?.status] || '准备中';
        meta = roleName + ' · 第 ' + (cur + 1) + ' 句 / 共 ' + lines.length + ' 句 · ' + zh;
      }
    } else if (streamed) {
      curText = streamed;
      meta = roleName + ' · 文字生成中';
      barPct = 16;
      streaming = true;
    } else if (view.caption) { curText = view.caption; meta = roleName + ' · 字幕'; }
    if (view.transcriptDraft) prevText = '你：' + view.transcriptDraft;
    else if (view.transcript) prevText = '你：' + view.transcript;
    flowPrev.textContent = prevText;
    flowMeta.textContent = meta || roleName + ' · 等待回应';
    flowBar.style.width = barPct + '%';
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
    ttsOn = !!(data.features && data.features.tts);
    const roleId = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const group = window.__psycheRoleGroup ? window.__psycheRoleGroup(roleId) : 'female';
    const allowed = window.__psycheLiveVoices.list(roleId, group);
    voiceId = allowed.some((v) => v[0] === data.voice) ? data.voice : (allowed[0]?.[0] || null);
    updateDock();
  }
  function onStatus(state, message) {
    if (ended) return;
    if (state === 'online') {
      connected = true; everConnected = true;
      if (brand) brand.textContent = '会话已连接';
      if (brandDot) brandDot.className = 'dot';
      if (input) input.placeholder = '说说你此刻的想法…';
    } else if (state === 'offline') {
      connected = false;
      if (brand) brand.textContent = '连接中断 · 重连中';
      if (brandDot) brandDot.className = 'dot off';
      if (input) input.placeholder = '连接中断，正在重连…';
      if (stateText) stateText.textContent = '重连中';
      if (stateDot) stateDot.className = 'dot thinking';
    } else if (state === 'connecting') {
      if (brand && !everConnected) brand.textContent = '连接中…';
    }
    updateDock();
  }
  function onView(next) {
    if (ended) return;
    currentView = next;
    if (avatarCtl) avatarCtl.setView(next);
    if (window.__psycheSceneLife) window.__psycheSceneLife.setDialogueState(next.state);
    if (next.connected && !connected) { connected = true; if (brand) brand.textContent = '会话已连接'; if (brandDot) brandDot.className = 'dot'; }
    if (next.transcriptDraft || next.transcript) asrFinal = false;
    renderState(next);
    renderFlow(next);
    updateDock();
  }
  function onEvent(event, result) {
    if (result !== 'handle') return;
    if (event.type === 'transcript' && event.is_final && event.text && !seenInputs.has(event.input_id)) {
      seenInputs.add(event.input_id);
      conversation.push({ role: 'user', text: event.text });
    }
    if (event.type === 'reply.text' && event.text) conversation.push({ role: 'assistant', text: event.text });
    if (event.type === 'reply.text') greeting = event.reason === 'greeting' || greeting;
    if (event.type === 'turn.state' && event.state === 'speaking') greeting = false;
    if (event.type === 'transcript' && event.is_final) { asrFinal = true; setTimeout(() => { asrFinal = false; if (currentView) renderState(currentView); }, 900); }
    if (event.type === 'session.error') {
      lastError = event.code || 'MODEL_ERROR';
      toast('会话提示', event.message || event.code || '服务暂时不可用');
      if (currentView) renderState(currentView);
      setTimeout(() => { lastError = ''; if (currentView) renderState(currentView); }, 2600);
    }
    if (event.type.startsWith('memory.')) { memoryView?.apply(event); if (event.type === 'memory.propose') toast('有一条待确认的记忆', '打开「我的档案」确认保存或丢弃。'); }
  }

  function bind(conn, getSession, getBootstrap) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim(); if (!text) return;
      if (!connected) { toast('尚未连接会话', '连接恢复后再发送，输入内容已保留。'); return; }
      if (autoListen && currentView && ['speaking', 'tts_preparing', 'preparing'].includes(currentView.state)) {
        forceListen = true; updateHalfDuplex();
      }
      const context = {
        scene_id: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : undefined,
        discovered: window.__psyche && window.__psyche.discovered ? window.__psyche.discovered() : [],
      };
      const ok = conn.submit(text, context);
      if (ok === false) { toast('发送失败', '连接暂不可用，输入内容已保留。'); return; }
      input.value = '';
    });
    micBtn.addEventListener('click', () => { const box = $('microphone'); if (!$('microphone-option').hidden) box.click(); setTimeout(updateDock, 60); });
    camBtn.addEventListener('click', () => { const box = $('camera'); if (!$('camera-option').hidden) box.click(); setTimeout(updateDock, 60); });
    $('microphone')?.addEventListener('change', updateDock);
    $('camera')?.addEventListener('change', updateDock);
    speakBtn.addEventListener('click', () => {
      const s = getSession(); if (!s || !ttsOn) return;
      const rid = window.__psycheRole ? window.__psycheRole() : 'psyche';
      const rg = window.__psycheRoleGroup ? window.__psycheRoleGroup(rid) : 'female';
      if (!window.__psycheLiveVoices.list(rid, rg).length) { toast('该角色暂无可用音色', '后端没有提供该角色允许的音色，不会用其它角色的声音代替。'); return; }
      const next = !speechOn;
      const applied = s.setVoice(next);
      speechOn = applied === false ? false : next;
      updateDock();
      if (!speechOn && next) toast('浏览器未允许播放语音', '请检查浏览器自动播放权限后重试。');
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

    // caption mode hooks
    $('v4-look').addEventListener('click', () => { toast('看一眼', '当前状态：' + (stateText ? stateText.textContent : '')); });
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
      const status = await closeRemoteSession({ session_id: data.session_id, features: data.features }).catch(() => '本页对话已结束，未能确认服务端关闭状态。');
      ended = true; try { s?.disconnect(); } catch (e) {}
      try { connection?.dispose?.(); } catch (e) {}
      connected = false; speechOn = false;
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
  connection = createConnection({
    catalog,
    mount(data, send) {
      bootstrap = data;
      onBootstrap(data);
      session = mountSession(data, send, {
        startCapture,
        streaming: true,
        sceneContext: () => ({
          scene_id: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : undefined,
          discovered: window.__psyche && window.__psyche.discovered ? window.__psyche.discovered() : [],
        }),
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
        startCapture, nowMs: () => performance.now(), onCameraState() { updateDock(); }, onVisionObservation() {},
        shouldSuppressAudio: () => autoListen && !!halfState && halfState.suppressAudio,
        onMicrophoneState(ok, error) {
          if (ok) { micPermission = 'granted'; micManualOff = false; }
          else if (error) { micPermission = 'denied'; }
          else { micManualOff = true; }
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
  window.addEventListener('pagehide', () => { try { devices?.dispose(); session?.dispose(); } catch (e) {} }, { once: true });
}
