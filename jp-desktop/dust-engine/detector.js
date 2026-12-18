'use strict';

/**
 * dust-engine · detector.js
 *
 * Multi-scale sky dust spot detector (pure computation). The default detector
 * works on the Q16 equalized image: dust spots appear as local dark dips.
 * A host can wrap CoreML (jp-vision) / ONNX (vision-onnx) detectors and
 * register them via `registerDetector('dust-v15-…', impl)` without touching
 * the planner, the bridge or the UI (schema/engine id hot-swap).
 *
 * Detector contract:
 *   detect({ orig, eq, skyMask, forbidden, cloudProb, exif, priors, width, height }, options)
 *     -> [{ x, y, r, confidence, zone, edgeCase, level }]  (px in the eq image space)
 */

const { clamp, clamp01 } = require('./contracts');
const { toRgba, luminanceOf, boxMean, distanceToFeature } = require('./segmenter');

const DEFAULT_DETECTOR_ID = 'dust-v15-sky';
const registry = new Map();

function registerDetector(id, impl) {
  if (!id || !impl || typeof impl.detect !== 'function') throw new Error('registerDetector: invalid detector');
  registry.set(String(id), Object.assign({ id: String(id) }, impl));
  return registry.get(String(id));
}

function getDetector(id) {
  const key = id || DEFAULT_DETECTOR_ID;
  if (registry.has(key)) return registry.get(key);
  throw new Error('unknown detector: ' + key);
}

function hasDetector(id) {
  return registry.has(String(id || DEFAULT_DETECTOR_ID));
}

function gaussBlur(src, w, h, sigma) {
  if (!(sigma > 0)) return Float32Array.from(src);
  const rad = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(rad * 2 + 1);
  let sum = 0;
  for (let i = -rad; i <= rad; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + rad] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const xx = Math.min(w - 1, Math.max(0, x + k));
        acc += src[y * w + xx] * kernel[k + rad];
      }
      tmp[y * w + x] = acc;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -rad; k <= rad; k++) {
        const yy = Math.min(h - 1, Math.max(0, y + k));
        acc += tmp[yy * w + x] * kernel[k + rad];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

/** Robust sigma of a residual map (MAD / 0.6745), ignoring the top 2 %. */
function robustSigma(residual) {
  const n = residual.length;
  if (!n) return 1e-4;
  const sample = [];
  const step = Math.max(1, Math.floor(n / 4000));
  for (let i = 0; i < n; i += step) sample.push(Math.abs(residual[i]));
  if (!sample.length) return 1e-4;
  sample.sort(function (a, b) { return a - b; });
  const med = sample[Math.floor(sample.length * 0.5)];
  return Math.max(1e-4, med / 0.6745);
}

/**
 * Multi-scale matched filter dip map: returns { map, bestRadius } where map[i]
 * is the max over scales of (background - luminance) / localNoise.
 */
function buildScoreMaps(lum, w, h, scales, ringFactor) {
  const norm = Math.min(w, h) / 900;
  const maps = [];
  for (let s = 0; s < scales.length; s++) {
    const r = Math.max(1.2, scales[s] * norm * (ringFactor || 1));
    const bg = boxMean(lum, w, h, r);
    const res = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) res[i] = bg[i] - lum[i];
    const sigma = Math.max(0.0012, robustSigma(res));
    const score = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) score[i] = res[i] / sigma;
    maps.push({ r: Math.max(1.2, scales[s] * norm), score: score, res: res, sigma: sigma });
  }
  return maps;
}

/**
 * Spot radius from the second moment of the positive dip weights inside the
 * search window. Far more stable than a radial-profile cutoff on noisy JPEG
 * sky: isolated noise pixels do not move the centre of mass.
 */
