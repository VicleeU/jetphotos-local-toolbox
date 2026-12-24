'use strict';

/**
 * dust-engine · index.js
 * Public façade of the pure algorithm kernel. Hosts (Electron main, CLI, LR
 * batch mode) call `analyze()` and receive a Schema v1.0 RepairPlan.
 */

const contracts = require('./contracts');
const segmenter = require('./segmenter');
const detector = require('./detector');
const edgeShape = require('./edge-shape');
const planner = require('./source-planner');
const modelInput = require('./model-input');

/**
 * In-place 8-bit per-channel histogram equalisation (approximation of the
 * JetPhotos Q16 equalize used for detection / preview in the CLI).
 * Returns a new RGBA image with the same dimensions.
 */
/* 官网最新 chunk 6732 直方图均衡：跳过纯黑档 n[0]，round(255*(acc-r0)/(n-r0))。 */
function equalizeImage(img) {
  const { data, width: w, height: h } = segmenter.toRgba(img);
  const out = new Uint8ClampedArray(data.length);
  const n = w * h;
  const luts = [];
  for (let c = 0; c < 3; c++) {
    const H = new Uint32Array(256);
    for (let i = 0; i < n; i++) H[data[i * 4 + c]]++;
    const L = new Uint8ClampedArray(256);
    const r0 = H[0];
    if (r0 === n || n <= 0) {
      for (let v = 0; v < 256; v++) L[v] = v;
    } else {
      let acc = 0;
      const denom = n - r0;
      for (let v = 0; v < 256; v++) { acc += H[v]; L[v] = Math.round(255 * (acc - r0) / denom); }
    }
    luts.push(L);
  }
  for (let i = 0; i < n; i++) {
    out[i * 4] = luts[0][data[i * 4]];
    out[i * 4 + 1] = luts[1][data[i * 4 + 1]];
    out[i * 4 + 2] = luts[2][data[i * 4 + 2]];
    out[i * 4 + 3] = data[i * 4 + 3];
  }
  return { data: out, width: w, height: h };
}

function diskForbiddenFraction(forbidden, w, h, cx, cy, r) {
  let total = 0, hit = 0;
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  const r2 = r * r;
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      total++;
      if (forbidden[y * w + x]) hit++;
    }
  }
  return total ? hit / total : 0;
}

/**
 * Convert detections produced by the shared dust model (jp-dust CoreML / ONNX,
 * the same model behind the workbench "check for dust" scan) into the detector
 * contract consumed by the planner. Model output is normalised (nx, ny, nr,
 * score) in the model input space; we map it to the rendered preview space and
 * enforce the forbidden mask: a model spot centred on (or mostly covering)
 * non-sky / aircraft is dropped, and a spot hugging the boundary is planned
 * as `aircraft_boundary` (mask/paint dabs) unless boundary spots are disabled.
 */
function fromModelSpots(spots, width, height, opts) {
  const o = opts || {};
  const w = Math.max(1, width | 0), h = Math.max(1, height | 0);
  const forbidden = o.forbidden || null;
  const allowBoundary = o.allowBoundary !== false;
  const minScore = o.minScore == null ? 0.5 : o.minScore;
  const distF = forbidden ? segmenter.distanceToFeature(forbidden, w, h) : null;
  const out = [];
  for (let i = 0; i < (spots || []).length; i++) {
    const sp = spots[i];
    if (!sp) continue;
    const score = Number(sp.score);
    if (!(score >= minScore)) continue;
    const nx = Number(sp.nx), ny = Number(sp.ny), nr = Number(sp.nr);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
    const x = Math.max(0, Math.min(w - 1, Math.round(nx * w)));
    const y = Math.max(0, Math.min(h - 1, Math.round(ny * h)));
    const r = Math.max(2.2, (nr > 0 ? nr : 0.005) * w);
    const ci = y * w + x;
    if (forbidden) {
      if (forbidden[ci]) continue;
      if (diskForbiddenFraction(forbidden, w, h, x, y, r) > 0.55) continue;
    }
    let edgeCase = 'pure_sky';
    if (distF && distF[ci] <= r * 1.8 + 1) edgeCase = 'aircraft_boundary';
    if (edgeCase === 'aircraft_boundary' && !allowBoundary) continue;
    const conf = Math.max(0, Math.min(1, score));
    out.push({
      x: x, y: y,
      nx: x / w, ny: y / h,
      r: r, nr: r / w,
      score: score,
      confidence: conf,
      level: conf >= 0.9 ? 'high' : (conf >= 0.7 ? 'mid' : 'low'),
      zone: sp.zone === 'cloud' ? 'cloud' : 'clear',
      edgeCase: edgeCase
    });
  }
  return out;
}

