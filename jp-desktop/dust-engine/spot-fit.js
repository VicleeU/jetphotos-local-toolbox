'use strict';

/**
 * dust-engine · spot-fit.js
 *
 * Adaptive repair-spot sizing ("full coverage" policy).
 *
 * Lightroom's heal/feather mask is fully opaque inside (1 - feather) * R and
 * fades linearly to 0 at R. The legacy plan used a fixed radiusGrow = 1.25
 * and feather = 0.70, which leaves only 0.375 * r_d fully opaque and ~0.29
 * alpha at the dust rim — that is why faint rings survived after healing.
 *
 * Policy: measure the real visible extent of the blob on the preview, then
 * solve R and feather together so that the opaque core covers the blob with
 * a safety margin while the outer ring still blends softly into the sky:
 *
 *   R = radiusGrow * rEff
 *   feather = clamp(1 - coreCoverMargin / radiusGrow, featherMin, featherMax)
 *   => opaque core = coreCoverMargin * rEff  (>= 1.05 * rEff)
 *
 * Pure computation on typed arrays (no DOM / Electron).
 */

const { DEFAULTS, clamp } = require('./contracts');

/**
 * Measure how far the dust blob extends around (cx, cy) in pixel space.
 *
 * @param {object} prep source-planner prepare() result (w, h, L[0..1])
 * @param {number} cx
 * @param {number} cy
 * @param {number} rHint model-provided radius (px)
 * @param {object} [opts]
 * @returns {{rMeas:number, contrast:number, bg:number}}
 */
function measureDustExtent(prep, cx, cy, rHint, opts) {
  const o = opts || {};
  const w = prep.w, h = prep.h, L = prep.L;
  const r0 = Math.max(1.5, Number(rHint) || 2);
  const out = { rMeas: r0, contrast: 0, bg: 0 };

  // Radial luma profile around the detection, measured with the angular
  // MEDIAN at each radius so a single cloud edge / bright aircraft outline
  // cannot bias the darkness estimate.
  const step = 0.5;
  const rMax = Math.min(r0 * 2.6, Math.max(r0 + 4, w, h));
  const nBins = Math.max(4, Math.ceil(rMax / step));
  const prof = new Float32Array(nBins);
  const cnt = new Uint16Array(nBins);
  const NANG = 48;
  const vals = new Float32Array(NANG);
  for (let bi = 0; bi < nBins; bi++) {
    const rr = bi * step;
    let n = 0;
    for (let k = 0; k < NANG; k++) {
      const ang = (k / NANG) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(ang) * rr);
      const y = Math.round(cy + Math.sin(ang) * rr);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      vals[n++] = L[y * w + x];
    }
    cnt[bi] = n;
    if (n < 6) { prof[bi] = NaN; continue; }
    const arr = Array.prototype.slice.call(vals, 0, n).sort(function (a, b) { return a - b; });
    prof[bi] = arr[n >> 1];
  }
  // 3-bin smoothing to suppress single-pixel texture noise.
  const sm = new Float32Array(nBins).fill(NaN);
  for (let i = 0; i < nBins; i++) {
    let sAcc = 0, c = 0;
    for (let d = -1; d <= 1; d++) {
      const j = i + d;
      if (j >= 0 && j < nBins && !isNaN(prof[j])) { sAcc += prof[j]; c++; }
    }
    if (c) sm[i] = sAcc / c;
  }

  // Smooth background trend: least-squares line over the outer annulus
  // (r in [1.7 r0, rMax]). Extrapolated back to the centre it removes the
  // smooth sky gradient, so only a genuine local darkening counts as dust.
  const fitA = 1.7 * r0;
  let sx = 0, sy = 0, sxx = 0, sxy = 0, nf = 0;
  for (let i = 0; i < nBins; i++) {
    const rr = i * step;
    if (rr < fitA || isNaN(sm[i])) continue;
    sx += rr; sy += sm[i]; sxx += rr * rr; sxy += rr * sm[i]; nf++;
  }
  if (nf < 4) return out;
  const denom = nf * sxx - sx * sx;
  if (Math.abs(denom) < 1e-9) return out;
  const kSlope = (nf * sxy - sx * sy) / denom;
  const b0 = (sy - kSlope * sx) / nf;

  // Relative darkening dip(r) = (trend(r) - profile(r)) / trend(r).
  const dip = new Float32Array(nBins);
  for (let i = 0; i < nBins; i++) {
    const rr = i * step;
    const trend = b0 + kSlope * rr;
    if (isNaN(sm[i]) || !(trend > 0.02)) { dip[i] = NaN; continue; }
    dip[i] = (trend - sm[i]) / trend;
  }
  out.bg = b0;

  // Peak darkening within ~1.25 * r0 (the detected core).
  let peak = 0, peakIdx = 0;
  const coreIdx = Math.min(nBins - 1, Math.ceil(Math.min(r0 * 1.25, rMax) / step));
  for (let i = 0; i <= coreIdx; i++) {
    if (!isNaN(dip[i]) && dip[i] > peak) { peak = dip[i]; peakIdx = i; }
  }
  peak = Math.max(0, peak);
  out.contrast = peak;
  if (peak < (o.minContrast == null ? 0.008 : Number(o.minContrast))) return out;

  // Outermost radius still above 10% of peak (or 0.4% absolute floor),
  // searched outward from the peak; gaps of one bin are bridged.
  const thr = Math.max(0.10 * peak, o.floorContrast == null ? 0.004 : Number(o.floorContrast));
  let last = peakIdx;
  let gap = 0;
  for (let i = peakIdx + 1; i < nBins; i++) {
    if (isNaN(dip[i])) { if (++gap > 2) break; continue; }
    if (dip[i] >= thr) { last = i; gap = 0; }
    else if (++gap > 2) break;
  }
  out.rMeas = clamp((last + 0.5) * step, r0 * 0.75, rMax);
  return out;
}