function estimateRadius(lum, w, h, cx, cy, maxR) {
  const R = Math.max(4, maxR);
  // background luminance from an annulus outside the search window
  let bg = 0, bc = 0;
  for (let a = 0; a < 48; a++) {
    const ang = (a / 48) * Math.PI * 2;
    for (let k = 0; k < 3; k++) {
      const rr = R * (0.92 + k * 0.12);
      const x = Math.round(cx + Math.cos(ang) * rr);
      const y = Math.round(cy + Math.sin(ang) * rr);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      bg += lum[y * w + x];
      bc++;
    }
  }
  if (!bc) bg = lum[Math.min(h - 1, Math.max(0, Math.round(cy))) * w + Math.min(w - 1, Math.max(0, Math.round(cx)))];
  else bg /= bc;
  const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(w - 1, Math.ceil(cx + R));
  const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(h - 1, Math.ceil(cy + R));
  const r2 = R * R;
  let sw = 0, sd2 = 0, peak = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const v = bg - lum[y * w + x];
      if (v > peak) peak = v;
      if (v <= 0.15 * Math.max(peak, 1e-4) * 0 + 0) continue;
      // soft floor at ~0.3 grey levels to keep sky noise from inflating the moment
      const wv = v > 0.0012 ? v : 0;
      if (!wv) continue;
      sw += wv;
      sd2 += wv * d2;
    }
  }
  if (!(sw > 0)) return Math.max(2, R * 0.4);
  return Math.max(2.2, Math.sqrt(sd2 / sw) * 1.05);
}

function boxMeanValue(lum, w, h, x, y, r) {
  const rad = Math.max(2, Math.round(r * 1.5));
  let sum = 0, cnt = 0;
  const x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);
  const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad);
  for (let yy = y0; yy <= y1; yy += 2) {
    for (let xx = x0; xx <= x1; xx += 2) {
      sum += lum[yy * w + xx];
      cnt++;
    }
  }
  return cnt ? sum / cnt : lum[y * w + x];
}

function diskTouchesMask(mask, w, h, cx, cy, r) {
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  const r2 = r * r;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy <= r2 && mask[y * w + x]) return true;
    }
  }
  return false;
}

function ringForbiddenFraction(forbidden, w, h, cx, cy, rIn, rOut) {
  let total = 0, hit = 0;
  const steps = 24;
  for (let ri = 0; ri < 3; ri++) {
    const r = rIn + (rOut - rIn) * (ri / 2);
    for (let k = 0; k < steps; k++) {
      const a = (k / steps) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(a) * r), y = Math.round(cy + Math.sin(a) * r);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      total++;
      if (forbidden[y * w + x]) hit++;
    }
  }
  return total ? hit / total : 0;
}

