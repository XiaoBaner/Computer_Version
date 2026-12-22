// v4 unified SceneManifest (Phase 2).
// Single source of truth for each scene's spatial relationship:
//   - characterSafeRegion: where the avatar's face/upper torso stays clear of UI
//   - deskSurface: central foreground desk (behind the subtitle card, in front of avatar)
//   - foreground / occlusionOrder: explicit back-to-front layer order
//   - contactShadow: grounding shadows for avatar, desk and objects
//   - surfaces / objects: mirrored from objects-manifest.js without dropping any of
//     the existing 42 objects (40 interactive).
// Loaded as a classic script BEFORE app.js so the layout engine can read it synchronously.
(function (global) {
  'use strict';
  var SCENE_ORDER = ['lake', 'room', 'rainy', 'urban', 'dian', 'forest', 'hills', 'fog', 'dawn', 'sunset', 'night', 'city', 'rain', 'snow'];
  var SCENE_LABELS = {
    dian: '滇池西山', lake: '湖畔木屋', forest: '林间小径', hills: '云雾山谷', room: '阳光客厅',
    city: '城市天际线', dawn: '晨光田野', sunset: '落日余晖', night: '繁星夜空', urban: '蓝调街景',
    fog: '雾林', rain: '雨中街道', rainy: '雨夜灯影', snow: '霜雪窗景',
  };
  // 1600x900 normalized geometry. The subtitle card sits at bottom:118px and the
  // dock at bottom:22px; the desk is 660x440px centered with top at 500px.
  var DESK = {
    asset: '../sound-room/desk.png',
    x: 470 / 1600, y: 500 / 900, w: 660 / 1600, h: 440 / 900,
    tabletopTop: (500 + 0.303 * 440) / 900,
    tabletopBottom: (500 + 0.508 * 440) / 900,
    zIndex: 9,
    items: {
      memo: { id: 'desk.memo', label: '桌面便签', x: 0.14, y: 0.31, left: 0.05, top: 0.17, w: 0.18, h: 0.245 },
      tea: { id: 'desk.tea', label: '桌上的茶杯', x: 0.319, y: 0.322, left: 0.23, top: 0.19, w: 0.18, h: 0.23 },
      record: { id: 'desk.record', label: '桌上的唱片机', x: 0.589, y: 0.26, left: 0.42, top: 0.08, w: 0.34, h: 0.32 },
      envelope: { id: 'desk.envelope', label: '封好的回信', x: 0.858, y: 0.322, left: 0.75, top: 0.17, w: 0.2, h: 0.245 },
    },
  };
  var SAFE_REGION = { x: 0.26, y: 0.12, w: 0.48, h: 0.51 };
  var SUBTITLE_REGION = { x: 0.5, y: 0.77, w: 0.45, h: 0.105 };
  var DOCK_REGION = { x: 0.5, y: 0.884, w: 0.97, h: 0.096 };
  var OCCLUSION_ORDER = ['background', 'scene-objects', 'avatar', 'desk', 'desk-items', 'foreground', 'captions', 'dock', 'popovers'];
  var CONTACT_SHADOW = {
    avatar: { x: 0.5, y: 0.72, rx: 0.18, ry: 0.025, opacity: 0.32 },
    desk: { x: 0.5, y: 0.985, rx: 0.33, ry: 0.02, opacity: 0.46 },
    objectDefault: { rx: 0.5, ry: 0.14, opacity: 0.34 },
  };
  var FOREGROUND = [
    { id: 'desk', kind: 'deskSurface', zIndex: 9, asset: '../sound-room/desk.png' },
    { id: 'desk-items', kind: 'lifeObjects', zIndex: 10, items: ['desk.memo', 'desk.tea', 'desk.record', 'desk.envelope'] },
  ];

  function build(rawSurfaces, rawObjects) {
    var manifest = { version: 1, sceneOrder: SCENE_ORDER.slice(), desk: DESK, regions: { safe: SAFE_REGION, subtitle: SUBTITLE_REGION, dock: DOCK_REGION } };
    for (var i = 0; i < SCENE_ORDER.length; i++) {
      var key = SCENE_ORDER[i];
      var objects = (rawObjects && rawObjects[key] ? rawObjects[key] : []).map(function (def) {
        return Object.assign({}, def, {
          contactShadow: Object.assign({ enabled: def.art !== 'hotspot' && def.interactive !== false }, def.contactShadow || {}),
        });
      });
      manifest[key] = {
        version: 1,
        scene: key,
        name: SCENE_LABELS[key] || key,
        characterSafeRegion: Object.assign({}, SAFE_REGION),
        subtitleRegion: Object.assign({}, SUBTITLE_REGION),
        dockRegion: Object.assign({}, DOCK_REGION),
        deskSurface: {
          asset: DESK.asset,
          x: DESK.x, y: DESK.y, w: DESK.w, h: DESK.h,
          tabletopTop: DESK.tabletopTop,
          tabletopBottom: DESK.tabletopBottom,
          zIndex: DESK.zIndex,
          items: Object.keys(DESK.items).map(function (id) { return Object.assign({ key: id }, DESK.items[id]); }),
        },
        foreground: FOREGROUND.map(function (entry) { return Object.assign({}, entry, entry.items ? { items: entry.items.slice() } : {}); }),
        occlusionOrder: OCCLUSION_ORDER.slice(),
        contactShadow: {
          avatar: Object.assign({}, CONTACT_SHADOW.avatar),
          desk: Object.assign({}, CONTACT_SHADOW.desk),
          objectDefault: Object.assign({}, CONTACT_SHADOW.objectDefault),
        },
        surfaces: Object.assign({}, (rawSurfaces && rawSurfaces[key]) || {}),
        objects: objects,
        objectCount: objects.length,
        interactiveCount: objects.filter(function (item) { return item.interactive !== false; }).length,
      };
    }
    return manifest;
  }

  var manifest = build(global.SCENE_SURFACES || {}, global.SCENE_OBJECTS || {});
  function rectsOverlap(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }
  function insideRect(inner, outer) {
    return inner.x >= outer.x && inner.y >= outer.y
      && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
  }
  // Pure spatial validation for all 14 scenes (used by tests and the defense panel).
  function validateSceneLayout(m, options) {
    var W = (options && options.width) || 1600;
    var H = (options && options.height) || 900;
    var errors = [];
    var warnings = [];
    if (!m) return { ok: false, errors: ['missing manifest'], warnings: warnings };
    var stage = { x: 0, y: 0, w: 1, h: 1 };
    var safe = m.characterSafeRegion;
    var sub = m.subtitleRegion;
    var desk = m.deskSurface;
    if (!safe || !insideRect(safe, stage)) errors.push('characterSafeRegion outside stage');
    if (safe && sub && rectsOverlap(safe, sub)) errors.push('characterSafeRegion overlaps subtitleRegion');
    if (safe && safe.y * H < 100) errors.push('characterSafeRegion overlaps top menu band');
    if (safe && safe.x * W < 300) warnings.push('characterSafeRegion near top-left clock card');
    if (safe && (safe.x + safe.w) * W > 1300) warnings.push('characterSafeRegion near top-right menu');
    if (!desk) errors.push('missing deskSurface');
    else {
      if (desk.x < 0 || desk.x + desk.w > 1) errors.push('deskSurface outside stage horizontally');
      if (desk.tabletopTop <= safe.y + safe.h) errors.push('desk tabletop covers characterSafeRegion');
      if (desk.tabletopTop >= sub.y) errors.push('desk tabletop starts below subtitle top');
      if (!(desk.zIndex > 8 && desk.zIndex < 45)) errors.push('desk zIndex must sit between avatar(8) and captions(45)');
      if (!Array.isArray(desk.items) || desk.items.length < 4) errors.push('deskSurface items incomplete');
      for (var i = 0; i < (desk.items || []).length; i++) {
        var item = desk.items[i];
        if (item.left < 0 || item.top < 0 || item.left + item.w > 1 || item.top + item.h > 1) errors.push('desk item outside desk: ' + item.id);
        var abs = {
          x: desk.x + item.left * desk.w, y: desk.y + item.top * desk.h,
          w: item.w * desk.w, h: item.h * desk.h,
        };
        if (sub && rectsOverlap(abs, sub)) errors.push('desk item overlaps subtitle: ' + item.id);
        if (safe && rectsOverlap(abs, safe) && !(item.key === 'record')) warnings.push('desk item overlaps character safe region: ' + item.id);
      }
    }
    if (!Array.isArray(m.foreground) || !m.foreground.length) errors.push('missing foreground');
    else {
      for (var j = 0; j < m.foreground.length; j++) {
        if (!(m.foreground[j].zIndex > 8)) errors.push('foreground behind avatar: ' + m.foreground[j].id);
      }
      if (!m.foreground.some(function (f) { return f.kind === 'deskSurface'; })) errors.push('foreground missing deskSurface layer');
    }
    var order = m.occlusionOrder || [];
    var need = ['background', 'scene-objects', 'avatar', 'desk', 'desk-items', 'foreground', 'captions', 'dock', 'popovers'];
    for (var k = 0; k < need.length; k++) if (order.indexOf(need[k]) < 0) errors.push('occlusionOrder missing ' + need[k]);
    if (order.indexOf('avatar') > order.indexOf('desk') || order.indexOf('desk') > order.indexOf('captions')
        || order.indexOf('captions') > order.indexOf('dock')) errors.push('occlusionOrder is not back-to-front');
    if (!m.contactShadow || !m.contactShadow.avatar || !m.contactShadow.desk || !m.contactShadow.objectDefault) errors.push('missing contactShadow');
    if (!m.surfaces || typeof m.surfaces !== 'object') errors.push('missing surfaces');
    if (!Array.isArray(m.objects) || !m.objects.length) errors.push('missing objects');
    for (var n = 0; n < (m.objects || []).length; n++) {
      var obj = m.objects[n];
      if (obj.surfaceId && !(m.surfaces && m.surfaces[obj.surfaceId])) errors.push('unresolved surfaceId ' + obj.id + ' -> ' + obj.surfaceId);
      var ha = obj.hitArea;
      if (ha) {
        var hr = ha.type === 'ellipse'
          ? { x: ha.cx - ha.rx, y: ha.cy - ha.ry, w: ha.rx * 2, h: ha.ry * 2 }
          : { x: ha.x, y: ha.y, w: ha.w, h: ha.h };
        if (!insideRect(hr, stage)) warnings.push('hitArea outside stage: ' + obj.id);
      }
      if (obj.anchor && (obj.anchor.x < 0 || obj.anchor.x > 1 || obj.anchor.y < 0 || obj.anchor.y > 1)) errors.push('anchor outside stage: ' + obj.id);
      if (obj.interactive !== false && !obj.contactShadow) errors.push('missing object contactShadow: ' + obj.id);
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }
  global.validateSceneLayout = validateSceneLayout;
  global.SCENE_MANIFEST_VERSION = manifest.version;
  global.SCENE_MANIFEST = manifest;
  if (typeof module !== 'undefined' && module.exports) module.exports = manifest;
})(typeof window !== 'undefined' ? window : globalThis);
