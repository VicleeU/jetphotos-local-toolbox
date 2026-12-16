'use strict';

const fs = require('fs');
const exifr = require('exifr');

function parseShotDate(raw) {
  if (!raw) return '';
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    const y = raw.getFullYear();
    const m = String(raw.getMonth() + 1).padStart(2, '0');
    const d = String(raw.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const trimmed = String(raw).trim();
  if (trimmed.length < 10) return '';
  const prefix = trimmed.slice(0, 10).replace(/:/g, '-');
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : '';
}

async function extractMeta(filePath) {
  const empty = { ok: true, hasGps: false, lat: null, lon: null, shotDate: '', keywords: [] };
  if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) {
    return empty;
  }
  try {
    const data = await exifr.parse(filePath, {
      gps: true,
      exif: true,
      tiff: true,
      iptc: true,
      xmp: true
    });
    if (!data || typeof data !== 'object') return empty;

    let hasGps = false;
    let lat = null;
    let lon = null;
    if (typeof data.latitude === 'number' && typeof data.longitude === 'number' &&
        Number.isFinite(data.latitude) && Number.isFinite(data.longitude)) {
      if (Math.abs(data.latitude) <= 90 && Math.abs(data.longitude) <= 180 &&
          (Math.abs(data.latitude) > 0.0001 || Math.abs(data.longitude) > 0.0001)) {
        hasGps = true;
        lat = Number(data.latitude.toFixed(6));
        lon = Number(data.longitude.toFixed(6));
      }
    }

    let shotDate = parseShotDate(data.DateTimeOriginal);
    if (!shotDate) shotDate = parseShotDate(data.CreateDate || data.DateTimeDigitized);
    if (!shotDate) shotDate = parseShotDate(data.ModifyDate);

    const kws = [];
    const pushKw = (val) => {
      if (!val) return;
      if (Array.isArray(val)) {
        for (const item of val) pushKw(item);
      } else if (typeof val === 'string') {
        const s = val.trim();
        if (s) kws.push(s);
      } else if (typeof val === 'object' && typeof val.value === 'string') {
        const s = val.value.trim();
        if (s) kws.push(s);
      }
    };
    pushKw(data.Keywords);
    pushKw(data.subject);
    pushKw(data.Sublocation || data.Location);
    pushKw(data.City);
    pushKw(data.Caption || data.ImageDescription || data.description);

    return {
      ok: true,
      hasGps,
      lat,
      lon,
      shotDate,
      keywords: kws.slice(0, 24)
    };
  } catch {
    return empty;
  }
}

module.exports = { extractMeta };