const DEFAULT_DETECTOR = {
  id: DEFAULT_DETECTOR_ID,
  version: '15',
  detect(ctx, options) {
    const o = Object.assign({
      scales: [3, 5, 8, 12],
      threshold: 3.5,
      minAmplitude: 0.005,
      maxSpots: 40,
      allowBoundary: true,
      boundaryScoreBonus: 1.2,
      maxRingForbidden: 0.42
    }, options || {});
    // Work on the *original* rendered luminance: equalisation amplifies sensor
    // noise in smooth sky, whereas the dust signal is a low-frequency dip whose
    // local ring contrast survives on the un-equalised image. The high-pass
    // noise field only measures pixel noise (low-frequency dust is removed by
    // the 3x3 mean), so a broad spot cannot inflate its own noise floor.
    const src = (ctx.orig && ctx.orig.data && ctx.orig.width) ? ctx.orig : ctx.eq;
    const img = toRgba(src);
    const w = img.width, h = img.height, n = w * h;
    const lum = luminanceOf(img);
    const forbidden = ctx.forbidden || new Uint8Array(n);
    const skyMask = ctx.skyMask || new Uint8Array(n).fill(1);
    const cloudProb = ctx.cloudProb || new Float32Array(n);
    const norm = Math.min(w, h) / 900;

    // high-frequency noise field (3x3 high-pass) and its local energy
    const mean1 = boxMean(lum, w, h, 1);
    const hf = new Float32Array(n);
    const sqHf = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = lum[i] - mean1[i];
      hf[i] = v;
      sqHf[i] = v * v;
    }

    const maps = [];
    const best = new Float32Array(n);
    const bestScale = new Uint8Array(n);
    best.fill(-1e9);
    for (let s = 0; s < o.scales.length; s++) {
      const rs = Math.max(2, o.scales[s] * norm);
      const inner = boxMean(lum, w, h, Math.max(1, Math.round(rs * 0.75)));
      const outer = boxMean(lum, w, h, Math.max(2, Math.round(rs * 2.2)));
      const noise = boxMean(sqHf, w, h, Math.max(2, Math.round(rs * 2.2)));
      const contrast = new Float32Array(n);
      const score = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const c = outer[i] - inner[i];
        contrast[i] = c;
        const sd = Math.sqrt(Math.max(0, noise[i]));
        score[i] = c / (sd * 1.3 + 0.0025);
        if (score[i] > best[i]) { best[i] = score[i]; bestScale[i] = s; }
      }
      maps.push({ r: rs, contrast: contrast, score: score });
    }

    // local maxima on a 3x3 neighbourhood, strictly inside sky & outside forbidden
    const candidates = [];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const v = best[i];
        if (v < o.threshold) continue;
        let isMax = true;
        for (let dy = -1; dy <= 1 && isMax; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (best[(y + dy) * w + x + dx] > v) { isMax = false; break; }
          }
        }
        if (!isMax) continue;
        if (!skyMask[i] || forbidden[i]) continue;
        const m = maps[bestScale[i]];
        if (m.contrast[i] < o.minAmplitude) continue;
        candidates.push({ x: x, y: y, score: v, s: bestScale[i] });
      }
    }
    candidates.sort(function (a, b) { return b.score - a.score; });

    const distF = distanceToFeature(forbidden, w, h);
    const spots = [];
    for (let c = 0; c < candidates.length && spots.length < o.maxSpots; c++) {
      const cand = candidates[c];
      const m = maps[cand.s];
      const rEst = estimateRadius(lum, w, h, cand.x, cand.y, m.r * 2.3);
      const r = Math.max(2.2, Math.min(m.r * 1.7, rEst));
      const clearance = distF[cand.y * w + cand.x];
      // margin-aware: a spot whose feather-grown disk could touch the forbidden
      // region is treated as an edge spot and planned as Mask/Paint dabs.
      const touches = clearance <= r * 1.8 + 1;
      if (touches) {
        if (o.allowBoundary === false) continue;
        // a boundary spot must stand out clearly and have sky on most of its ring
        if (cand.score < o.threshold + o.boundaryScoreBonus) continue;
      }
      if (ringForbiddenFraction(forbidden, w, h, cand.x, cand.y, r * 1.05, r * 2.2) > o.maxRingForbidden) continue;
      let tooClose = false;
      for (let k = 0; k < spots.length; k++) {
        const sp = spots[k];
        if (Math.hypot(sp.x - cand.x, sp.y - cand.y) < Math.max(6, sp.r * 1.8, r * 1.8)) { tooClose = true; break; }
      }
      if (tooClose) continue;
      const edgeCase = touches ? 'aircraft_boundary' : 'pure_sky';
      const conf = clamp01(1 - Math.exp(-(cand.score - o.threshold + 1) / 6));
      const ci = cand.y * w + cand.x;
      const zone = cloudProb[ci] > 0.5 ? 'cloud' : 'clear';
      spots.push({
        x: cand.x, y: cand.y,
        nx: cand.x / w, ny: cand.y / h,
        r: Math.round(r * 100) / 100, nr: r / w,
        score: Math.round(cand.score * 100) / 100,
        confidence: Math.round(conf * 1000) / 1000,
        level: conf >= 0.55 ? 'high' : 'low',
        zone: zone,
        edgeCase: edgeCase
      });
    }
    return spots;
  }
};

registerDetector(DEFAULT_DETECTOR_ID, DEFAULT_DETECTOR);
// Backward-compatible alias for plans / hosts pinned to the previous id.
registerDetector('dust-v14-sky', DEFAULT_DETECTOR);

/**
 * Apply cross-image sensor dust priors (ISensorDustStore data) to detections.
 * `priors`: [{ nx, ny, nr, weight }] in the same normalised sensor/view space.
 */
