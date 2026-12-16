'use strict';

/**
 * 拍摄位置四级智能识别 & 用户历史数据库（完全离线）
 * ------------------------------------------------------------
 * 优先级：
 *   1. 原图 EXIF GPS 经纬度 → 离线匹配全球 8,360 座民航机场（≤ 15 km）
 *   2. 文件名 / IPTC 关键词中的合法 4 位 ICAO 代码（经机场库强校验，避免误判普通英文词）
 *   3. 用户拍摄历史库中「同一拍摄日期（EXIF DateTimeOriginal）」曾上传过的机场位置
 *   4. 用户上一次上传图片时留下的位置信息
 *   5. 以上皆无则留空
 */

const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const MAX_GPS_MATCH_KM = 15.0;
const NON_AIRPORT_WORDS = new Set([
  'JPEG', 'TIFF', 'EXIF', 'SRGB', 'SONY', 'NIKO', 'FUJI', 'LEIC', 'CANO',
  'EDIT', 'COPY', 'CROP', 'TEST', 'DEMO', 'DUST', 'HIST', 'SHOT', 'FOTO',
  'AERO', 'JETP', 'PLAN', 'SPOT', 'AUTO', 'FULL', 'ORIG', 'SAVE', 'TEMP',
  'FILE', 'INFO', 'DATA', 'MENU', 'HELP', 'VIEW', 'ZOOM', 'GRID', 'LINE',
  'PASS', 'FAIL', 'WARN', 'NONE', 'TRUE', 'NULL', 'MAIN', 'HOME', 'USER',
  'DATE', 'TIME', 'SIZE', 'NAME', 'TYPE', 'MODE', 'SYNC', 'MASK', 'EDGE'
]);

let airportsCache = null;
let icaoSetCache = null;
let historyCache = null;

function getAirportsDbPath() {
  return path.join(__dirname, '..', 'data', 'airports-icao.json');
}

function getHistoryPath() {
  return path.join(app.getPath('userData'), 'jp-user-history.json');
}

function loadAirportsDb() {
  if (airportsCache && icaoSetCache) return { list: airportsCache, set: icaoSetCache };
  try {
    const raw = fs.readFileSync(getAirportsDbPath(), 'utf8');
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      airportsCache = arr;
      icaoSetCache = new Set(arr.map((r) => r[0]));
      return { list: airportsCache, set: icaoSetCache };
    }
  } catch {
    // ignore
  }
  airportsCache = [];
  icaoSetCache = new Set();
  return { list: airportsCache, set: icaoSetCache };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 6371.0 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function findNearestAirport(lat, lon, maxKm = MAX_GPS_MATCH_KM) {
  if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }
  const { list } = loadAirportsDb();
  if (!list.length) return null;
  const degSpan = maxKm / 111.0 + 0.25;
  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const alat = row[1], alon = row[2];
    if (Math.abs(alat - lat) > degSpan) continue;
    if (Math.abs(alon - lon) > degSpan * 2.2) continue;
    const d = haversineKm(lat, lon, alat, alon);
    if (d <= maxKm) {
      // 大型枢纽机场在近距离内略优先于紧邻的附属小场
      const pri = row[3] || 0;
      const effScore = d - pri * 0.6;
      if (effScore < bestScore) {
        bestScore = effScore;
        best = { icao: row[0], distKm: d };
      }
    }
  }
  return best;
}

function findIcaoInTexts(texts) {
  const { set } = loadAirportsDb();
  if (!set.size || !Array.isArray(texts)) return '';
  for (const raw of texts) {
    if (!raw || typeof raw !== 'string') continue;
    const clean = raw.replace(/\.[^.]+$/, '').toUpperCase();
    const tokens = clean.match(/\b[A-Z]{4}\b/g) || clean.split(/[^A-Z0-9]+/).filter((t) => /^[A-Z]{4}$/.test(t));
    for (const tok of tokens) {
      if (NON_AIRPORT_WORDS.has(tok)) continue;
      if (set.has(tok)) return tok;
    }
  }
  return '';
}

