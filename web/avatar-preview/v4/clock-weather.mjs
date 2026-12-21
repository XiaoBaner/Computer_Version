// v4 real clock + weather card.
// Replaces the prototype's per-scene fake "15:40 / 昆明" values with the viewer's
// real local time and Open-Meteo weather for the selected city or current location.
// The city picker lives in v4 设置 → 时间与天气; the old page shares the same
// `psyche-display-city` key so switching between pages keeps the chosen place.
import { conditions, period } from '../weather-stage.mjs';

export const DEFAULT_CITY = '昆明';
export const CITY_KEY = 'psyche-display-city';
export const COORDS_KEY = 'psyche-display-coords';
export const ZONE_KEY = 'psyche-display-zone';
const CITY_COORDS = {
  昆明: [25.04, 102.72], 北京: [39.9, 116.4], 上海: [31.23, 121.47], 广州: [23.13, 113.26],
  成都: [30.57, 104.07], 杭州: [30.27, 120.15], 大理: [25.6, 100.27],
};
const BROWSER_ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch (e) { return 'Asia/Shanghai'; }
})();

export function stampFor(zone, date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date);
    const pick = (type) => (parts.find((p) => p.type === type) || {}).value || '';
    return pick('hour') + ':' + pick('minute');
  } catch (e) {
    return '';
  }
}

export function weatherText({ place, label, temp = '' }) {
  return [place, label, temp].filter(Boolean).join(' · ');
}

export function iconFor(kind, light) {
  if (kind === 'clear') return light === 'night' ? '☾' : '☀';
  return ({ cloudy: '☁', rain: '☂', fog: '≋', snow: '❄' })[kind] || '◷';
}

function readCity() {
  try {
    const raw = localStorage.getItem(CITY_KEY);
    const value = (raw || '').trim();
    return value || DEFAULT_CITY;
  } catch (e) { return DEFAULT_CITY; }
}

