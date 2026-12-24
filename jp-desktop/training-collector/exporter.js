'use strict';

/**
 * training-collector · exporter.js
 * Packs all categorized samples (`ai_external` vs `human_corrected`) + optional
 * legacy `jp_dust_feedback_v1` records into a SINGLE portable `.zip` archive.
 * Privacy whitelist enforced: zero API keys, URLs, tokens, paths, GPS or serials.
 */

const fs = require('fs');
const path = require('path');
const { buildZip } = require('./zip-writer');
const { TASKS, ORIGINS } = require('./store');
const { convertLegacyFeedback } = require('./merge-feedback');

function formatStamp(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes());
}

function exportBundleBuffer(store, opts) {
  const o = opts || {};
  const entries = [];
  const allRecords = [];
  const counts = {};

  const legacyRows = o.legacyFeedback ? convertLegacyFeedback(o.legacyFeedback) : [];

  for (const task of TASKS) {
    counts[task] = {};
    for (const origin of ORIGINS) {
      const rows = store.readBucket(task, origin).slice();
      if (task === 'dust' && origin === 'human_corrected' && legacyRows.length) {
        rows.push(...legacyRows);
      }
      counts[task][origin] = rows.length;
      if (!rows.length) continue;

      entries.push({
        name: `${task}/${origin}/samples.jsonl`,
        data: rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
      });
      allRecords.push(...rows);

      const mediaDir = path.join(store.bucketDir(task, origin), 'media');
      if (fs.existsSync(mediaDir)) {
        for (const f of fs.readdirSync(mediaDir)) {
          const full = path.join(mediaDir, f);
          try {
            if (fs.statSync(full).isFile()) {
              entries.push({ name: `${task}/${origin}/media/${f}`, data: fs.readFileSync(full) });
            }
          } catch {}
        }
      }
    }
  }

  const manifest = {
    schemaVersion: '1.0',
    format: 'jp_train_bundle',
    createdAt: new Date().toISOString(),
    privacy: {
      apiKeysIncluded: false,
      endpointsIncluded: false,
      absolutePathsIncluded: false,
      exifGpsIncluded: false
    },
    counts,
    totalRecords: allRecords.length,
    splitRecommendation: 'Group by splitKey (image sha256) before train/val split; filter conflictWithHuman=false for ai_external pseudo-labels.'
  };

  entries.unshift(
    { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
    { name: 'records.jsonl', data: allRecords.length ? (allRecords.map((r) => JSON.stringify(r)).join('\n') + '\n') : '' }
  );

  const zipBuffer = buildZip(entries);
  const fileName = `jp_train_bundle_${formatStamp(new Date())}.zip`;
  return { zipBuffer, fileName, manifest };
}

function exportBundleToFile(store, outPath, opts) {
  const { zipBuffer, fileName, manifest } = exportBundleBuffer(store, opts);
  const finalPath = outPath || path.join(store.rootDir, '..', fileName);
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.writeFileSync(finalPath, zipBuffer, { mode: 0o600 });
  return { ok: true, path: finalPath, fileName, bytes: zipBuffer.length, manifest };
}

module.exports = { exportBundleBuffer, exportBundleToFile };