function applyPriors(spots, priors, w, h, opts) {
  const o = opts || {};
  const boost = o.boost == null ? 0.25 : o.boost;
  const addMissing = o.addMissing !== false;
  const out = spots.map(function (s) { return Object.assign({}, s); });
  const list = Array.isArray(priors) ? priors : [];
  for (let p = 0; p < list.length; p++) {
    const pr = list[p];
    const px = pr.nx * w, py = pr.ny * h;
    let matched = false;
    for (let i = 0; i < out.length; i++) {
      const s = out[i];
      if (Math.hypot(s.x - px, s.y - py) <= Math.max(8, (pr.nr || 0.005) * w * 2.5)) {
        s.confidence = clamp01(s.confidence + (pr.weight == null ? 0.5 : pr.weight) * boost);
        s.level = s.confidence >= 0.55 ? 'high' : 'low';
        s.prior = true;
        matched = true;
      }
    }
    if (!matched && addMissing) {
      const conf = clamp01((pr.weight == null ? 0.5 : pr.weight) * (o.priorOnlyConfidence == null ? 0.55 : o.priorOnlyConfidence));
      if (conf > 0) {
        out.push({
          x: pr.nx * w, y: pr.ny * h,
          nx: pr.nx, ny: pr.ny,
          r: Math.max(2.5, (pr.nr || 0.005) * w),
          nr: pr.nr || 0.005,
          score: 0,
          confidence: conf,
          level: conf >= 0.55 ? 'high' : 'low',
          zone: pr.zone === 'cloud' ? 'cloud' : 'clear',
          edgeCase: 'pure_sky',
          fromPrior: true
        });
      }
    }
  }
  return out;
}

/* ---------- ISensorDustStore (in-memory reference implementation) ---------- */

function createSensorDustStore(initial) {
  let data = initial && typeof initial === 'object' ? initial : {};
  const keyOf = function (bodySerial, fNumber) {
    const f = Number(fNumber);
    const fk = Number.isFinite(f) ? (Math.round(f * 10) / 10).toFixed(1) : 'any';
    return String(bodySerial || 'unknown') + '@' + fk;
  };
  return {
    keyOf: keyOf,
    get: function (bodySerial, fNumber) {
      const k = keyOf(bodySerial, fNumber);
      const exact = data[k];
      if (exact) return exact.slice();
      const any = data[String(bodySerial || 'unknown') + '@any'];
      return any ? any.slice() : [];
    },
    add: function (bodySerial, fNumber, spots) {
      const k = keyOf(bodySerial, fNumber);
      const cur = data[k] || [];
      (spots || []).forEach(function (s) {
        const match = cur.find(function (c) {
          return Math.hypot(c.nx - s.nx, c.ny - s.ny) < Math.max(0.004, (c.nr || 0) * 1.5);
        });
        if (match) {
          match.hits = (match.hits || 1) + 1;
          match.weight = clamp01((match.weight || 0.3) + 0.12);
          match.nr = s.nr != null ? s.nr : match.nr;
        } else {
          cur.push({ nx: s.nx, ny: s.ny, nr: s.nr || 0.005, hits: 1, weight: 0.35, zone: s.zone || 'clear' });
        }
      });
      data[k] = cur;
      return cur;
    },
    prune: function (minWeight) {
      const min = minWeight == null ? 0.25 : minWeight;
      Object.keys(data).forEach(function (k) {
        data[k] = data[k].filter(function (p) { return (p.weight || 0) >= min; });
        if (!data[k].length) delete data[k];
      });
    },
    toJSON: function () { return JSON.parse(JSON.stringify(data)); }
  };
}

module.exports = {
  DEFAULT_DETECTOR_ID,
  registerDetector,
  getDetector,
  hasDetector,
  detect: function (ctx, options, detectorId) {
    return getDetector(detectorId).detect(ctx, options);
  },
  applyPriors,
  createSensorDustStore,
  _internal: { buildScoreMaps, estimateRadius, robustSigma, gaussBlur, diskTouchesMask, ringForbiddenFraction }
};