function readCoords() {
  try {
    const parsed = JSON.parse(localStorage.getItem(COORDS_KEY) || 'null');
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const lat = Number(parsed[0]), lon = Number(parsed[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return [lat.toFixed(2), lon.toFixed(2)];
  } catch (e) { return null; }
}

function readZone() {
  try { return localStorage.getItem(ZONE_KEY) || ''; } catch (e) { return ''; }
}

function save(key, value) {
  try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (e) {}
}

async function requestJson(url, signal) {
  const response = await fetch(url, { signal, referrerPolicy: 'no-referrer', credentials: 'omit' });
  if (!response.ok) throw new Error('weather unavailable');
  return response.json();
}

export function initClockWeather({ onUpdate } = {}) {
  const timeEl = document.getElementById('time');
  const iconEl = document.getElementById('wx-icon');
  const textEl = document.getElementById('wx-text');
  const card = document.getElementById('time-card');
  if (!timeEl || !textEl) return null;

  let city = readCity();
  let coords = readCoords();
  let zone = readZone() || (coords ? BROWSER_ZONE : 'Asia/Shanghai');
  let rise = 390, set = 1110;
  let observed = null;
  let info = '';
  let errorKind = '';
  let controller = null;
  let state = {};

  const place = () => (coords ? '当前位置' : (city || DEFAULT_CITY));

  function update() {
    const now = new Date();
    const stamp = stampFor(zone, now);
    let hour = 12, minute = 0;
    try {
      const parts = new Intl.DateTimeFormat('zh-CN', {
        timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(now);
      const pick = (type) => (parts.find((p) => p.type === type) || {}).value || '0';
      hour = Number(pick('hour')) || 0;
      minute = Number(pick('minute')) || 0;
    } catch (e) {}
    const light = period(hour * 60 + minute, rise, set);
    let kind = 'unknown', label = errorKind === 'city' ? '未找到该城市' : (info === '查询中…' ? '查询中…' : '暂无天气');
    let temp = '';
    if (observed) {
      [kind, label] = conditions(observed.weather_code);
      if (Number.isFinite(observed.temperature_2m)) temp = Math.round(observed.temperature_2m) + '°';
    }
    const shownPlace = place();
    timeEl.textContent = stamp || '--:--';
    if (iconEl) iconEl.textContent = iconFor(kind, light);
    textEl.textContent = weatherText({ place: shownPlace, label, temp });
    if (card) {
      card.title = shownPlace + ' · ' + zone + (info ? ' · ' + info : '');
      card.dataset.place = shownPlace;
      card.dataset.zone = zone;
      card.dataset.condition = kind;
    }
    state = { place: shownPlace, city, coords, zone, stamp, kind, label, temp, info, light };
    try { onUpdate?.({ ...state }); } catch (e) {}
  }

  async function refresh(reset = false) {
    controller?.abort();
    if (reset) { observed = null; errorKind = ''; }
    const req = controller = new AbortController();
    const timer = setTimeout(() => req.abort(), 8000);
    if (!observed) info = '查询中…';
    update();
    try {
      let point = coords;
      if (!point) {
        const name = (city || DEFAULT_CITY).replace(/市$/, '');
        point = Object.hasOwn(CITY_COORDS, name) ? CITY_COORDS[name] : null;
        if (!point) {
          if (!/^[\p{L} ·-]+$/u.test(name)) throw new Error('city');
          const geo = await requestJson(
            'https://geocoding-api.open-meteo.com/v1/search?count=5&language=zh&name=' + encodeURIComponent(name),
            req.signal,
          );
          const found = geo.results?.find((x) => x.name.replace(/市$/, '').toLowerCase() === name.toLowerCase());
          if (!found) throw new Error('city');
          point = [Number(found.latitude).toFixed(2), Number(found.longitude).toFixed(2)];
        }
      }
      const result = await requestJson(
        'https://api.open-meteo.com/v1/forecast?latitude=' + point[0] + '&longitude=' + point[1]
        + '&current=temperature_2m,weather_code,is_day&daily=sunrise,sunset&timezone=auto&forecast_days=1',
        req.signal,
      );
      if (controller !== req) return;
      if (!Number.isFinite(result.current?.weather_code)) throw new Error('weather');
      const mins = (text) => Number(text.slice(11, 13)) * 60 + Number(text.slice(14, 16));
      const age = Date.now() - Date.parse(result.current.time + 'Z') + Number(result.utc_offset_seconds || 0) * 1000;
      if (!Number.isFinite(age) || Math.abs(age) > 5400000) throw new Error('stale');
      if (typeof result.timezone === 'string' && result.timezone) {
        zone = result.timezone;
        save(ZONE_KEY, zone);
      }
      if (result.daily?.sunrise?.[0] && result.daily?.sunset?.[0]) {
        rise = mins(result.daily.sunrise[0]);
        set = mins(result.daily.sunset[0]);
      }
      observed = result.current;
      errorKind = '';
      info = place() + ' · ' + observed.time.slice(11, 16) + ' 更新';
    } catch (error) {
      if (controller !== req) return;
      observed = null;
      errorKind = error?.message === 'city' ? 'city' : 'network';
      info = errorKind === 'city' ? '未找到该城市，按所选时区显示时间' : '天气暂不可用，时间仍按当地时区显示';
    } finally {
      clearTimeout(timer);
    }
    if (controller === req) controller = null;
    update();
  }

  async function setCity(raw) {
    const value = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 12);
    city = value || DEFAULT_CITY;
    coords = null;
    zone = 'Asia/Shanghai';
    save(CITY_KEY, city);
    save(COORDS_KEY, null);
    save(ZONE_KEY, null);
    await refresh(true);
    return city;
  }

  function locate() {
    return new Promise((resolve) => {
      if (!navigator.geolocation?.getCurrentPosition) {
        const message = '当前浏览器不支持定位，可手动填写城市';
        resolve({ ok: false, message });
        return;
      }
      navigator.geolocation.getCurrentPosition((position) => {
        const lat = Number(position.coords?.latitude), lon = Number(position.coords?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          resolve({ ok: false, message: '定位结果无效，可手动填写城市' });
          return;
        }
        coords = [lat.toFixed(2), lon.toFixed(2)];
        zone = BROWSER_ZONE;
        save(COORDS_KEY, JSON.stringify(coords));
        save(CITY_KEY, null);
        save(ZONE_KEY, null);
        refresh(true).finally(() => resolve({ ok: true, message: '已切换到当前位置' }));
      }, (error) => {
        const message = error?.code === 1 ? '定位权限被拒绝，可手动填写城市' : '定位失败，可手动填写城市';
        resolve({ ok: false, message });
      }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 600000 });
    });
  }

  let minuteTimer = 0, refreshTimer = 0;
  const tick = () => { update(); minuteTimer = setTimeout(tick, 60000 - Date.now() % 60000); };
  tick();
  refreshTimer = setInterval(() => refresh(), 15 * 60 * 1000);
  refresh(true);

  return {
    state: () => ({ ...state }),
    info: () => info,
    setCity,
    locate,
    refresh,
    dispose() {
      controller?.abort();
      clearTimeout(minuteTimer);
      clearInterval(refreshTimer);
    },
  };
}