function loadHistory() {
  if (historyCache) return historyCache;
  const def = { v: 1, lastAirport: '', lastUpdatedAt: '', byDate: {} };
  try {
    const raw = fs.readFileSync(getHistoryPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.lastAirport === 'string' && /^[A-Z0-9]{4}$/.test(parsed.lastAirport)) {
        def.lastAirport = parsed.lastAirport;
      }
      if (typeof parsed.lastUpdatedAt === 'string') def.lastUpdatedAt = parsed.lastUpdatedAt;
      if (parsed.byDate && typeof parsed.byDate === 'object') {
        for (const k of Object.keys(parsed.byDate)) {
          const item = parsed.byDate[k];
          if (/^\d{4}-\d{2}-\d{2}$/.test(k) && item && typeof item.icao === 'string' && /^[A-Z0-9]{4}$/.test(item.icao)) {
            def.byDate[k] = {
              icao: item.icao,
              count: Number(item.count) || 1,
              updatedAt: String(item.updatedAt || '')
            };
          }
        }
      }
    }
  } catch {
    // defaults
  }
  historyCache = def;
  return historyCache;
}

function writeHistory() {
  const doc = loadHistory();
  // 最多保留最近 400 个拍摄日期，防止无限膨胀
  const keys = Object.keys(doc.byDate);
  if (keys.length > 400) {
    keys.sort((a, b) => (doc.byDate[b].updatedAt || b).localeCompare(doc.byDate[a].updatedAt || a));
    const kept = {};
    for (const k of keys.slice(0, 400)) kept[k] = doc.byDate[k];
    doc.byDate = kept;
  }
  try {
    fs.writeFileSync(getHistoryPath(), JSON.stringify(doc, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function recordUploadLocation(airport, shotDate) {
  const cleanAirport = String(airport || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (!/^[A-Z0-9]{4}$/.test(cleanAirport)) return false;
  const doc = loadHistory();
  const now = new Date().toISOString();
  doc.lastAirport = cleanAirport;
  doc.lastUpdatedAt = now;
  const cleanDate = String(shotDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    const prev = doc.byDate[cleanDate];
    doc.byDate[cleanDate] = {
      icao: cleanAirport,
      count: (prev && prev.icao === cleanAirport ? (prev.count || 1) + 1 : 1),
      updatedAt: now
    };
  }
  return writeHistory();
}

function resolveAirportLocation({ fileName, exifMeta }) {
  const meta = exifMeta && typeof exifMeta === 'object' ? exifMeta : {};
  const shotDate = typeof meta.shotDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.shotDate) ? meta.shotDate : '';

  // 1. 原图 EXIF GPS 坐标匹配最近民航机场（≤ 15 km）
  if (meta.hasGps && typeof meta.lat === 'number' && typeof meta.lon === 'number') {
    const hit = findNearestAirport(meta.lat, meta.lon, MAX_GPS_MATCH_KM);
    if (hit) {
      return {
        airport: hit.icao,
        source: 'gps',
        detail: hit.distKm < 1 ? '< 1 km' : (hit.distKm.toFixed(1) + ' km'),
        shotDate
      };
    }
  }

  // 2. 文件名 / IPTC 关键词中含合法 ICAO 四字代码
  const kws = Array.isArray(meta.keywords) ? meta.keywords : [];
  const kwHit = findIcaoInTexts([fileName || '', ...kws]);
  if (kwHit) {
    return {
      airport: kwHit,
      source: 'keyword',
      detail: '文件名/标签',
      shotDate
    };
  }

  // 3. 用户信息数据库：同拍摄日期曾上传过的位置
  const db = loadHistory();
  if (shotDate && db.byDate[shotDate] && db.byDate[shotDate].icao) {
    return {
      airport: db.byDate[shotDate].icao,
      source: 'same_date',
      detail: shotDate.slice(5),
      shotDate
    };
  }

  // 4. 用户上一次上传图片留下的位置信息
  if (db.lastAirport) {
    return {
      airport: db.lastAirport,
      source: 'last_upload',
      detail: '上次上传',
      shotDate
    };
  }

  // 5. 均无则留空
  return {
    airport: '',
    source: '',
    detail: '',
    shotDate
  };
}

function getCacheInfo() {
  const db = loadHistory();
  let totalBytes = 0;
  try {
    if (fs.existsSync(getHistoryPath())) totalBytes = fs.statSync(getHistoryPath()).size || 0;
  } catch {}
  return {
    dateCount: Object.keys(db.byDate).length,
    lastAirport: db.lastAirport || '',
    totalBytes
  };
}

function clearCache() {
  historyCache = { v: 1, lastAirport: '', lastUpdatedAt: '', byDate: {} };
  try { fs.rmSync(getHistoryPath(), { force: true }); } catch {}
  return { ok: true };
}

module.exports = {
  findNearestAirport,
  findIcaoInTexts,
  recordUploadLocation,
  resolveAirportLocation,
  getCacheInfo,
  clearCache
};
