// v4 custom digital human layer.
// Brings the real PR65 portrait system (photo -> dynamic rig, 3D forge, built-in presets)
// into the single Liquid Glass UI. It draws on the v4 #avatar canvas, follows the live
// session pose (mouth / expression / blink / gaze), keeps the v4 role + voice rules in
// sync without ever navigating to the legacy page, and builds versioned avatar records
// (PR67 §15 contract, quality scoring, local save/restore/delete, 2x PNG export).
import { bindPortraits } from '../portraits.mjs';
import { composeAvatarPose, createReflex } from '../reflex.mjs';
import { buildAvatarContract, buildRigManifest, qualitySummary, validateAvatarContract } from './avatar-contract.mjs';
import {
  saveAvatar, listAvatars, deleteAvatar, getAvatar, getCurrentAvatarId, setCurrentAvatarId,
  getCurrentAvatar,
} from './avatar-store.mjs';
import { bindPhotoUpload } from './photo-upload.mjs';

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
  let restoring = false;
  let initializing = false;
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
      const st = $('look-status');
      if (st) st.textContent = id === 'photo' ? '照片 · 本机保存' : '3D 角色 · 本机保存';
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
    if (want === 'custom') setTimeout(() => { try { portraits?.sculptRefresh?.(); } catch (error) {} }, 60);
    try { portraits?.invalidate?.(); } catch (error) {}
  }

  // ------------------------------------------------------------ avatar contract
  function thumbDataUrl(rig) {
    try {
      const thumb = document.createElement('canvas');
      thumb.width = thumb.height = 180;
      rig.thumbnail(thumb.getContext('2d'));
      return thumb.toDataURL('image/png');
    } catch (error) {
      return '';
    }
  }

  function canvasPreview(id) {
    try {
      const el = $(id);
      if (!el || !el.width) return '';
      return el.toDataURL('image/png');
    } catch (error) {
      return '';
    }
  }

  function recipeHash(recipe) {
    const text = JSON.stringify(recipe || {});
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  function buildContractForLook(id) {
    if (id === 'photo') {
      const rig = portraits?.photoRig?.();
      const meta = rig && rig.avatarMeta;
      if (!meta) return null;
      let manifest = meta.rigManifest;
      if (!manifest || manifest.version !== 2) {
        manifest = buildRigManifest({
          source: 'photo',
          canvas: { width: 1086, height: 1448 },
          anchors: meta.anchors || meta.landmarks?.anchors || {},
          landmarks: meta.landmarks || {},
          rig: { type: manifest?.type || 'pr65-webgl2' },
          textures: [{ role: 'face', width: meta.landmarks?.width || 1086, height: meta.landmarks?.height || 1448, format: 'image/png' }],
          extra: manifest?.calibration ? { calibration: manifest.calibration } : {},
        });
      }
      return buildAvatarContract({
        avatarId: meta.avatarId || ('local-photo-' + Date.now().toString(36)),
        source: 'photo',
        sourceImage: meta.sourceImage || meta.transparentAsset || '',
        previewImage: thumbDataUrl(rig),
        transparentAsset: meta.transparentAsset || meta.sourceImage || '',
        landmarks: meta.landmarks || {},
        rigManifest: manifest,
        quality: meta.quality || {},
      });
    }
    if (id === 'custom') {
      let recipe = null;
      try { recipe = JSON.parse(localStorage.getItem('psyche-forge-v1') || 'null'); } catch (error) {}
      const manifest = buildRigManifest({
        source: 'sculpt',
        canvas: { width: 1060, height: 600 },
        rig: { type: 'humanforge', storageKey: 'psyche-forge-v1', recipe },
        recipe,
        textures: [{ role: 'canvas', width: 1060, height: 600, format: 'canvas' }],
        extra: { qualityApplicable: false },
      });
      if (!recipe) return null;
      return buildAvatarContract({
        avatarId: 'local-sculpt-' + recipeHash(recipe),
        source: 'sculpt',
        previewImage: canvasPreview('human-stage'),
        rigManifest: manifest,
        quality: {},
      });
    }
    if (PRESETS.includes(id)) {
      const manifest = buildRigManifest({
        source: 'preset',
        canvas: { width: 1086, height: 1448 },
        rig: { type: 'canvas-preset' },
        base: id,
        textures: [{ role: 'canvas', width: 1086, height: 1448, format: 'canvas' }],
        extra: { qualityApplicable: false },
      });
      return buildAvatarContract({
        avatarId: 'preset-' + id, source: 'preset',
        rigManifest: manifest, quality: {},
      });
    }
    return null;
  }

  function updateQualityNote(id) {
    const el = $('avatar-quality');
    if (!el) return;
    if (id === 'photo') {
      const rig = portraits?.photoRig?.();
      const meta = rig && rig.avatarMeta;
      const manual = meta?.detection?.manual ? '四点人工校正（自动检测未通过） · ' : '';
      el.textContent = meta ? manual + '形象质量：' + qualitySummary(meta.quality)
        + ((meta.qualityIssues && meta.qualityIssues.length) ? ' · ' + meta.qualityIssues.join('；') : '') : '';
    } else if (id === 'custom') {
      el.textContent = '3D 角色：本机配方已保存；2× 导出包含当前渲染画面。';
    } else if (PRESETS.includes(id)) {
      el.textContent = '内置形象：' + id + '（预置动态形象）';
    } else {
      el.textContent = '';
    }
  }

  async function persistSelected(id) {
    if (restoring) { updateQualityNote(id); return; }
    if (id === 'photo' || id === 'custom') {
      const record = buildContractForLook(id);
      if (!record || !validateAvatarContract(record).ok) { updateQualityNote(id); return; }
      try {
        const previous = await getAvatar(record.avatarId).catch(() => null);
        const sourceLabel = record.source === 'photo' ? '照片动态形象' : '3D 角色';
        await saveAvatar({
          ...record,
          baseId: record.source,
          label: (record.rigManifest && record.rigManifest.type === 'manual-4pt') ? '人工校正形象' : sourceLabel,
          createdAt: previous?.createdAt || Date.now(),
          updatedAt: Date.now(),
          version: previous?.version || 1,
        });
        setCurrentAvatarId(record.avatarId);
      } catch (error) {
        console.warn('保存自定义形象到本机失败', error);
        if (window.__psycheToast) window.__psycheToast({ title: '形象未保存到本机', body: '当前页面仍可使用；本机存储不可用或空间不足。' });
      }
      updateQualityNote(id);
      refreshSavedList();
    } else {
      setCurrentAvatarId(null);
      updateQualityNote(id);
    }
  }

  async function restorePhotoRecord(record) {
    if (!record || record.source !== 'photo' || !record.transparentAsset) return false;
    const manual = record.rigManifest?.type === 'manual-4pt';
    if (!manual && !record.landmarks?.points) return false;
    try {
      const image = new Image();
      image.src = record.transparentAsset;
      await image.decode();
      const width = record.landmarks?.width || 1086;
      const height = record.landmarks?.height || 1448;
      const source = document.createElement('canvas');
      source.width = width;
      source.height = height;
      source.getContext('2d').drawImage(image, 0, 0, width, height);
      let rig;
      let manifest = record.rigManifest;
      if (manual) {
        const { createCalibratedPortrait, manualRigManifest } = await import('./photo-calibrate.mjs');
        const anchors = record.rigManifest?.calibration?.anchors || record.anchors || record.landmarks?.anchors || {};
        rig = createCalibratedPortrait(source, anchors);
        if (!manifest || manifest.version !== 2) {
          manifest = manualRigManifest(anchors, { width: 1086, height: 1448 }, { width, height });
        }
      } else {
        const [{ createPortrait }, vision] = await Promise.all([
          import('../portrait-rig.mjs'),
          import('../forge/models/vision_bundle.mjs'),
        ]);
        rig = createPortrait(source, record.landmarks.points, vision.FaceLandmarker);
        if (!manifest || manifest.version !== 2) {
          manifest = buildRigManifest({
            source: 'photo', canvas: { width: 1086, height: 1448 },
            anchors: record.landmarks.anchors || {},
            landmarks: record.landmarks,
            rig: { type: manifest?.type || 'pr65-webgl2' },
          });
        }
      }
      rig.avatarMeta = {
        avatarId: record.avatarId,
        landmarks: record.landmarks || {}, anchors: record.anchors || record.landmarks?.anchors || {},
        quality: record.quality || {},
        qualityIssues: manual ? ['自动检测未通过，已使用四点人工校正（未测项目记 0）'] : [],
        detection: manual ? { manual: true, checks: { mouthRig: true } } : { manual: false },
        transparentAsset: record.transparentAsset,
        sourceImage: record.sourceImage || record.transparentAsset,
        rigManifest: manifest,
      };
      restoring = true;
      try { portraits.restorePhoto(rig); } finally { restoring = false; }
      return true;
    } catch (error) {
      console.warn('恢复照片形象失败', error);
      return false;
    }
  }

  function refreshSavedList() {
    const wrap = $('saved-avatars');
    const grid = $('saved-grid');
    if (!wrap || !grid) return;
    Promise.resolve(listAvatars()).then((records) => {
      const saved = (records || []).filter((r) => r && (r.source === 'photo' || r.source === 'sculpt'));
      grid.replaceChildren();
      wrap.hidden = saved.length === 0;
      for (const record of saved) {
        const card = document.createElement('div');
        card.className = 'saved-card';
        const thumb = document.createElement('span');
        thumb.className = 'thumb';
        if (record.previewImage) {
          const img = document.createElement('img');
          img.src = record.previewImage;
          img.alt = '';
          thumb.append(img);
        }
        const meta = document.createElement('span');
        meta.className = 'meta';
        const title = document.createElement('b');
        const when = record.createdAt ? new Date(record.createdAt).toLocaleDateString('zh-CN') : '';
        const base = record.label || (record.rigManifest?.type === 'manual-4pt' ? '人工校正形象'
          : record.source === 'photo' ? '照片动态形象' : '3D 角色');
        title.textContent = base;
        const sub = document.createElement('small');
        sub.textContent = (when ? when + ' · ' : '') + (record.source === 'photo'
          ? qualitySummary(record.quality) : '本机 3D 配方');
        meta.append(title, sub);
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.textContent = '恢复';
        restore.addEventListener('click', async () => {
          if (record.source === 'photo') {
            const ok = await restorePhotoRecord(record);
            if (ok) setCurrentAvatarId(record.avatarId);
            else if (window.__psycheToast) window.__psycheToast({ title: '恢复失败', body: '缺少人像模型或本机档案不可用。' });
          } else {
            try {
              if (record.rigManifest?.recipe) {
                localStorage.setItem('psyche-forge-v1', JSON.stringify(record.rigManifest.recipe));
                localStorage.setItem('psyche-avatar-preset-v1', 'custom');
                setCurrentAvatarId(record.avatarId);
                location.reload();
                return;
              }
            } catch (error) {}
            if (window.__psycheToast) window.__psycheToast({ title: '无法恢复 3D 角色', body: '保存的 3D 配方不可用，请重新创建。' });
          }
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '删除';
        remove.addEventListener('click', async () => {
          try { await deleteAvatar(record.avatarId); } catch (error) {}
          if (getCurrentAvatarId() === record.avatarId) setCurrentAvatarId(null);
          if (record.source === 'sculpt') {
            try {
              localStorage.removeItem('psyche-forge-v1');
              localStorage.removeItem('psyche-avatar-preset-v1');
            } catch (error) {}
            try { portraits?.sculptReset?.(); } catch (error) {}
            if (canvas.dataset.look === 'custom') portraits.select('psyche');
            portraits?.invalidate?.();
          } else if (canvas.dataset.look === 'photo' && !$('remove-photo')?.hidden) {
            $('remove-photo')?.click();
          }
          refreshSavedList();
        });
        card.append(thumb, meta, restore, remove);
        grid.append(card);
      }
    }).catch(() => { wrap.hidden = true; });
  }

  function exportCurrentAvatar() {
    const look = canvas.dataset.look;
    const source = look === 'custom' ? $('human-stage') : canvas;
    if (!source || !source.width || !source.height) {
      if (window.__psycheToast) window.__psycheToast({ title: '暂时无法导出', body: '当前形象尚未渲染完成。' });
      return;
    }
    const out = document.createElement('canvas');
    const scale = 2;
    out.width = source.width * scale;
    out.height = source.height * scale;
    const outCtx = out.getContext('2d');
    outCtx.imageSmoothingEnabled = true;
    outCtx.imageSmoothingQuality = 'high';
    outCtx.drawImage(source, 0, 0, out.width, out.height);
    out.toBlob((blob) => {
      if (!blob) {
        if (window.__psycheToast) window.__psycheToast({ title: '导出失败', body: '浏览器未能生成 PNG。' });
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'psyche-avatar-' + (look || 'preset') + '-2x.png';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      if (window.__psycheToast) window.__psycheToast({ title: '已导出 2× PNG', body: out.width + '×' + out.height + ' · 透明背景' });
    }, 'image/png');
  }

  function openCustom() {
    if (!dialog) return;
    document.querySelectorAll('#stage > .popover').forEach((p) => { p.hidden = true; });
    if (settings) settings.open = true;
    if (!dialog.open) dialog.showModal();
    updateQualityNote(canvas.dataset.look);
    refreshSavedList();
    draw(performance.now());
  }

  try {
    portraits = bindPortraits({
      canvas,
      render: () => draw(performance.now()),
      appearance: $('avatar-appearance'),
      onSelect(id) {
        if (!ready || initializing) return;
        syncRoleFromLook(id);
        persistSelected(id);
      },
    });
  } catch (error) {
    console.warn('自定义数字人初始化失败', error);
    const status = $('look-status');
    if (status) status.textContent = '形象系统初始化失败';
    return null;
  }

  // Phase 3: v4 uses the new upload wizard (preview -> detection steps -> confirm
  // or four-point calibration) instead of the legacy one-button dialog.
  try {
    const oldChoose = $('choose-photo');
    if (oldChoose && portraits) {
      const fresh = oldChoose.cloneNode(true);
      oldChoose.replaceWith(fresh);
      bindPhotoUpload({
        trigger: fresh,
        apply: (rig) => { try { portraits.restorePhoto(rig); } catch (error) { rig.dispose?.(); throw error; } },
        onNotice: (info) => {
          if (window.__psycheTelemetry) window.__psycheTelemetry.log('avatar', info?.kind || 'photo-applied', {});
        },
      });
    }
  } catch (error) {
    console.warn('照片上传向导初始化失败，保留旧流程', error);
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
  $('export-avatar')?.addEventListener('click', exportCurrentAvatar);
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
  async function restoreInitial() {
    initializing = true;
    const finish = () => { initializing = false; };
    const role = window.__psycheRole ? window.__psycheRole() : 'psyche';
    if (role !== 'custom') {
      setCurrentAvatarId(null);
      requestLook(role);
      updateQualityNote(role);
      refreshSavedList();
      finish();
      return;
    }
    // First try a locally saved photo avatar (browser-local IndexedDB).
    const saved = await getCurrentAvatar().catch(() => null);
    if (saved && saved.source === 'photo') {
      restoring = true;
      const ok = await restorePhotoRecord(saved);
      restoring = false;
      if (ok) {
        const st = $('look-status'); if (st) st.textContent = '照片 · 本机保存';
        updateQualityNote('photo');
        refreshSavedList();
        finish();
        return;
      }
      if (window.__psycheToast) {
        window.__psycheToast({ title: '照片形象恢复失败', body: '缺少人像模型或本机档案不可用；已保存的形象仍保留在自定义面板。' });
      }
    }
    // Otherwise wait for bindPortraits' own saved 3D forge restore.
    let savedForge = false, pref = null;
    try {
      savedForge = !!localStorage.getItem('psyche-forge-v1');
      pref = localStorage.getItem('psyche-avatar-preset-v1');
    } catch (error) {}
    const expect3d = (saved && saved.source === 'sculpt' && savedForge) || (savedForge && pref === 'custom');
    const deadline = performance.now() + (expect3d ? 6000 : 500);
    const check = () => {
      const look = canvas.dataset.look;
      if (look === 'photo' || look === 'custom') { syncRoleFromLook(look); updateQualityNote(look); refreshSavedList(); finish(); return; }
      if (!expect3d || performance.now() > deadline) {
        const fallback = PRESETS.includes(look) ? look : 'psyche';
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        if (window.__psycheToast) {
          window.__psycheToast(expect3d
            ? { title: '自定义形象未载入', body: '3D 形象未能从本机恢复，已切回默认角色；可在「角色 → 自定义数字人」重新创建。' }
            : { title: '自定义形象未载入', body: '上次的自定义形象不在此浏览器中，已切回默认角色。' });
        }
        updateQualityNote(fallback);
        refreshSavedList();
        finish();
        return;
      }
      setTimeout(check, 120);
    };
    setTimeout(check, 120);
  }
  restoreInitial();

  function glance() {
    if (!portraits) return false;
    const now = performance.now();
    reflex.observe({ quality: 'good', events: [{ kind: 'smile_onset' }] }, now);
    reflex.blink(now);
    draw(now);
    return true;
  }

  function observeVision(entry) {
    if (!portraits || !entry) return;
    if (reflex.observe(entry, performance.now())) draw(performance.now());
  }

  return {
    setView(view) { liveView = view || null; },
    onRole,
    openCustom,
    exportCurrentAvatar,
    glance,
    observeVision,
  };
}
