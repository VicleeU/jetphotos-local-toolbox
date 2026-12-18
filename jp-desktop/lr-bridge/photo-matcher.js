'use strict';

/**
 * lr-bridge · photo-matcher.js
 *
 * Export-JPG -> Lightroom catalog photo matcher.
 *   - Preferred path (priority 2 in spec §3.2): ask the running plugin to run
 *     `catalog.findPhoto` with { baseName, captureTime, cameraModel, ... },
 *     then rank the returned candidates with `matchCandidates()`.
 *   - Offline fallback (priority 3): `scanLocalDirs()` walks the user's
 *     configured RAW folders and matches by base name (sidecar `.xmp` paired).
 *
 * Pure functions only: no filesystem writes, no image decoding.
 */

const fs = require('fs');
const path = require('path');

// Extensions treated as "photo originals" in offline directory scan.
const PHOTO_EXTENSIONS = [
  '.cr2', '.cr3', '.crw', '.nef', '.nrw', '.arw', '.srf', '.sr2', '.dng',
  '.raf', '.orf', '.rw2', '.pef', '.srw', '.3fr', '.erf', '.iiq', '.x3f',
  '.jpg', '.jpeg', '.tif', '.tiff', '.png'
];

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

/** Strip directory + extension, lowercase for tolerant comparison. */
function normalizeBaseName(input) {
  let s = String(input || '');
  s = s.replace(/^.*[\\/]/, '');
  // Drop sidecar double-extension first: foo.arw.xmp -> foo
  s = s.replace(/\.(arw|cr2|cr3|nef|nrw|dng|raf|orf|rw2|pef|srw|jpg|jpeg|tif|tiff)\.xmp$/i, '');
  s = s.replace(/\.[a-z0-9]{2,5}$/i, '');
  return s.trim().toLowerCase();
}

/**
 * Normalize EXIF / LR capture time into `YYYY-MM-DDTHH:MM:SS`.
 * Accepts "2025:03:01 10:20:30", "2025-03-01T10:20:30+08:00", Date, epoch ms.
 * Returns '' when unparseable.
 */
function normalizeDateTime(value) {
  if (value == null || value === '') return '';
  if (value instanceof Date) {
    if (isNaN(value.getTime())) return '';
    return formatLocal(value);
  }
  if (typeof value === 'number') {
    const d = new Date(value);
    return isNaN(d.getTime()) ? '' : formatLocal(d);
  }
  const s = String(value).trim();
  const m = s.match(/^(\d{4})[:\-/](\d{1,2})[:\-/](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]) + 'T' + pad2(m[4]) + ':' + m[5] + ':' + (m[6] || '00');
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : formatLocal(d);
}

function pad2(n) { return String(n).padStart(2, '0'); }

