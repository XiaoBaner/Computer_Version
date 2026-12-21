// v4 custom digital human layer.
// Brings the real PR65 portrait system (photo -> dynamic rig, 3D forge, built-in presets)
// into the single Liquid Glass UI. It draws on the v4 #avatar canvas, follows the live
// session pose (mouth / expression / blink / gaze), and keeps the v4 role + voice rules
// in sync without ever navigating to the legacy page.
import { bindPortraits } from '../portraits.mjs';
import { composeAvatarPose, createReflex } from '../reflex.mjs';

const $ = (id) => document.getElementById(id);
const PRESETS = ['psyche', 'lin', 'tang', 'he', 'yu', 'qiu'];
const IDLE_VIEW = { state: 'ready', expression: 'neutral', mouth: 'closed', playback: null, voiceQueued: false };

export function initAvatar() {
  const canvas = $('avatar');
  const stage = $('stage');
  const dialog = $('custom-dialog');
  if (!canvas || canvas.tagName !== 'CANVAS' || !stage) return null;
  const ctx = canvas.getContext('2d');
  canvas.width = 1086;
  canvas.height = 1448;

  const settings = dialog ? dialog.querySelector('.settings') : null;
  const reflex = createReflex();
  let portraits = null;
  let liveView = null;
  let ready = false;
  let lastCustom = 'custom';
  let wanted = null;
  let blinkTimer = 0;
  let lastPointer = 0;

  function draw(now = performance.now()) {
    if (!portraits) return;
    const local = reflex.pose(now);
    const pose = composeAvatarPose(liveView || IDLE_VIEW, local);
    const reduced = stage.classList.contains('reduce-motion');
    portraits.draw(ctx, { ...pose, motionLevel: reduced ? 'reduce' : 'full', natural: true });
  }

  function syncRoleFromLook(id) {
    if (!id) return;
    if (id === 'photo' || id === 'custom') {
      lastCustom = id;
      if (window.__psycheSetRole) window.__psycheSetRole('custom', { fromAvatar: true, customKind: id === 'photo' ? 'photo' : '3d' });
    } else if (window.__psycheSetRole) {
      window.__psycheSetRole(id, { fromAvatar: true });
    }
  }

  function requestLook(id, attempt = 0) {
    if (!portraits) return;
    wanted = id;
    if (canvas.dataset.look === id) return;
    portraits.select(id);
    if (canvas.dataset.look !== id && attempt < 40) {
      setTimeout(() => {
        if (wanted === id && canvas.dataset.look !== id) requestLook(id, attempt + 1);
      }, 120);
    }
  }

  function onRole(id, role, opts = {}) {
    if (!portraits) return;
    if (opts.fromAvatar) return;
    let want = id;
    if (id === 'custom') {
      const cur = canvas.dataset.look;
      want = cur === 'photo' || cur === 'custom' ? cur : lastCustom;
    }
    requestLook(want);
  }

  function openCustom() {
    if (!dialog) return;
    document.querySelectorAll('#stage > .popover').forEach((p) => { p.hidden = true; });
    if (settings) settings.open = true;
    if (!dialog.open) dialog.showModal();
    draw(performance.now());
  }

  try {
    portraits = bindPortraits({
      canvas,
      render: () => draw(performance.now()),
      appearance: $('avatar-appearance'),
      onSelect(id) {
        if (ready) syncRoleFromLook(id);
      },
    });
  } catch (error) {
    console.warn('自定义数字人初始化失败', error);
    const status = $('look-status');
    if (status) status.textContent = '形象系统初始化失败';
    return null;
  }

  // --- custom dialog (stays inside v4; never navigates to the legacy page) ---
  dialog?.querySelector('[data-custom-close]')?.addEventListener('click', () => dialog.close());
  dialog?.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  dialog?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (dialog.open) dialog.close();
    }
  }, true);
  // bindPortraits treats .settings as the legacy dropdown and closes it on outside clicks
  // or after saving a portrait. Inside the v4 dialog it is always expanded.
  settings?.addEventListener('toggle', () => {
    if (dialog?.open && !settings.open) settings.open = true;
  });
  window.__psycheOpenCustom = openCustom;

  // --- blink + pointer gaze + frame driver ---
  function scheduleBlink() {
    clearTimeout(blinkTimer);
    blinkTimer = setTimeout(() => {
      if (!document.hidden) reflex.blink(performance.now());
      scheduleBlink();
    }, 2600 + Math.random() * 3200);
  }
  stage.addEventListener('pointermove', (event) => {
    const now = performance.now();
    if (now - lastPointer < 70 || stage.classList.contains('reduce-motion')) return;
    lastPointer = now;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width - .5) * 2));
    const ny = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height - .5) * 2));
    reflex.observe({ gaze: { x: nx * .38, y: ny * .22 } }, now);
  });
  stage.addEventListener('pointerleave', () => {
    reflex.observe({ gaze: { x: 0, y: 0 } }, performance.now());
  });
  scheduleBlink();
  (function frame() {
    if (!document.hidden) draw(performance.now());
    requestAnimationFrame(frame);
  })();

  // --- restore the v4 role selection into the portrait choices ---
  ready = true;
  const role = window.__psycheRole ? window.__psycheRole() : 'psyche';
  if (role === 'custom') {
    let savedForge = false, pref = null;
    try {
      savedForge = !!localStorage.getItem('psyche-forge-v1');
      pref = localStorage.getItem('psyche-avatar-preset-v1');
    } catch (error) {}
    const expect3d = savedForge && pref === 'custom';
    const deadline = performance.now() + (expect3d ? 6000 : 600);
    const check = () => {
      const look = canvas.dataset.look;
      if (look === 'photo' || look === 'custom') { syncRoleFromLook(look); return; }
      if (!expect3d || performance.now() > deadline) {
        const fallback = PRESETS.includes(look) ? look : 'psyche';
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        if (window.__psycheToast) {
          window.__psycheToast(expect3d
            ? { title: '自定义形象未载入', body: '3D 形象未能从本机恢复，已切回默认角色；可在「角色 → 自定义数字人」重新创建。' }
            : { title: '照片形象仅本页有效', body: '刷新后需要重新选择照片；已切回默认角色。' });
        }
        return;
      }
      setTimeout(check, 120);
    };
    setTimeout(check, 120);
  } else {
    requestLook(role);
  }

  return {
    setView(view) { liveView = view || null; },
    onRole,
    openCustom,
  };
}