/**
 * End-to-end pure analysis: segmentation -> detection -> planning.
 *
 * @param {object} ctx
 * @param {object} ctx.orig RGBA image (the un-equalized rendered image)
 * @param {object} [ctx.eq] RGBA image (Q16 equalized). Defaults to equalizeImage(orig).
 * @param {Float32Array|Uint8Array|number[]} [ctx.subjectAlpha] AI subject alpha (optional)
 * @param {object} [ctx.segmentation] precomputed segmentation (skips segment())
 * @param {number} [ctx.safetyMarginPx]
 * @param {object} [ctx.options] detector / planner options
 * @param {string} [ctx.detectorId]
 * @param {object} [ctx.priors] sensor dust priors (ISensorDustStore.get result)
 * @param {object} [ctx.exif] { bodySerial, fNumber, ... }
 * @param {object} [ctx.viewToRaw] geo-mapper mapping (stored in plan.meta)
 */
function analyze(ctx) {
  const o = ctx || {};
  const orig = segmenter.toRgba(o.orig);
  const eq = o.eq ? segmenter.toRgba(o.eq) : equalizeImage(orig);
  const seg = o.segmentation || segmenter.segment({
    image: orig,
    subjectAlpha: o.subjectAlpha,
    safetyMarginPx: o.safetyMarginPx == null ? contracts.DEFAULTS.safetyMarginPx : o.safetyMarginPx
  });
  let detections;
  if (Array.isArray(o.detections)) {
    // Host-supplied detections (e.g. the shared dust model) — skip the
    // built-in detector, the planner / QC pipeline is unchanged.
    detections = o.detections.map(function (d) { return Object.assign({}, d); });
  } else {
    detections = detector.detect({
      orig: orig,
      eq: eq,
      skyMask: seg.skyMask,
      forbidden: seg.forbidden,
      cloudProb: seg.cloudProb,
      exif: o.exif || null,
      priors: o.priors || null
    }, Object.assign({}, o.detectorOptions), o.detectorId || contracts.ENGINE_IDS.detector);
  }
  if (o.priors && o.priors.length) {
    detections = detector.applyPriors(detections, o.priors, eq.width, eq.height);
  }
  const plan = planner.buildRepairPlan({
    orig: orig,
    eq: eq,
    segmentation: seg,
    detections: detections,
    options: Object.assign({
      safetyMarginPx: o.safetyMarginPx == null ? contracts.DEFAULTS.safetyMarginPx : o.safetyMarginPx
    }, o.options || {}),
    viewToRaw: o.viewToRaw || null,
    exif: o.exif || null,
    contentHash: o.contentHash || '',
    masks: o.masks || {},
    engine: o.engine || {}
  });
  const check = contracts.validatePlan(plan);
  if (!check.ok) throw new Error('dust-engine: generated plan failed validation: ' + check.errors.join('; '));
  return { plan: plan, segmentation: seg, detections: detections, eq: eq };
}

module.exports = {
  contracts: contracts,
  segmenter: segmenter,
  detector: detector,
  edgeShape: edgeShape,
  planner: planner,
  modelInput: modelInput,
  equalizeImage: equalizeImage,
  fromModelSpots: fromModelSpots,
  analyze: analyze,
  SCHEMA_VERSION: contracts.SCHEMA_VERSION,
  ENGINE_IDS: contracts.ENGINE_IDS,
  DEFAULTS: contracts.DEFAULTS
};
