// v4 custom digital human layer.
// Brings the real PR65 portrait system (photo -> dynamic rig, 3D forge, built-in presets)
// into the single Liquid Glass UI. It draws on the v4 #avatar canvas, follows the live
// session pose (mouth / expression / blink / gaze), keeps the v4 role + voice rules in
// sync without ever navigating to the legacy page, and builds versioned avatar records
// (PR67 §15 contract, quality scoring, local save/restore/delete, 2x PNG export).
import { bindPortraits } from '../portraits.mjs';
import { composeAvatarPose, createReflex } from '../reflex.mjs';
import { buildAvatarContract, buildRigManifest, live2dRestoreGate, photoRestoreGate, qualitySummary, validateAvatarContract } from './avatar-contract.mjs';
import { locateIllustrationFace } from './illustration-landmarks.mjs';
import { calibrationError } from './illustration-geometry.mjs';
import { LIVE2D_MOTION_MODEL, createLive2DRig, DEFAULT_LIVE2D_ANCHORS, normalizeLive2DAnchors } from './live2d.mjs';
import { bindLive2DUpload } from './live2d-upload.mjs';
import {
  saveAvatar, saveAvatarWithStatus, listAvatars, deleteAvatar, getAvatar, getCurrentAvatarId, setCurrentAvatarId,
  getCurrentAvatar, getCurrentAvatarState, getAvatarRaw, listAvatarLibrary, migrateAvatarStore,
  persistAvatarSelection, createSelectionGate, subscribeAvatarStore,
  isAvatarDeleted, isAvatarQuarantined, getAvatarQuarantine,
} from './avatar-store.mjs';
import { bindPhotoUpload } from './photo-upload.mjs';
import { preparePhotoRestore } from './photo-restore.mjs';
import { RENDER_ERROR_CODES, normalizeRenderError } from './avatar-errors.mjs';

const $ = (id) => document.getElementById(id);
const PRESETS = ['psyche', 'lin', 'tang', 'he', 'yu', 'qiu'];
const IDLE_VIEW = { state: 'ready', expression: 'neutral', mouth: 'closed', playback: null, voiceQueued: false };
const QUARANTINE_TEXT = Object.freeze({
  unsupported_version: '不支持的版本，无法验证',
  invalid_contract: '结构校验未通过',
  unverifiable_photo: '缺少可验证的抠图或口型证据',
  unverifiable_live2d: '缺少可验证的 立绘图片资产或锚点',
  invalid_recipe: '旧配方结构不可验证',
  invalid_recipe_key: '旧配方含未知项目',
  invalid_recipe_number: '旧配方数值异常',
  invalid_recipe_value: '旧配方值类型异常',
  illegal_recipe_path: '旧配方含非法路径',
  migration_unverified: '迁移回读校验失败',
  invalid_structure: '记录结构损坏',
});

/**
 * Prompt classification for a persisted selection outcome. Keeps "record saved"
 * and "default pointer persisted" strictly separate.
 */
export function selectionOutcomeNotice(outcome) {
  if (!outcome) return null;
  if (outcome.kind === 'stale-skipped' || outcome.kind === 'stale-deleted' || outcome.stale) return null;
  if (!outcome.recordSaved) {
    return {
      kind: 'save-failed', title: '形象未保存到本机',
      body: '当前页面仍可使用；本机存储不可用或空间不足。',
    };
  }
  if (!outcome.defaultPersisted) {
    return {
      kind: 'saved-not-default', title: '形象已保存，但未能设为默认',
      body: '档案已写入本机，但浏览器拒绝保存默认选择；刷新后可能回到之前的形象。可重新选择重试。',
    };
  }
  return null;
}