/**
 * Solve the repair mask radius + feather for a given effective dust radius.
 *
 * @param {number} rEffPx effective dust radius (px)
 * @param {object} [opts] { radiusGrow, coreCoverMargin, featherMin, featherMax }
 * @returns {{radiusPx:number, feather:number, coreRatio:number, corePx:number, radiusGrow:number, coreCoverMargin:number}}
 */
function solveCover(rEffPx, opts) {
  const o = opts || {};
  const grow = Number(o.radiusGrow) > 1.05 ? Number(o.radiusGrow) : DEFAULTS.radiusGrow;
  const margin = Number(o.coreCoverMargin) > 1 ? Number(o.coreCoverMargin) : DEFAULTS.coreCoverMargin;
  const fMin = o.featherMin != null && Number.isFinite(Number(o.featherMin)) ? Number(o.featherMin) : DEFAULTS.featherMin;
  const fMax = o.featherMax != null && Number.isFinite(Number(o.featherMax)) ? Number(o.featherMax) : DEFAULTS.featherMax;
  const feather = clamp(1 - margin / grow, fMin, fMax);
  /* Coverage guarantee: even when featherMin clamps the feather (small grow),
     widen R so the opaque core still covers coreCoverMargin * rEff. */
  const minR = (margin * rEffPx) / Math.max(0.05, 1 - feather);
  const radiusPx = Math.max(2, rEffPx * grow, minR);
  return {
    radiusPx: radiusPx,
    feather: feather,
    coreRatio: 1 - feather,
    corePx: radiusPx * (1 - feather),
    radiusGrow: grow,
    coreCoverMargin: margin
  };
}

/**
 * Full adaptive fit for one detection.
 *
 * @param {object} prep prepare() result
 * @param {{x:number,y:number,r:number}} det detection in preview pixels
 * @param {object} [opts]
 * @returns {object} { rHint, rMeas, rEff, contrast, radiusPx, feather, corePx, coreRatio, grow }
 */
function fitSpotRadius(prep, det, opts) {
  const o = opts || {};
  const rHint = Math.max(1.5, Number(det && det.r) || 2);
  const ext = measureDustExtent(prep, Number(det && det.x) || 0, Number(det && det.y) || 0, rHint, o);
  const extMargin = Number(o.extentMargin) > 0 ? Number(o.extentMargin) : DEFAULTS.extentMargin;
  const padPx = o.paddingPx != null && Number.isFinite(Number(o.paddingPx)) ? Number(o.paddingPx) : DEFAULTS.paddingPx;
  const rEff = clamp(Math.max(rHint, ext.rMeas) * extMargin + padPx, rHint * 1.04, rHint * 2.5);
  const cover = solveCover(rEff, o);
  return {
    rHint: rHint,
    rMeas: Math.round(ext.rMeas * 1000) / 1000,
    rEff: Math.round(rEff * 1000) / 1000,
    contrast: Math.round(ext.contrast * 1e6) / 1e6,
    radiusPx: cover.radiusPx,
    feather: cover.feather,
    corePx: cover.corePx,
    coreRatio: cover.coreRatio,
    grow: cover.radiusPx / rEff
  };
}

module.exports = {
  measureDustExtent: measureDustExtent,
  solveCover: solveCover,
  fitSpotRadius: fitSpotRadius
};