function formatLocal(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function timeDeltaSeconds(a, b) {
  const na = normalizeDateTime(a);
  const nb = normalizeDateTime(b);
  if (!na || !nb) return Infinity;
  const ta = new Date(na).getTime();
  const tb = new Date(nb).getTime();
  if (isNaN(ta) || isNaN(tb)) return Infinity;
  return Math.abs(ta - tb) / 1000;
}

function normalizeModel(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Build the query object understood by the plugin's `catalog.findPhoto`.
 * Accepts a session object (rawPath / fileName / exif) or flat fields.
 */
function buildFindQuery(input) {
  const i = input || {};
  const exif = i.exif || i.metadata || {};
  const rawPath = String(i.rawPath || '');
  const fileName = String(i.fileName || (rawPath ? path.basename(toPosix(rawPath)) : ''));
  return {
    fileName: fileName,
    baseName: normalizeBaseName(fileName || rawPath),
    captureTime: normalizeDateTime(i.captureTime || exif.dateTimeOriginal || exif.DateTimeOriginal || exif.captureTime || ''),
    cameraModel: String(i.cameraModel || exif.cameraModel || exif.Model || ''),
    cameraSerial: String(i.cameraSerial || exif.cameraSerial || exif.SerialNumber || ''),
    folder: rawPath ? path.dirname(toPosix(rawPath)) : String(i.folder || ''),
    rawPath: rawPath,
    photoId: i.photoId != null ? String(i.photoId) : ''
  };
}

/**
 * Score how well a catalog candidate matches the query.
 * @param {object} query  from buildFindQuery
 * @param {object} cand   { path, photoId, fileName, captureTime, cameraModel, cameraSerial }
 * @returns {{score:number, reasons:string[]}}
 */
function scoreCandidate(query, cand) {
  const q = query || {};
  const c = cand || {};
  const reasons = [];
  let score = 0;

  const cPath = toPosix(c.path || c.rawPath || '');
  const cName = c.fileName || (cPath ? path.basename(cPath) : '');
  const qPath = toPosix(q.rawPath || '');

  if (qPath && cPath && qPath.toLowerCase() === cPath.toLowerCase()) {
    score += 100;
    reasons.push('exact_path');
  } else {
    const qBase = q.baseName || normalizeBaseName(q.fileName || qPath);
    const cBase = normalizeBaseName(cName || cPath);
    if (qBase && cBase && qBase === cBase) {
      score += 50;
      reasons.push('base_name');
    }
    const qFolder = toPosix(q.folder || '').toLowerCase();
    const cFolder = toPosix(c.folder || (cPath ? path.dirname(cPath) : '')).toLowerCase();
    if (qFolder && cFolder && qFolder === cFolder) {
      score += 15;
      reasons.push('same_folder');
    }
  }

  const dt = timeDeltaSeconds(q.captureTime, c.captureTime || c.dateTimeOriginal);
  if (dt <= 2) {
    score += 30;
    reasons.push('capture_time');
  } else if (dt <= 60) {
    score += 10;
    reasons.push('capture_time_near');
  }

  const qm = normalizeModel(q.cameraModel);
  const cm = normalizeModel(c.cameraModel || c.Model);
  if (qm && cm && (qm === cm || qm.includes(cm) || cm.includes(qm))) {
    score += 10;
    reasons.push('camera_model');
  }

  if (q.cameraSerial && c.cameraSerial && String(q.cameraSerial) === String(c.cameraSerial)) {
    score += 10;
    reasons.push('camera_serial');
  }

  return { score: score, reasons: reasons };
}

const MATCH_THRESHOLD = 45;

/**
 * Rank candidates and decide whether confirmation is required.
 * @returns {{ok:boolean, ambiguous:boolean, best:object|null, matches:Array}}
 */
function matchCandidates(query, candidates, opts) {
  const o = opts || {};
  const threshold = o.threshold == null ? MATCH_THRESHOLD : o.threshold;
  const list = Array.isArray(candidates) ? candidates : [];
  const matches = [];
  for (let i = 0; i < list.length; i++) {
    const cand = list[i] || {};
    const r = scoreCandidate(query, cand);
    if (r.score >= threshold) {
      matches.push({
        path: toPosix(cand.path || cand.rawPath || ''),
        photoId: cand.photoId != null ? String(cand.photoId) : '',
        fileName: cand.fileName || (cand.path ? path.basename(toPosix(cand.path)) : ''),
        captureTime: normalizeDateTime(cand.captureTime || cand.dateTimeOriginal || ''),
        cameraModel: cand.cameraModel || '',
        score: r.score,
        reasons: r.reasons,
        candidate: cand
      });
    }
  }
  matches.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    return a.path.localeCompare(b.path);
  });
  // Deduplicate by resolved path (catalog may return duplicates)
  const seen = new Set();
  const uniq = [];
  for (const m of matches) {
    const key = (m.photoId || '') + '|' + m.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(m);
  }
  return {
    ok: uniq.length > 0,
    ambiguous: uniq.length > 1,
    best: uniq.length ? uniq[0] : null,
    matches: uniq
  };
}

function isPhotoFile(name) {
  return PHOTO_EXTENSIONS.indexOf(path.extname(String(name || '')).toLowerCase()) >= 0;
}

/**
 * Recursively scan configured RAW directories for a photo matching `query`.
 * @param {string[]} dirs
 * @param {object} query from buildFindQuery
 * @param {object} [opts] { maxDepth=6, maxFiles=20000, includeJpg=false }
 * @returns {{ok:boolean, ambiguous:boolean, best:object|null, matches:Array, scanned:number, errors:Array}}
 */