/** Emit the classified notice and telemetry; returns the notice for callers. */
export function applySelectionOutcome(outcome, views = {}) {
  const notice = selectionOutcomeNotice(outcome);
  const toast = views.toast || (typeof window !== 'undefined' ? window.__psycheToast : null);
  const telemetry = views.telemetry || (typeof window !== 'undefined' ? window.__psycheTelemetry : null);
  if (notice && typeof toast === 'function') toast({ title: notice.title, body: notice.body });
  if (telemetry) {
    const log = typeof telemetry === 'function' ? telemetry : telemetry.log;
    if (typeof log === 'function') {
      log.call(telemetry, 'avatar', notice ? notice.kind : (outcome && outcome.kind) || 'unknown', {
        recordSaved: !!(outcome && outcome.recordSaved),
        defaultPersisted: !!(outcome && outcome.defaultPersisted),
        recordId: outcome && outcome.recordId || null,
      });
    }
  }
  return notice;
}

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
  let lastTurnBlink;
  let lastPointer = 0;
  const selectionGate = createSelectionGate();
  const restoreEpoch = { value: 0 };
  let lastStorage = null;
  let lastRenderError = null;
  let lastRestoreFailure = null;
  let currentPhotoId = null;
  let currentLive2DId = null;
  let restoreRetryCount = 0;
  let handlingRenderFailure = false;

  function setLookStatus(text, data = {}) {
    const st = $('look-status');
    if (!st) return;
    st.textContent = text || '';
    if (data.errorCode) st.dataset.errorCode = data.errorCode; else delete st.dataset.errorCode;
    if (data.fallback) st.dataset.fallback = data.fallback; else delete st.dataset.fallback;
    st.dataset.saved = data.saved ? 'true' : 'false';
    if (data.mode) st.dataset.mode = data.mode; else delete st.dataset.mode;
  }

  function storageNodes() {
    return { status: $('avatar-storage-status'), retry: $('avatar-save-retry') };
  }

  function showStorageStatus(result) {
    const { status, retry } = storageNodes();
    if (!status) return;
    const settingsNode = $('custom-dialog')?.querySelector('.settings');
    if (settingsNode && !settingsNode.open) settingsNode.open = true;
    status.hidden = false;
    status.textContent = result.message || '';
    status.dataset.mode = result.mode || 'none';
    status.dataset.saved = result.saved ? 'true' : 'false';
    status.dataset.verified = result.verified ? 'true' : 'false';
    status.dataset.errorCode = result.errorCode || '';
    if (result.counts && status.dataset) {
      status.dataset.beforeIdb = String(result.counts.before?.idb ?? '');
      status.dataset.beforeLocal = String(result.counts.before?.local ?? '');
      status.dataset.afterIdb = String(result.counts.after?.idb ?? '');
      status.dataset.afterLocal = String(result.counts.after?.local ?? '');
    }
    if (retry) retry.hidden = !(result.persistRequested && !result.saved);
  }

  function hideStorageStatus() {
    const { status, retry } = storageNodes();
    if (status) status.hidden = true;
    if (retry) retry.hidden = true;
  }

  function clearRenderErrorUI() {
    lastRenderError = null;
    const text = $('avatar-render-error');
    if (text) { text.hidden = true; text.textContent = ''; delete text.dataset.errorCode; }
    const retry = $('avatar-render-retry');
    if (retry) retry.hidden = true;
    if (stage?.dataset) { delete stage.dataset.renderError; delete stage.dataset.avatarFallback; }
  }

  function renderFailureState(code, message, fallback = 'psyche', extra = {}) {
    lastRenderError = {
      code, message: message || '', fallbackTarget: fallback,
      retryCount: restoreRetryCount, autoRetries: 0, at: Date.now(), ...extra,
    };
    const text = $('avatar-render-error');
    if (text) {
      text.hidden = false;
      text.textContent = (message || '形象渲染失败。') + ' 已回退到内置角色：' + fallback + '。';
      text.dataset.errorCode = code;
      text.dataset.fallback = fallback;
    }
    const retry = $('avatar-render-retry');
    const pointerId = getCurrentAvatarId();
    if (retry) retry.hidden = !(pointerId && (pointerId === currentPhotoId || pointerId === currentLive2DId));
    if (stage?.dataset) { stage.dataset.renderError = code; stage.dataset.avatarFallback = fallback; }
    setLookStatus('渲染失败（' + code + '）· 已回退内置角色（' + fallback + '）', {
      errorCode: code, fallback, saved: false,
    });
    return lastRenderError;
  }

  function handleRenderError(error, info = {}) {
    if (handlingRenderFailure) return lastRenderError;
    handlingRenderFailure = true;
    try {
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
      if (info.source === 'cubism') {
        lastCustom = 'custom';
        syncRoleFromLook('psyche');
        setLookStatus('模型渲染中断，已切回内置角色。', {saved:false});
        updateQualityNote('psyche');
        return;
      }
      const state = renderFailureState(normalized.code, normalized.message, 'psyche', {
        source: info.source || 'photo',
        avatarId: (info.source === 'live2d' ? currentLive2DId : currentPhotoId) || getCurrentAvatarId() || null,
      });
      if (window.__psycheToast) {
        window.__psycheToast({
          title: '形象渲染中断（' + normalized.code + '）',
          body: '已回退内置角色继续使用；原档案仍保留，可恢复上下文后点击“重试恢复形象”。',
        });
      }
      try { window.__psycheTelemetry?.log?.('avatar', 'render-fallback', { code: normalized.code }); } catch (telemetryError) {}
      updateQualityNote(canvas.dataset.look || 'psyche');
      return state;
    } finally {
      handlingRenderFailure = false;
    }
  }

  function draw(now = performance.now()) {
    if (!portraits) return;
    const local = reflex.pose(now);
    const pose = composeAvatarPose(liveView || IDLE_VIEW, local);
    const reduced = stage.classList.contains('reduce-motion');
    try {
      const fresh = portraits.draw(ctx, { ...pose, now, nod:local.nod, blinkAge:local.blinkAge, blinkDuration:local.blinkDuration, motionLevel: reduced ? 'reduce' : 'full', natural: true });
      if (fresh) window.PsycheLight?.wrap?.(ctx, stage, stage.classList.contains('lit'));
    } catch (error) {
      handleRenderError(error, { source: canvas.dataset.look || 'look' });
    }
  }

  function syncRoleFromLook(id) {
    if (!id) return;
    if (['photo','custom','live2d','cubism'].includes(id)) {
      lastCustom = id;
      const customKind = id === 'custom' ? '3d' : id;
      if (window.__psycheSetRole) window.__psycheSetRole('custom', { fromAvatar: true, customKind });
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
      want = ['photo','custom','live2d','cubism'].includes(cur) ? cur : lastCustom;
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
        sourceImage: '',
        previewImage: thumbDataUrl(rig),
        transparentAsset: meta.transparentAsset || meta.sourceImage || '',
        landmarks: meta.landmarks || {},
        rigManifest: manifest,
        quality: meta.quality || {},
        detection: meta.detection || null,
      });
    }
    if (id === 'live2d') {
      const rig = portraits?.live2dRig?.();
      const meta = rig && rig.avatarMeta;
      if (!meta) return null;
      const width = Number(meta.landmarks?.width) || 690;
      const height = Number(meta.landmarks?.height) || 1215;
      const anchors = normalizeLive2DAnchors(meta.anchors || meta.landmarks?.anchors || DEFAULT_LIVE2D_ANCHORS);
      const landmarks = meta.landmarks || { anchors, width, height };
      let manifest = meta.rigManifest;
      if (!manifest || manifest.version !== 2) {
        manifest = buildRigManifest({
          source: 'live2d',
          canvas: { width: 1086, height: 1448 },
          anchors,
          landmarks,
          rig: { type: 'canvas-live2d', width, height, motion: LIVE2D_MOTION_MODEL },
          textures: [{ role: 'face', width, height, format: 'image/png' }],
          extra: { qualityApplicable: false },
        });
      }
      return buildAvatarContract({
        avatarId: meta.avatarId || ('local-live2d-' + Date.now().toString(36)),
        source: 'live2d',
        sourceImage: '',
        previewImage: thumbDataUrl(rig),
        transparentAsset: meta.transparentAsset || '',
        landmarks,
        rigManifest: manifest,
        quality: meta.quality || {},
        detection: meta.detection || null,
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
    } else if (id === 'live2d') {
      el.textContent = '动态立绘 · 半身取景 · 原图眼睑与唇形跟随对话变化。';
    } else if (id === 'cubism') {
      el.textContent = '本机 Live2D 模型 · 仅本页使用，表情细节取决于模型的参数绑定。';
    } else if (id === 'custom') {
      el.textContent = '3D 角色：本机配方已保存；2× 导出包含当前渲染画面。';
    } else if (PRESETS.includes(id)) {
      el.textContent = '内置形象：' + id + '（预置动态形象）';
    } else {
      el.textContent = '';
    }
  }

  async function persistSelected(id, token = selectionGate.current(), options = {}) {
    if (restoring) { if (selectionGate.isCurrent(token)) updateQualityNote(id); return { ok: false, mode: 'none', reason: 'restoring' }; }
    const persistRequested = options.persistRequested !== false;
    if (id !== 'photo' && id !== 'custom' && id !== 'live2d') {
      if (!selectionGate.isCurrent(token)) return { ok: false, persistRequested: false };
      if (canvas.dataset.avatarId) delete canvas.dataset.avatarId;
      setCurrentAvatarId(null);
      hideStorageStatus();
      lastStorage = null;
      updateQualityNote(id);
      return { ok: false, persistRequested: false };
    }
    const record = buildContractForLook(id);
    if (!record || !validateAvatarContract(record).ok) {
      if (selectionGate.isCurrent(token)) updateQualityNote(id);
      return { ok: false, mode: 'none', saved: false, verified: false, errorCode: 'invalid_contract', persistRequested };
    }
    if (!selectionGate.isCurrent(token)) return { ok: false, stale: true };
    canvas.dataset.avatarId = record.avatarId;
    const kindLabel = id === 'photo' ? '照片' : id === 'live2d' ? '动态立绘' : '3D 角色';
    let previous = null;
    try { previous = await getAvatar(record.avatarId).catch(() => null); } catch (error) {}
    if (!selectionGate.isCurrent(token)) return { ok: false, stale: true };
    const sourceLabel = record.source === 'photo' ? '照片动态形象' : record.source === 'live2d' ? '动态立绘' : '3D 角色';
    const existingEdit = Number(previous?.editVersion) || Number(previous?.version) || 1;
    const payload = {
      ...record,
      baseId: record.source,
      label: (record.source === 'photo' && record.rigManifest && record.rigManifest.type === 'manual-4pt') ? '人工校正形象' : sourceLabel,
      createdAt: previous?.createdAt || Date.now(),
      updatedAt: Date.now(),
      version: 1,
      editVersion: previous ? existingEdit + 1 : 1,
    };
    setLookStatus(kindLabel + ' · 正在保存…', { saved: false, mode: 'pending' });
    const outcome = await persistAvatarSelection(payload, {
      isCurrent: () => selectionGate.isCurrent(token),
      sequence: token,
      startedAt: Date.now(),
    });
    if (!selectionGate.isCurrent(token) || outcome.stale) return outcome;
    if (outcome.kind === 'stale-deleted') {
      if (canvas.dataset.avatarId === record.avatarId) delete canvas.dataset.avatarId;
      refreshSavedList();
      return outcome;
    }
    if (id === 'photo') currentPhotoId = record.avatarId;
    if (id === 'live2d') currentLive2DId = record.avatarId;
    const counts = outcome.counts || null;
    const saved = outcome.recordSaved === true && outcome.verified !== false;
    const defaultOk = outcome.defaultPersisted === true;
    const mode = outcome.mode || (saved ? 'none' : 'none');
    const errorCode = outcome.errorCode || (saved ? (defaultOk ? null : 'default_pointer_not_persisted') : (outcome.error || 'save_failed'));
    const recorded = outcome.record || payload;
    if (saved) {
      const where = mode === 'idb' ? '主库' : '回退存储';
      const statusResult = {
        ok: true, saved: true, verified: outcome.verified !== false, mode,
        errorCode: defaultOk ? null : 'default_pointer_not_persisted',
        errors: outcome.errors || {}, counts, persistRequested: true,
        message: (outcome.message || (mode === 'idb' ? '已保存到本机主库并通过回读校验。' : '主库不可用，已回退保存到本机回退存储并通过回读校验。'))
          + (counts ? '（持久化计数 主库 ' + counts.before.idb + '→' + counts.after.idb
            + ' / 回退 ' + counts.before.local + '→' + counts.after.local + '）' : ''),
      };
      if (defaultOk) {
        setLookStatus(kindLabel + ' · 本机保存（' + where + '，回读通过）', { saved: true, mode });
        showStorageStatus(statusResult);
      } else {
        setLookStatus(kindLabel + ' · 已保存（未设为默认）', { saved: true, mode });
        showStorageStatus({ ...statusResult, message: '档案已写入本机，但未能设为默认；可重新选择重试。' });
      }
      lastStorage = {
        ok: true, mode, verified: outcome.verified !== false, errorCode: defaultOk ? null : 'default_pointer_not_persisted',
        errors: outcome.errors || {}, record: recorded, counts, persistRequested: true,
        at: Date.now(), avatarId: record.avatarId,
      };
      applySelectionOutcome(outcome);
    } else {
      const statusResult = {
        ok: false, saved: false, verified: false, mode: 'none', errorCode,
        errors: outcome.errors || {}, counts, persistRequested: true,
        message: (outcome.message || ('本机保存失败，形象仅在本页使用；错误码 ' + errorCode))
          + (counts ? '（错误码 ' + errorCode + '；主库 ' + counts.before.idb + '→' + counts.after.idb
            + ' / 回退 ' + counts.before.local + '→' + counts.after.local + '）' : ''),
      };
      setLookStatus(kindLabel + ' · 仅本页（未保存到本机：' + errorCode + '）', {
        saved: false, mode: 'none', errorCode,
      });
      showStorageStatus(statusResult);
      lastStorage = {
        ok: false, mode: 'none', verified: false, errorCode,
        errors: outcome.errors || {}, record: recorded, counts, persistRequested: true,
        at: Date.now(), avatarId: record.avatarId, message: statusResult.message,
      };
      applySelectionOutcome(outcome);
    }
    updateQualityNote(id);
    refreshSavedList();
    return {
      ...outcome, ok: saved, saved, mode, verified: outcome.verified !== false,
      errorCode, errors: outcome.errors || {}, counts, record: recorded, persistRequested: true,
    };
  }

  async function retrySave() {
    if (!lastStorage || lastStorage.ok || !lastStorage.record) return lastStorage;
    const record = lastStorage.record;
    const kindLabel = record.source === 'photo' ? '照片' : record.source === 'live2d' ? '动态立绘' : '3D 角色';
    setLookStatus(kindLabel + ' · 正在重试保存…', { saved: false, mode: 'pending' });
    const result = await saveAvatarWithStatus(record);
    const counts = result.counts;
    if (result.ok) {
      setCurrentAvatarId(result.record.avatarId);
      if (record.source === 'photo') currentPhotoId = result.record.avatarId;
      if (record.source === 'live2d') currentLive2DId = result.record.avatarId;
      const where = result.mode === 'idb' ? '主库' : '回退存储';
      setLookStatus(kindLabel + ' · 本机保存（' + where + '，回读通过）', { saved: true, mode: result.mode });
      showStorageStatus({
        ...result, saved: true, verified: true, persistRequested: true,
        message: result.message + '（持久化计数 主库 ' + counts.before.idb + '→' + counts.after.idb
          + ' / 回退 ' + counts.before.local + '→' + counts.after.local + '）',
      });
      lastStorage = {
        ok: true, mode: result.mode, verified: true, errorCode: null, errors: result.errors || {},
        record: result.record, counts, persistRequested: true, at: Date.now(), avatarId: result.record.avatarId,
      };
      if (window.__psycheToast) window.__psycheToast({ title: '已保存到本机', body: '重试保存成功，已通过回读校验（' + where + '）。' });
      updateQualityNote(canvas.dataset.look);
      refreshSavedList();
    } else {
      setLookStatus(kindLabel + ' · 仅本页（保存失败：' + result.errorCode + '）', {
        saved: false, mode: 'none', errorCode: result.errorCode,
      });
      showStorageStatus({
        ...result, saved: false, verified: false, persistRequested: true,
        message: result.message + '（错误码 ' + result.errorCode + '；主库 ' + counts.before.idb + '→' + counts.after.idb
          + ' / 回退 ' + counts.before.local + '→' + counts.after.local + '）',
      });
      lastStorage = {
        ok: false, mode: 'none', verified: false, errorCode: result.errorCode,
        errors: result.errors, record: result.record, counts, persistRequested: true,
        at: Date.now(), avatarId: record.avatarId, message: result.message,
      };
      if (window.__psycheToast) window.__psycheToast({ title: '仍未保存到本机（' + result.errorCode + '）', body: '当前形象仅在本页使用；旧档案保留。' });
    }
    return lastStorage;
  }

  function restoreStillCurrent(record, epoch) {
    return epoch === restoreEpoch.value
      && !isAvatarDeleted(record.avatarId)
      && !isAvatarQuarantined(record.avatarId);
  }

  async function restorePhotoRecord(record, options = {}) {
    const epoch = options.epoch ?? restoreEpoch.value;
    if (!restoreStillCurrent(record, epoch)) return false;
    const gate = photoRestoreGate(record);
    if (!gate.ok) {
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: gate.reason,
        errorCode: gate.reason, message: '本机档案未通过照片准入校验（' + gate.reason + '）。', at: Date.now(),
      };
      return false;
    }
    try {
      // Hold point used by cross-tab deletion tests: abort before loading any
      // render module if the record is deleted while the image is decoding.
      const image = new Image();
      image.src = record.transparentAsset;
      await image.decode();
      if (!restoreStillCurrent(record, epoch)) return false;
    } catch (error) {
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.ASSET_UNVERIFIED);
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: normalized.code,
        errorCode: normalized.code, message: normalized.message, at: Date.now(),
      };
      return false;
    }
    const prepared = await preparePhotoRestore(record);
    if (!prepared.ok) {
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: prepared.reason,
        errorCode: prepared.errorCode || prepared.reason || 'restore_failed',
        message: prepared.message || '', at: Date.now(),
      };
      return false;
    }
    const rig = prepared.rig;
    if (!restoreStillCurrent(record, epoch)) {
      try { rig?.pause?.(); } catch (error) {}
      try { rig?.dispose?.(); } catch (error) {}
      return false;
    }
    rig.avatarMeta = {
      avatarId: record.avatarId,
      landmarks: record.landmarks || {}, anchors: record.anchors || record.landmarks?.anchors || {},
      quality: record.quality || {},
      qualityIssues: Array.isArray(record.detection?.issues) ? record.detection.issues.slice(0, 20) : [],
      detection: record.detection,
      transparentAsset: record.transparentAsset,
      sourceImage: record.sourceImage || record.transparentAsset,
      rigManifest: prepared.manifest,
    };
    if (typeof rig.setErrorHandler === 'function') {
      rig.setErrorHandler((error) => {
        if (portraits?.photoRig?.() === rig) handleRenderError(error, { source: 'photo', fallback: 'psyche' });
      });
    }
    restoring = true;
    try {
      await portraits.restorePhoto(rig, { persist: false });
    } catch (error) {
      try { rig.dispose?.(); } catch (disposeError) {}
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: normalized.code,
        errorCode: normalized.code, message: normalized.message, at: Date.now(),
      };
      return false;
    } finally {
      restoring = false;
    }
    lastRestoreFailure = null;
    currentPhotoId = record.avatarId;
    if (!options.silent) {
      setLookStatus('照片 · 本机保存（已从本机恢复）', { saved: true, mode: 'restored' });
    }
    return true;
  }

  async function applyPhotoCandidate(rig, { persist = false } = {}) {
    try {
      await portraits.restorePhoto(rig, { persist: false });
    } catch (error) {
      throw normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    }
    if (canvas.dataset.look !== 'photo') {
      const renderError = portraits.photoRig?.()?.getRenderError?.() || null;
      throw normalizeRenderError(renderError || new Error('照片形象未能应用'), RENDER_ERROR_CODES.RENDER_FAILED);
    }
    currentPhotoId = rig?.avatarMeta?.avatarId || currentPhotoId;
    clearRenderErrorUI();
    if (!persist) {
      lastStorage = {
        ok: true, mode: 'page', saved: false, verified: false,
        errorCode: null, persistRequested: false, at: Date.now(), avatarId: currentPhotoId,
      };
      setLookStatus('照片 · 仅本页（未保存）', { saved: false, mode: 'page' });
      showStorageStatus({
        message: '照片仅在本页使用，未写入本机档案。', mode: 'page',
        saved: false, verified: false, errorCode: null, persistRequested: false,
      });
      updateQualityNote('photo');
      refreshSavedList();
      return { applied: true, persistRequested: false, saved: false, mode: 'page', verified: false, errorCode: null };
    }
    const result = await persistSelected('photo', selectionGate.begin(), { persistRequested: true });
    return {
      applied: true, persistRequested: true,
      saved: result?.saved === true, mode: result?.mode || 'none',
      verified: result?.verified === true, errorCode: result?.errorCode || null,
      counts: result?.counts,
    };
  }

  async function restoreLive2DRecord(record, options = {}) {
    const epoch = options.epoch ?? restoreEpoch.value;
    if (!restoreStillCurrent(record, epoch)) return false;
    const gate = live2dRestoreGate(record);
    if (!gate.ok) {
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: gate.reason,
        errorCode: gate.reason, message: '本机档案未通过 Live2D 准入校验（' + gate.reason + '）。', at: Date.now(),
      };
      return false;
    }
    let sourceCanvas = null;
    let width = 0, height = 0;
    try {
      const image = new Image();
      image.src = record.transparentAsset;
      await image.decode();
      if (!restoreStillCurrent(record, epoch)) return false;
      width = Number(image.naturalWidth || image.width) || 0;
      height = Number(image.naturalHeight || image.height) || 0;
      if (!(width > 0) || !(height > 0)) throw new Error('立绘图片尺寸无效');
      if (width > 4096 || height > 4096) throw new Error('立绘图片尺寸过大');
      sourceCanvas = document.createElement('canvas');
      sourceCanvas.width = width;
      sourceCanvas.height = height;
      const c2d = sourceCanvas.getContext('2d', { willReadFrequently: true });
      if (!c2d) throw new Error('无法创建 Live2D 画布');
      c2d.drawImage(image, 0, 0, width, height);
    } catch (error) {
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.ASSET_UNVERIFIED);
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: normalized.code,
        errorCode: normalized.code, message: normalized.message, at: Date.now(),
      };
      return false;
    }
    let anchors = normalizeLive2DAnchors(record.landmarks?.anchors || record.rigManifest?.anchors || record.anchors);
    let rig;
    try {
      // Old versions placed anchors using only the image aspect ratio.
      // Re-evaluate those records in memory without editing the original file.
      if (record.rigManifest?.rig?.motion !== LIVE2D_MOTION_MODEL && Math.max(width,height)<=1600) {
        const pixels = sourceCanvas.getContext('2d').getImageData(0,0,width,height);
        const hit = locateIllustrationFace(pixels);
        if (hit && !calibrationError(hit.anchors,width,height)) anchors = hit.anchors;
      }
      const issue = calibrationError(anchors,width,height);
      if (issue) throw new Error(issue);
      rig = createLive2DRig({
        canvas: sourceCanvas,
        anchors,
        avatarId: record.avatarId,
        label: record.label || '动态立绘',
        transparentAsset: record.transparentAsset,
        quality: record.quality || null,
        detection: record.detection || null,
      });
    } catch (error) {
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: normalized.code,
        errorCode: normalized.code, message: normalized.message, at: Date.now(),
      };
      return false;
    }
    if (!restoreStillCurrent(record, epoch)) {
      try { rig.dispose?.(); } catch (error) {}
      return false;
    }
    if (typeof rig.setErrorHandler === 'function') {
      rig.setErrorHandler((error) => {
        if (portraits?.live2dRig?.() === rig) handleRenderError(error, { source: 'live2d', fallback: 'psyche' });
      });
    }
    restoring = true;
    try {
      await Promise.resolve(portraits.restoreLive2D(rig, { persist: false }));
    } catch (error) {
      try { rig.dispose?.(); } catch (disposeError) {}
      const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
      lastRestoreFailure = {
        avatarId: record?.avatarId || null, reason: normalized.code,
        errorCode: normalized.code, message: normalized.message, at: Date.now(),
      };
      return false;
    } finally {
      restoring = false;
    }
    lastRestoreFailure = null;
    currentLive2DId = record.avatarId;
    if (!options.silent) {
      setLookStatus('动态立绘 · 本机保存（已从本机恢复）', { saved: true, mode: 'restored' });
    }
    return true;
  }

  async function applyLive2DCandidate(rig, { persist = true } = {}) {
    try {
      await Promise.resolve(portraits.restoreLive2D(rig, { persist: false }));
    } catch (error) {
      throw normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    }
    if (canvas.dataset.look !== 'live2d') {
      const renderError = portraits.live2dRig?.()?.getRenderError?.() || null;
      throw normalizeRenderError(renderError || new Error('动态立绘未能应用'), RENDER_ERROR_CODES.RENDER_FAILED);
    }
    const avatarId = rig?.avatarMeta?.avatarId || null;
    if (avatarId) canvas.dataset.avatarId = avatarId;
    currentLive2DId = avatarId || currentLive2DId;
    clearRenderErrorUI();
    if (!persist) {
      lastStorage = {
        ok: true, mode: 'page', saved: false, verified: false,
        errorCode: null, persistRequested: false, at: Date.now(), avatarId: currentLive2DId,
      };
      setLookStatus('动态立绘 · 仅本页（未保存）', { saved: false, mode: 'page' });
      showStorageStatus({
        message: '动态立绘仅在本页使用，未写入本机档案。', mode: 'page',
        saved: false, verified: false, errorCode: null, persistRequested: false,
      });
      updateQualityNote('live2d');
      refreshSavedList();
      return { applied: true, persistRequested: false, saved: false, mode: 'page', verified: false, errorCode: null };
    }
    const result = await persistSelected('live2d', selectionGate.begin(), { persistRequested: true });
    return {
      applied: true, persistRequested: true,
      saved: result?.saved === true, mode: result?.mode || 'none',
      verified: result?.verified === true, errorCode: result?.errorCode || null,
      counts: result?.counts,
    };
  }

  async function retryRender() {
    const id = (lastRenderError && lastRenderError.avatarId) || currentPhotoId || currentLive2DId || getCurrentAvatarId();
    restoreRetryCount += 1;
    if (lastRenderError) lastRenderError = { ...lastRenderError, retryCount: restoreRetryCount };
    const record = id ? await getAvatar(id).catch(() => null) : null;
    if (!record || (record.source !== 'photo' && record.source !== 'live2d')) {
      if (window.__psycheToast) window.__psycheToast({ title: '无法重试恢复', body: '未找到可恢复的本机照片或 立绘档案；请重新生成形象或使用内置角色。' });
      return false;
    }
    const source = record.source;
    const ok = source === 'live2d' ? await restoreLive2DRecord(record) : await restorePhotoRecord(record);
    if (ok) {
      setCurrentAvatarId(record.avatarId);
      if (source === 'live2d') currentLive2DId = record.avatarId; else currentPhotoId = record.avatarId;
      clearRenderErrorUI();
      setLookStatus((source === 'live2d' ? '动态立绘' : '照片') + ' · 本机保存（已重试恢复）', { saved: true, mode: 'restored' });
      updateQualityNote(source === 'live2d' ? 'live2d' : 'photo');
      refreshSavedList();
      return true;
    }
    const code = lastRestoreFailure?.errorCode || 'restore_failed';
    renderFailureState(code, lastRestoreFailure?.message || '', 'psyche', { avatarId: record.avatarId, source });
    if (window.__psycheToast) {
      window.__psycheToast({ title: '恢复仍未成功（' + code + '）', body: lastRestoreFailure?.message || '形象暂时无法恢复，请恢复上下文或硬件加速后重试。' });
    }
    return false;
  }

  async function restoreSculptRecord(record) {
    const recipe = record?.rigManifest?.recipe;
    if (!recipe || typeof recipe !== 'object' || typeof recipe.male !== 'boolean') return false;
    let previousForge = null;
    let previousPreset = null;
    try {
      previousForge = localStorage.getItem('psyche-forge-v1');
      previousPreset = localStorage.getItem('psyche-avatar-preset-v1');
      localStorage.setItem('psyche-forge-v1', JSON.stringify(recipe));
      localStorage.setItem('psyche-avatar-preset-v1', 'custom');
    } catch (error) { return false; }
    restoring = true;
    try {
      if (!portraits?.restoreSculpt) throw new Error('3D 恢复入口不可用');
      await portraits.restoreSculpt(recipe);
    } catch (error) {
      try {
        if (previousForge == null) localStorage.removeItem('psyche-forge-v1');
        else localStorage.setItem('psyche-forge-v1', previousForge);
        if (previousPreset == null) localStorage.removeItem('psyche-avatar-preset-v1');
        else localStorage.setItem('psyche-avatar-preset-v1', previousPreset);
      } catch (e) {}
      console.warn('恢复 3D 形象失败', error);
      return false;
    } finally {
      restoring = false;
    }
    setCurrentAvatarId(record.avatarId);
    canvas.dataset.avatarId = record.avatarId;
    syncRoleFromLook('custom');
    setLookStatus('3D 角色 · 本机保存（已从本机恢复）', { saved: true, mode: 'restored' });
    updateQualityNote('custom');
    refreshSavedList();
    return true;
  }

  function onSelect(id, meta = {}) {
    if (!portraits) return;
    const persist = meta?.persist !== false;
    syncRoleFromLook(id);
    if (restoring || !ready || initializing) { updateQualityNote(id); return; }
    const token = selectionGate.begin();
    if (id === 'cubism') {
      delete canvas.dataset.avatarId;
      lastStorage = null;
      hideStorageStatus();
      clearRenderErrorUI();
      setLookStatus('本机 Live2D 模型 · 仅本页', {saved:false, mode:'page'});
      updateQualityNote(id);
      refreshSavedList();
      return;
    }
    if (id !== 'photo' && id !== 'custom' && id !== 'live2d') {
      if (canvas.dataset.avatarId) delete canvas.dataset.avatarId;
      lastStorage = null;
      hideStorageStatus();
      setCurrentAvatarId(null);
      setLookStatus('当前 · ' + (PRESETS.includes(id) ? id : '内置形象'), { saved: false });
      updateQualityNote(id);
      refreshSavedList();
      return;
    }
    if (!persist) {
      const label = id === 'photo' ? '照片' : id === 'live2d' ? '动态立绘' : '3D 角色';
      setLookStatus(label + ' · 仅本页（未保存）', { saved: false, mode: 'page' });
      showStorageStatus({
        message: label + '仅在本页使用，未写入本机档案。',
        mode: 'page', saved: false, verified: false, errorCode: null, persistRequested: false,
      });
      if (id === 'photo') currentPhotoId = portraits.photoRig?.()?.avatarMeta?.avatarId || currentPhotoId;
      if (id === 'live2d') currentLive2DId = portraits.live2dRig?.()?.avatarMeta?.avatarId || currentLive2DId;
      lastStorage = {
        ok: true, mode: 'page', saved: false, verified: false,
        errorCode: null, persistRequested: false, at: Date.now(),
        avatarId: id === 'photo' ? currentPhotoId : id === 'live2d' ? currentLive2DId : null,
      };
      updateQualityNote(id);
      refreshSavedList();
      return;
    }
    persistSelected(id, token, { persistRequested: true });
  }

  function qualityReviewText(record) {
    const q = record?.quality || {};
    const labels = {
      faceConfidence: '人脸', eyesScore: '眼睛', mouthScore: '嘴部', matteScore: '抠图',
      poseScore: '姿态', occlusionScore: '遮挡', resolutionScore: '清晰度',
    };
    const parts = [];
    const missing = [];
    for (const [key, label] of Object.entries(labels)) {
      if (typeof q[key] === 'number' && Number.isFinite(q[key])) {
        parts.push(label + ' ' + Math.round(Math.max(0, Math.min(1, q[key])) * 100) + '%');
      } else missing.push(label);
    }
    if (parts.length && missing.length) return '旧质量记录 · ' + parts.join(' · ') + ' · 未测：' + missing.join('/');
    if (parts.length) return '质量：' + parts.join(' · ');
    return '';
  }

  function quarantineReasonText(reason) {
    return QUARANTINE_TEXT[reason] || reason || '无法验证';
  }

  function fallbackAfterDeleted(record) {
    const source = record?.source || null;
    if (canvas.dataset.avatarId) delete canvas.dataset.avatarId;
    if (source === 'photo' || canvas.dataset.look === 'photo') {
      if (canvas.dataset.look === 'photo') {
        const removeBtn = $('remove-photo');
        if (removeBtn && !removeBtn.hidden) removeBtn.click();
        else if (portraits?.selected?.() === 'photo') portraits.select('psyche');
        else syncRoleFromLook('psyche');
      } else if (canvas.dataset.look !== 'psyche') {
        syncRoleFromLook('psyche');
      }
      return;
    }
    if (source === 'live2d' || canvas.dataset.look === 'live2d') {
      if (canvas.dataset.look === 'live2d') {
        const removeBtn = $('remove-live2d');
        if (removeBtn && !removeBtn.hidden) removeBtn.click();
        else if (portraits?.selected?.() === 'live2d') portraits.clearLive2D?.();
        else syncRoleFromLook('psyche');
      } else if (canvas.dataset.look !== 'psyche') {
        syncRoleFromLook('psyche');
      }
      return;
    }
    if (source === 'sculpt') {
      try { portraits?.sculptReset?.(); } catch (error) {}
      try {
        localStorage.removeItem('psyche-forge-v1');
        localStorage.removeItem('psyche-avatar-preset-v1');
      } catch (error) {}
      if (canvas.dataset.look === 'custom') {
        if (portraits?.selected?.() === 'custom') portraits.select('psyche');
        else syncRoleFromLook('psyche');
      } else if (canvas.dataset.look !== 'psyche') {
        syncRoleFromLook('psyche');
      }
      return;
    }
    if (canvas.dataset.look === 'custom' || canvas.dataset.look === 'photo' || canvas.dataset.look === 'live2d') {
      if (['custom', 'photo', 'live2d'].includes(portraits?.selected?.())) portraits.select('psyche');
      else syncRoleFromLook('psyche');
    }
  }

  async function deleteSavedRecord(record) {
    // Block in-flight restores and selections for the target before deleting.
    restoreEpoch.value += 1;
    selectionGate.invalidate();
    const currentPointer = getCurrentAvatarId();
    const activeId = canvas.dataset.avatarId || null;
    const look = canvas.dataset.look;
    const wasCurrent = currentPointer === record.avatarId || activeId === record.avatarId
      || ((look === 'photo' || look === 'custom' || look === 'live2d') && !activeId && !currentPointer);
    let result = null;
    try { result = await deleteAvatar(record.avatarId); } catch (error) { result = { ok: false, reason: 'delete_exception' }; }
    if (!result || !result.ok) {
      if (window.__psycheToast) {
        window.__psycheToast({
          title: '删除未完成',
          body: '本机存储暂不可用，已保留待清理状态；该形象不会自动恢复，可重试。',
        });
      }
      return result || { ok: false };
    }
    if (wasCurrent) fallbackAfterDeleted(record);
    try { portraits?.invalidate?.(); } catch (error) {}
    if (window.__psycheToast) {
      window.__psycheToast({ title: '已删除本机档案', body: '仅删除所选中的形象；其他已保存形象未受影响。' });
    }
    refreshSavedList();
    return result;
  }

  let savedListSeq = 0;
  function refreshSavedList() {
    const wrap = $('saved-avatars');
    const grid = $('saved-grid');
    if (!wrap || !grid) return Promise.resolve(null);
    const seq = ++savedListSeq;
    return Promise.resolve(listAvatarLibrary()).then((library) => {
      if (seq !== savedListSeq) return library;
      const usable = library?.usable || [];
      const quarantined = library?.quarantined || [];
      grid.replaceChildren();
      wrap.hidden = usable.length === 0 && quarantined.length === 0;
      for (const record of usable) grid.append(makeSavedCard(record, null));
      for (const entry of quarantined) grid.append(makeSavedCard(entry.record, entry.quarantine));
      return library;
    }).catch(() => { if (seq === savedListSeq) wrap.hidden = true; return null; });
  }

  function makeSavedCard(record, quarantine) {
    const card = document.createElement('div');
    const isQuarantined = !!quarantine;
    card.className = 'saved-card' + (isQuarantined ? ' quarantined' : '');
    card.dataset.avatarId = record.avatarId || '';
    card.dataset.source = record.source || '';
    card.dataset.status = isQuarantined ? 'quarantined' : 'usable';
    card.dataset.confirm = 'none';
    if (isQuarantined) card.dataset.reason = quarantine.reason || '';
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
    const base = record.label || (record.source === 'photo' && record.rigManifest?.type === 'manual-4pt' ? '人工校正形象'
      : record.source === 'photo' ? '照片动态形象' : record.source === 'live2d' ? '动态立绘' : '3D 角色');
    title.textContent = isQuarantined ? '旧记录已隔离 · ' + base : base;
    const sub = document.createElement('small');
    if (isQuarantined) {
      sub.textContent = '不可自动恢复 · ' + quarantineReasonText(quarantine.reason)
        + ((quarantine.structureVersion !== null && quarantine.structureVersion !== undefined)
          ? '（结构版本 ' + quarantine.structureVersion + '）' : '');
    } else if (record.source === 'photo') {
      const missing = ['poseScore', 'occlusionScore', 'resolutionScore'].filter((key) => !(key in (record.quality || {})));
      const quality = missing.length ? qualityReviewText(record) : qualitySummary(record.quality);
      sub.textContent = (when ? when + ' · ' : '') + quality;
    } else if (record.source === 'live2d') {
      sub.textContent = (when ? when + ' · ' : '') + '动态立绘 · 本机图片';
    } else {
      sub.textContent = (when ? when + ' · ' : '') + '本机 3D 配方';
    }
    meta.append(title, sub);
    const actions = document.createElement('span');
    actions.className = 'saved-actions';
    let restoreBtn = null;
    if (!isQuarantined) {
      restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.dataset.action = 'restore';
      restoreBtn.textContent = '恢复';
      restoreBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const token = selectionGate.begin();
        restoreEpoch.value += 1;
        const epoch = restoreEpoch.value;
        if (isAvatarDeleted(record.avatarId) || isAvatarQuarantined(record.avatarId)) {
          refreshSavedList();
          return;
        }
        if (record.source === 'photo') {
          const ok = await restorePhotoRecord(record, { epoch });
          if (!selectionGate.isCurrent(token)) return;
          if (isAvatarDeleted(record.avatarId) || isAvatarQuarantined(record.avatarId)) {
            refreshSavedList();
            return;
          }
          if (ok) {
            canvas.dataset.avatarId = record.avatarId;
            const setOk = setCurrentAvatarId(record.avatarId);
            if (setOk !== true) {
              applySelectionOutcome({
                kind: 'saved-default-failed', recordSaved: true, recordReadback: true,
                defaultPersisted: false, recordId: record.avatarId,
              });
            } else {
              clearRenderErrorUI();
              setLookStatus('照片 · 本机保存（已从本机恢复）', { saved: true, mode: 'restored' });
            }
            updateQualityNote('photo');
            refreshSavedList();
          } else if (window.__psycheToast) {
            window.__psycheToast({ title: '恢复失败', body: '缺少人像模型或本机档案不可用。' });
          }
          return;
        }
        if (record.source === 'live2d') {
          const ok = await restoreLive2DRecord(record, { epoch });
          if (!selectionGate.isCurrent(token)) return;
          if (isAvatarDeleted(record.avatarId) || isAvatarQuarantined(record.avatarId)) {
            refreshSavedList();
            return;
          }
          if (ok) {
            canvas.dataset.avatarId = record.avatarId;
            const setOk = setCurrentAvatarId(record.avatarId);
            if (setOk !== true) {
              applySelectionOutcome({
                kind: 'saved-default-failed', recordSaved: true, recordReadback: true,
                defaultPersisted: false, recordId: record.avatarId,
              });
            } else {
              clearRenderErrorUI();
              setLookStatus('动态立绘 · 本机保存（已从本机恢复）', { saved: true, mode: 'restored' });
            }
            updateQualityNote('live2d');
            refreshSavedList();
          } else if (window.__psycheToast) {
            window.__psycheToast({ title: '恢复失败', body: '本机 立绘档案不可用或图片资产损坏，请重新选择图片创建。' });
          }
          return;
        }
        const ok = await restoreSculptRecord(record);
        if (!ok && window.__psycheToast) {
          window.__psycheToast({ title: '无法恢复 3D 角色', body: '保存的 3D 配方不可用，请重新创建。' });
        }
      });
      actions.append(restoreBtn);
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.dataset.action = 'delete';
    remove.textContent = '删除';
    actions.append(remove);
    const confirm = document.createElement('div');
    confirm.className = 'saved-confirm';
    confirm.dataset.confirmBox = '1';
    confirm.hidden = true;
    const confirmText = document.createElement('span');
    confirmText.className = 'saved-confirm-text';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.dataset.action = 'cancel-delete';
    cancel.textContent = '取消';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.dataset.action = 'confirm-delete';
    confirmBtn.textContent = '确认删除';
    confirm.append(confirmText, cancel, confirmBtn);
    function resetConfirm() {
      card.dataset.confirm = 'none';
      confirm.hidden = true;
      confirmText.textContent = '';
      cancel.disabled = false;
      confirmBtn.disabled = false;
      remove.hidden = false;
      if (restoreBtn) restoreBtn.hidden = false;
      try { remove.focus?.(); } catch (error) {}
    }
    function openConfirm() {
      card.dataset.confirm = 'pending';
      confirm.hidden = false;
      remove.hidden = true;
      if (restoreBtn) restoreBtn.hidden = true;
      confirmText.textContent = (isQuarantined ? '删除隔离旧记录「' : '删除「') + base
        + '」？仅删除这个本机档案，取消不会改动任何数据。';
      try { cancel.focus?.(); } catch (error) {}
    }
    remove.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (card.dataset.confirm === 'none') openConfirm();
    });
    cancel.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (card.dataset.confirm === 'pending') resetConfirm();
    });
    confirmBtn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (card.dataset.confirm !== 'pending') return;
      card.dataset.confirm = 'deleting';
      cancel.disabled = true;
      confirmBtn.disabled = true;
      const result = await deleteSavedRecord(record);
      if (result && result.ok) return;
      card.dataset.confirm = 'pending';
      cancel.disabled = false;
      confirmBtn.disabled = false;
      confirmText.textContent = '删除未完成，可重试；未确认删除前不会显示为已删除。';
    });
    card.append(thumb, meta, actions, confirm);
    return card;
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
      canRestore() {
        const id = getCurrentAvatarId();
        return !!id && !isAvatarDeleted(id) && !isAvatarQuarantined(id);
      },
      onSelect(id, meta) { onSelect(id, meta); },
      onRenderError(error, info) { handleRenderError(error, info); },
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
        apply: (rig, options) => applyPhotoCandidate(rig, options),
        onNotice: (info) => {
          if (info?.kind === 'photo-models-unavailable') {
            const retryMessage = {
              model_hash_mismatch: '照片模型哈希校验失败，请确认本地模型完整后重试',
              ready_timeout: '照片模型检查超时，可点击照片入口原地重试',
              readiness_corrupt: '照片模型就绪响应异常，可点击照片入口原地重试',
              missing_local_models: '照片模型缺失，请部署者安装本地模型后原地重试',
              readiness_unavailable: '无法读取照片模型就绪状态，可点击照片入口原地重试',
            }[info.reason];
            const st = $('look-status');
            if (st) st.textContent = retryMessage || '照片模型未就绪，可点击照片入口原地重试';
          }
          if (window.__psycheTelemetry) window.__psycheTelemetry.log('avatar', info?.kind || 'photo-applied', {});
        },
      });
    }
  } catch (error) {
    console.warn('照片上传向导初始化失败，保留旧流程', error);
  }

  // Live2D-style 2D upload wizard: local cutout + eye/mouth anchors -> canvas-live2d rig.
  try {
    const oldLive2D = $('choose-live2d');
    if (oldLive2D && portraits) {
      const fresh = oldLive2D.cloneNode(true);
      oldLive2D.replaceWith(fresh);
      bindLive2DUpload({
        trigger: fresh,
        apply: (rig, options) => applyLive2DCandidate(rig, options),
        onNotice: (info) => {
          if (window.__psycheTelemetry) window.__psycheTelemetry.log('avatar', info?.kind || 'live2d-applied', {});
        },
      });
    }
  } catch (error) {
    console.warn('Live2D 上传向导初始化失败', error);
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
  $('avatar-save-retry')?.addEventListener('click', () => { retrySave(); });
  $('avatar-render-retry')?.addEventListener('click', () => { retryRender(); });
  window.__psycheOpenCustom = openCustom;
  window.__psycheSelectCubism = async current => {
    if (!ready || restoring || initializing || !portraits?.selectCubism) return false;
    return portraits.selectCubism(current);
  };

  // --- blink + pointer gaze + frame driver ---
  function scheduleBlink() {
    clearTimeout(blinkTimer);
    blinkTimer = setTimeout(() => {
      const now=performance.now();
      if (!document.hidden && !reflex.hasRecentBlink(now)) reflex.blink(now,135+Math.random()*26);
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

  // --- cross-tab deletion / store notifications ---
  const unsubscribeStore = subscribeAvatarStore((event) => {
    if (!event) return;
    if (event.type === 'tombstone' && Array.isArray(event.ids) && event.ids.length) {
      restoreEpoch.value += 1;
      selectionGate.invalidate();
      const pointer = getCurrentAvatarId();
      const activeId = canvas.dataset.avatarId || null;
      const look = canvas.dataset.look;
      let hit = null;
      for (const id of event.ids) {
        if (id === activeId || id === pointer) { hit = id; break; }
      }
      if (hit) {
        const entry = event.tombstones?.[hit] || {};
        fallbackAfterDeleted({ source: entry.source || (look === 'custom' ? 'sculpt' : look === 'photo' ? 'photo' : look === 'live2d' ? 'live2d' : null) });
        if (window.__psycheToast) {
          window.__psycheToast({ title: '形象已在另一标签页删除', body: '已切回内置形象；其他已保存档案未受影响。' });
        }
      }
      refreshSavedList();
    } else if (event.type === 'quarantine' || event.type === 'meta') {
      refreshSavedList();
    }
  });
  window.addEventListener('pagehide', () => { try { unsubscribeStore(); } catch (error) {} });

  // --- restore the v4 role selection into the portrait choices ---
  ready = true;
  let migrationReport = null;
  async function restoreInitial() {
    initializing = true;
    let finished = false;
    const done = () => { if (!finished) { finished = true; initializing = false; } };
    try {
      try {
        migrationReport = await migrateAvatarStore();
        window.__psycheAvatarMigration = migrationReport;
      } catch (error) { migrationReport = null; }
      const role = window.__psycheRole ? window.__psycheRole() : 'psyche';
      const state = await getCurrentAvatarState().catch(() => ({ id: getCurrentAvatarId(), state: 'missing', record: null }));
      if (state.state === 'quarantined') {
        if (window.__psycheToast) {
          window.__psycheToast({ title: '旧记录已隔离，未自动恢复', body: '该记录无法通过结构或证据复核，已保留在自定义面板供管理或删除。' });
        }
        const fallback = 'psyche';
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        requestLook(fallback);
        updateQualityNote(fallback);
        refreshSavedList();
        done();
        return;
      }
      const saved = state.record || null;
      if (!saved && role !== 'custom') {
        requestLook(role);
        updateQualityNote(role);
        refreshSavedList();
        done();
        return;
      }
      if (state.state === 'deleted') {
        const fallback = 'psyche';
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        requestLook(fallback);
        updateQualityNote(fallback);
        refreshSavedList();
        done();
        return;
      }
      if (saved && saved.source === 'photo') {
        const epoch = restoreEpoch.value;
        restoring = true;
        let ok = false;
        try { ok = await restorePhotoRecord(saved, { epoch }); } finally { restoring = false; }
        if (!restoreStillCurrent(saved, epoch)) {
          refreshSavedList();
          done();
          return;
        }
        if (ok) {
          canvas.dataset.avatarId = saved.avatarId;
          syncRoleFromLook('photo');
          clearRenderErrorUI();
          setLookStatus('照片 · 本机保存（已恢复）', { saved: true, mode: 'restored' });
          updateQualityNote('photo');
          refreshSavedList();
          done();
          return;
        }
        const failure = lastRestoreFailure || { errorCode: 'restore_failed', message: '' };
        const code = failure.errorCode || failure.reason || 'restore_failed';
        const fallback = PRESETS.includes(canvas.dataset.look) ? canvas.dataset.look : 'psyche';
        currentPhotoId = saved.avatarId;
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        renderFailureState(code, failure.message || '照片形象暂时无法恢复。', fallback, { avatarId: saved.avatarId });
        if (window.__psycheToast) {
          window.__psycheToast({
            title: '照片形象恢复失败（' + code + '）',
            body: '已回退内置角色（' + fallback + '）；原档案仍保留在自定义面板，修复后可点击“重试恢复形象”。',
          });
        }
        updateQualityNote(fallback);
        refreshSavedList();
        done();
        return;
      }
      if (saved && saved.source === 'live2d') {
        const epoch = restoreEpoch.value;
        restoring = true;
        let ok = false;
        try { ok = await restoreLive2DRecord(saved, { epoch }); } finally { restoring = false; }
        if (!restoreStillCurrent(saved, epoch)) {
          refreshSavedList();
          done();
          return;
        }
        if (ok) {
          canvas.dataset.avatarId = saved.avatarId;
          syncRoleFromLook('live2d');
          clearRenderErrorUI();
          setLookStatus('动态立绘 · 本机保存（已恢复）', { saved: true, mode: 'restored' });
          updateQualityNote('live2d');
          refreshSavedList();
          done();
          return;
        }
        const failure = lastRestoreFailure || { errorCode: 'restore_failed', message: '' };
        const code = failure.errorCode || failure.reason || 'restore_failed';
        const fallback = PRESETS.includes(canvas.dataset.look) ? canvas.dataset.look : 'psyche';
        currentLive2DId = saved.avatarId;
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        renderFailureState(code, failure.message || '动态立绘暂时无法恢复。', fallback, { avatarId: saved.avatarId, source: 'live2d' });
        if (window.__psycheToast) {
          window.__psycheToast({
            title: '动态立绘恢复失败（' + code + '）',
            body: '已回退内置角色（' + fallback + '）；原档案仍保留在自定义面板，修复后可点击“重试恢复形象”。',
          });
        }
        updateQualityNote(fallback);
        refreshSavedList();
        done();
        return;
      }
      let savedForge = false, pref = null;
      try {
        savedForge = !!localStorage.getItem('psyche-forge-v1');
        pref = localStorage.getItem('psyche-avatar-preset-v1');
      } catch (error) {}
      const forgeOnly = !saved && state.state === 'missing' && savedForge && pref === 'custom';
      const expect3d = (saved && saved.source === 'sculpt' && savedForge) || forgeOnly;
      if (!expect3d) {
        const fallback = 'psyche';
        if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
        if (window.__psycheToast) {
          window.__psycheToast(saved && saved.source === 'photo'
            ? { title: '自定义形象未载入', body: '照片形象未能恢复，已切回默认角色；可在「角色 → 自定义数字人」查看原档案。' }
            : { title: '自定义形象未载入', body: '上次的自定义形象不在此浏览器中，已切回默认角色。' });
        }
        requestLook(fallback);
        updateQualityNote(fallback);
        refreshSavedList();
        done();
        return;
      }
      const deadline = performance.now() + 6000;
      const check = () => {
        if (saved && !restoreStillCurrent(saved, restoreEpoch.value)) {
          setCurrentAvatarId(null);
          const fallback = 'psyche';
          if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
          requestLook(fallback);
          updateQualityNote(fallback);
          refreshSavedList();
          done();
          return;
        }
        const look = canvas.dataset.look;
        if (look === 'photo' || look === 'custom') {
          const pointer = getCurrentAvatarId();
          const activeId = pointer || (saved && !isAvatarDeleted(saved.avatarId) ? saved.avatarId : null);
          if (activeId && !isAvatarDeleted(activeId) && !isAvatarQuarantined(activeId)) canvas.dataset.avatarId = activeId;
          syncRoleFromLook(look);
          updateQualityNote(look);
          refreshSavedList();
          done();
          return;
        }
        if (performance.now() > deadline) {
          const fallback = PRESETS.includes(look) ? look : 'psyche';
          if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true });
          if (window.__psycheToast) {
            window.__psycheToast({ title: '自定义形象未载入', body: '3D 形象未能从本机恢复，已切回默认角色；可在「角色 → 自定义数字人」重新创建。' });
          }
          updateQualityNote(fallback);
          refreshSavedList();
          done();
          return;
        }
        setTimeout(check, 120);
      };
      setTimeout(check, 120);
    } catch (error) {
      const fallback = 'psyche';
      try { if (window.__psycheSetRole) window.__psycheSetRole(fallback, { fromAvatar: true }); } catch (e) {}
      requestLook(fallback);
      refreshSavedList();
      done();
    }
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
    setView(view) {
      liveView = view || null;
      // Hand-off blink shares the same refractory period as a camera blink.
      // Only the first preparing event of a turn can request it.
      if (view?.state !== 'preparing' || !view.turn || view.turn === lastTurnBlink) return;
      lastTurnBlink = view.turn;
      const now = performance.now();
      if (!document.hidden && !stage.classList.contains('reduce-motion') && !reflex.hasRecentBlink(now)) {
        reflex.blink(now, 139);
        scheduleBlink();
      }
    },
    onRole,
    openCustom,
    exportCurrentAvatar,
    glance,
    observeVision,
    retrySave,
    retryRender,
    storageState() {
      if (!lastStorage) return null;
      const { record, ...rest } = lastStorage;
      return {
        ...rest,
        avatarId: rest.avatarId || record?.avatarId || null,
        record: record ? { avatarId: record.avatarId, source: record.source, version: record.version, updatedAt: record.updatedAt } : null,
      };
    },
    renderState() {
      return lastRenderError
        ? {
          ...lastRenderError,
          visible: !!(canvas && !canvas.hidden && stage && !stage.hidden),
          retryCount: restoreRetryCount, autoRetries: 0,
        }
        : { code: null, visible: false, retryCount: restoreRetryCount, autoRetries: 0 };
    },
    restoreFailure() { return lastRestoreFailure ? { ...lastRestoreFailure } : null; },
  };
}
