'use strict';

/**
 * training-collector · merge-feedback.js
 * Converts existing frontend `jp_dust_feedback_v1` human correction records
 * into anonymized `dust/human_corrected` bundle records (no local paths / PII).
 */

const crypto = require('crypto');

function convertLegacyFeedback(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return []; }
  }
  if (!data || typeof data !== 'object') return [];
  const entries = Array.isArray(data.records)
    ? data.records
    : (Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []));

  // Support map shape { [imageName]: { ... } }
  const list = entries.length ? entries : Object.keys(data)
    .filter((k) => data[k] && typeof data[k] === 'object' && !Array.isArray(data[k]) && k !== 'meta')
    .map((k) => Object.assign({ file: k }, data[k]));

  const out = [];
  list.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const rawKey = String(item.sha256 || item.file || item.name || item.fn || ('legacy_' + idx));
    const splitKey = /^[a-fA-F0-9]{32,64}$/.test(rawKey)
      ? rawKey.toLowerCase()
      : crypto.createHash('sha256').update(rawKey).digest('hex');

    const added = Array.isArray(item.added) ? item.added : [];
    const removed = Array.isArray(item.removed) ? item.removed : [];
    const items = [];
    for (const p of added) {
      if (!p) continue;
      items.push({ action: 'add', kind: 'dust', nx: Number(p.nx != null ? p.nx : p.x) || 0, ny: Number(p.ny != null ? p.ny : p.y) || 0 });
    }
    for (const p of removed) {
      if (!p) continue;
      items.push({ action: 'remove', kind: 'false_positive', nx: Number(p.nx != null ? p.nx : p.x) || 0, ny: Number(p.ny != null ? p.ny : p.y) || 0 });
    }
    if (!items.length && item.type && item.x != null && item.y != null) {
      items.push({ action: String(item.type), kind: item.type === 'fp' ? 'false_positive' : 'dust', nx: Number(item.x) || 0, ny: Number(item.y) || 0 });
    }
    if (!items.length) return;
    out.push({
      schemaVersion: '1.0',
      sampleId: `dust_hm_legacy_${String(idx + 1).padStart(4, '0')}`,
      task: 'dust',
      origin: 'human_corrected',
      trustTier: 'gold',
      splitKey,
      sourceModel: { kind: 'human', provider: 'legacy_feedback', model: '' },
      imageRef: {},
      label: { items },
      conflictWithHuman: false,
      createdAt: item.at || new Date().toISOString()
    });
  });
  return out;
}

module.exports = { convertLegacyFeedback };