function scanLocalDirs(dirs, query, opts) {
  const o = opts || {};
  const maxDepth = o.maxDepth == null ? 6 : o.maxDepth;
  const maxFiles = o.maxFiles == null ? 20000 : o.maxFiles;
  const q = query || {};
  const qBase = q.baseName || normalizeBaseName(q.fileName || q.rawPath || '');
  const matches = [];
  const errors = [];
  let scanned = 0;
  let stack = [];

  (Array.isArray(dirs) ? dirs : [dirs]).forEach(function (d) {
    if (d) stack.push({ dir: String(d), depth: 0 });
  });

  while (stack.length && scanned < maxFiles) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch (e) {
      if (cur.depth === 0) errors.push({ dir: cur.dir, error: e.code || e.message });
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.DS_Store' || ent.name === 'node_modules') continue;
      const full = path.join(cur.dir, ent.name);
      if (ent.isDirectory()) {
        if (cur.depth < maxDepth) stack.push({ dir: full, depth: cur.depth + 1 });
        continue;
      }
      if (!ent.isFile()) continue;
      if (!isPhotoFile(ent.name)) continue;
      if (!o.includeJpg && /\.(jpe?g|png)$/i.test(ent.name)) continue;
      scanned++;
      if (qBase && normalizeBaseName(ent.name) !== qBase) {
        if (scanned >= maxFiles) break;
        continue;
      }
      let stat = null;
      try { stat = fs.statSync(full); } catch (e) { /* ignore */ }
      const p = toPosix(full);
      const xmpPath = sidecarPathFor(full);
      const hasSidecar = !!xmpPath && fs.existsSync(xmpPath);
      matches.push({
        path: p,
        photoId: '',
        fileName: ent.name,
        folder: toPosix(cur.dir),
        size: stat ? stat.size : 0,
        mtimeMs: stat ? stat.mtimeMs : 0,
        hasSidecar: hasSidecar,
        xmpPath: hasSidecar ? toPosix(xmpPath) : '',
        score: 50,
        reasons: ['base_name']
      });
      if (scanned >= maxFiles) break;
    }
  }

  matches.sort(function (a, b) {
    // Prefer same folder as query, then newest
    const qf = toPosix(q.folder || '').toLowerCase();
    const af = (a.folder || '').toLowerCase() === qf ? 1 : 0;
    const bf = (b.folder || '').toLowerCase() === qf ? 1 : 0;
    if (af !== bf) return bf - af;
    return b.mtimeMs - a.mtimeMs;
  });

  return {
    ok: matches.length > 0,
    ambiguous: matches.length > 1,
    best: matches.length ? matches[0] : null,
    matches: matches,
    scanned: scanned,
    errors: errors
  };
}

/**
 * Return the XMP sidecar path for a photo path (or '' for DNG/JPEG/TIFF/PNG,
 * which Lightroom writes in place). Lightroom names RAW sidecars by REPLACING
 * the raw extension: `DSC_5168.NEF` -> `DSC_5168.xmp` (verified against a
 * real LrC 15.1 probe capture). Also prefers an existing `.XMP` variant.
 */
function sidecarPathFor(photoPath) {
  const p = toPosix(photoPath);
  if (!p) return '';
  if (/\.xmp$/i.test(p)) return p;
  if (/\.(dng|jpe?g|png|tiff?)$/i.test(p)) return ''; // embedded metadata, no sidecar
  const base = p.replace(/\.[^./\\]+$/, '');
  const lower = base + '.xmp';
  try {
    if (fs.existsSync(base + '.XMP') && !fs.existsSync(lower)) return base + '.XMP';
  } catch (e) { /* ignore */ }
  return lower;
}

module.exports = {
  PHOTO_EXTENSIONS,
  MATCH_THRESHOLD,
  normalizeBaseName,
  normalizeDateTime,
  timeDeltaSeconds,
  buildFindQuery,
  scoreCandidate,
  matchCandidates,
  scanLocalDirs,
  sidecarPathFor
};
