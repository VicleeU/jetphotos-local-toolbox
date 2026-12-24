'use strict';

/**
 * training-collector · store.js
 *
 * Categorized local training sample storage:
 *   <userData>/training-data/<task>/<ai_external|human_corrected>/samples.jsonl + media/
 *
 * Strict privacy whitelist:
 *   - NEVER stores API keys, endpoint URLs, auth headers, tokens, absolute local paths,
 *     EXIF GPS coordinates, or camera serial numbers.
 *   - Tracks `splitKey` (image sha256) so downstream training scripts split train/val cleanly.
 *   - Marks `conflictWithHuman: true` on external AI pseudo-labels when a human corrects the same image.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TASKS = ['dust', 'subject', 'segment', 'horizon'];
const ORIGINS = ['ai_external', 'human_corrected'];

function safeTask(t) { return TASKS.indexOf(t) >= 0 ? t : 'dust'; }
function safeOrigin(o) { return ORIGINS.indexOf(o) >= 0 ? o : 'ai_external'; }

function sanitizeLabel(label) {
  if (!label || typeof label !== 'object') return {};
  // Strip any accidental privacy keys recursively
  const forbidden = /key|token|secret|auth|url|endpoint|path|gps|lat|lng|lon|serial|email|host/i;
  function clean(v) {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v)) {
        if (forbidden.test(k)) continue;
        out[k] = clean(v[k]);
      }
      return out;
    }
    return v;
  }
  return clean(label);
}

function calcDirBytes(dir) {
  let total = 0;
  try {
    if (!fs.existsSync(dir)) return 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) total += calcDirBytes(p);
      else if (ent.isFile()) total += fs.statSync(p).size;
    }
  } catch {}
  return total;
}

function createTrainingStore(opts) {
  const userDataDir = String((opts && opts.userDataDir) || '');
  if (!userDataDir) throw new Error('training-collector: userDataDir required');
  const rootDir = path.join(userDataDir, 'training-data');

  function bucketDir(task, origin) {
    return path.join(rootDir, safeTask(task), safeOrigin(origin));
  }

  function appendSample(input) {
    const s = input || {};
    const task = safeTask(s.task);
    const origin = safeOrigin(s.origin);
    const dir = bucketDir(task, origin);
    const mediaDir = path.join(dir, 'media');
    fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

    const sampleId = `${task}_${origin === 'ai_external' ? 'ai' : 'hm'}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const imgRef = {};
    if (s.media && typeof s.media === 'object') {
      for (const key of ['orig', 'eq', 'mask']) {
        const buf = s.media[key];
        if (!buf) continue;
        const bin = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        const rel = `${task}/${origin}/media/${sampleId}_${key}.png`;
        fs.writeFileSync(path.join(mediaDir, `${sampleId}_${key}.png`), bin, { mode: 0o600 });
        imgRef[key] = rel;
      }
      if (s.media.w) imgRef.w = Number(s.media.w) | 0;
      if (s.media.h) imgRef.h = Number(s.media.h) | 0;
    }
    const splitKey = String(s.splitKey || s.sha256 || '').replace(/[^a-fA-F0-9]/g, '').slice(0, 64)
      || crypto.createHash('sha256').update(sampleId).digest('hex');

    // Whitelist-only record schema
    const record = {
      schemaVersion: '1.0',
      sampleId,
      task,
      origin,
      trustTier: origin === 'human_corrected' ? 'gold' : 'pseudo',
      splitKey,
      sourceModel: origin === 'ai_external' && s.sourceModel ? {
        kind: s.sourceModel.kind === 'cli_agent' ? 'cli_agent' : 'http_api',
        provider: String(s.sourceModel.provider || '').slice(0, 32),
        model: String(s.sourceModel.model || '').slice(0, 64)
      } : { kind: 'human', provider: 'local', model: '' },
      pipeline: s.pipeline ? {
        inputView: String(s.pipeline.inputView || ''),
        strategy: String(s.pipeline.strategy || ''),
        deliveryMode: String(s.pipeline.deliveryMode || '')
      } : undefined,
      imageRef: imgRef,
      label: sanitizeLabel(s.label),
      exifBucket: s.exifBucket ? {
        fNumber: Number.isFinite(Number(s.exifBucket.fNumber)) ? Number(s.exifBucket.fNumber) : null,
        cropScale: Number.isFinite(Number(s.exifBucket.cropScale)) ? Number(s.exifBucket.cropScale) : null
      } : undefined,
      conflictWithHuman: false,
      createdAt: new Date().toISOString()
    };

    const jsonlPath = path.join(dir, 'samples.jsonl');
    fs.appendFileSync(jsonlPath, JSON.stringify(record) + '\n', { mode: 0o600 });

    if (origin === 'human_corrected' && splitKey) {
      markConflictsForSplitKey(task, splitKey);
    }
    return record;
  }

  function readBucket(task, origin) {
    const jsonlPath = path.join(bucketDir(task, origin), 'samples.jsonl');
    if (!fs.existsSync(jsonlPath)) return [];
    const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/);
    const out = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      try { out.push(JSON.parse(l)); } catch {}
    }
    return out;
  }

  function markConflictsForSplitKey(task, splitKey) {
    const dir = bucketDir(task, 'ai_external');
    const jsonlPath = path.join(dir, 'samples.jsonl');
    if (!fs.existsSync(jsonlPath)) return;
    const rows = readBucket(task, 'ai_external');
    let changed = false;
    for (const r of rows) {
      if (r.splitKey === splitKey && !r.conflictWithHuman) {
        r.conflictWithHuman = true;
        changed = true;
      }
    }
    if (changed) {
      fs.writeFileSync(jsonlPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    }
  }

  function getStats() {
    let aiCount = 0, humanCount = 0;
    const byTask = {};
    for (const task of TASKS) {
      const ai = readBucket(task, 'ai_external').length;
      const hm = readBucket(task, 'human_corrected').length;
      byTask[task] = { ai_external: ai, human_corrected: hm };
      aiCount += ai;
      humanCount += hm;
    }
    return {
      aiCount,
      humanCount,
      totalCount: aiCount + humanCount,
      totalBytes: calcDirBytes(rootDir),
      byTask
    };
  }

  function clear(scope) {
    if (!scope || scope === 'all') {
      try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
    } else if (ORIGINS.indexOf(scope) >= 0) {
      for (const task of TASKS) {
        try { fs.rmSync(bucketDir(task, scope), { recursive: true, force: true }); } catch {}
      }
    } else if (TASKS.indexOf(scope) >= 0) {
      try { fs.rmSync(path.join(rootDir, scope), { recursive: true, force: true }); } catch {}
    }
    return getStats();
  }

  return {
    rootDir,
    TASKS,
    ORIGINS,
    bucketDir,
    appendSample,
    readBucket,
    getStats,
    clear
  };
}

module.exports = { createTrainingStore, sanitizeLabel, TASKS, ORIGINS };
