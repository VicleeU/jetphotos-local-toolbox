'use strict';

/**
 * dust-engine · source-planner.js
 *
 * Isophote-aligned gradient-matching source search + frequency-separated
 * seamless heal simulation + Equalize closed-loop auto QC.
 *
 * Everything here is pure computation on typed arrays.
 */

const { DEFAULTS, makeSpot, makePlan, clamp, clamp01 } = require('./contracts');
const { boxMean, distanceToFeature, luminanceOf, toRgba } = require('./segmenter');
const { buildDabs, chooseDabSourceShift, countIntrusion } = require('./edge-shape');
const spotFit = require('./spot-fit');

/* Fixed-mode radius multiplier kept for legacy / explicit fixed settings. */
const FIXED_RADIUS_GROW = 1.25;

/* ---------- colour ---------- */

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function rgbToLab(r, g, b) {
  const rl = srgbToLinear(r), gl = srgbToLinear(g), bl = srgbToLinear(b);
  let x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  let y = (0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl);
  let z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;
  const f = function (t) { return t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116); };
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function prepare(img) {
  const { data, width: w, height: h } = toRgba(img);
  const n = w * h;
  const Lab = new Float32Array(n * 3);
  const L = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = data[p] / 255, g = data[p + 1] / 255, b = data[p + 2] / 255;
    const lab = rgbToLab(r, g, b);
    Lab[i * 3] = lab[0]; Lab[i * 3 + 1] = lab[1]; Lab[i * 3 + 2] = lab[2];
    L[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
  }
  const gx = new Float32Array(n), gy = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const l = L[y * w + Math.max(0, x - 1)], r = L[y * w + Math.min(w - 1, x + 1)];
      const u = L[Math.max(0, y - 1) * w + x], d = L[Math.min(h - 1, y + 1) * w + x];
      gx[i] = (r - l) * 0.5;
      gy[i] = (d - u) * 0.5;
    }
  }
  const hf = new Float32Array(n);
  const blur = boxMean(L, w, h, Math.max(1, Math.round(Math.min(w, h) * 0.01)));
  for (let i = 0; i < n; i++) hf[i] = L[i] - blur[i];
  return { w: w, h: h, data: data, Lab: Lab, L: L, gx: gx, gy: gy, hf: hf };
}

/* ---------- ROI helpers ---------- */

function roiOf(cx, cy, half, w, h) {
  const x0 = Math.max(0, Math.floor(cx - half)), x1 = Math.min(w - 1, Math.ceil(cx + half));
  const y0 = Math.max(0, Math.floor(cy - half)), y1 = Math.min(h - 1, Math.ceil(cy + half));
  return { x0: x0, y0: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function gradAt(prep, x, y) {
  const xi = Math.round(clamp(x, 0, prep.w - 1)), yi = Math.round(clamp(y, 0, prep.h - 1));
  const i = yi * prep.w + xi;
  return { x: prep.gx[i], y: prep.gy[i] };
}

function meanLabDisk(prep, cx, cy, r) {
  const w = prep.w, h = prep.h;
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  let a = 0, b = 0, c = 0, cnt = 0;
  const r2 = r * r;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      const i = (y * w + x) * 3;
      a += prep.Lab[i]; b += prep.Lab[i + 1]; c += prep.Lab[i + 2];
      cnt++;
    }
  }
  return cnt ? [a / cnt, b / cnt, c / cnt] : [0, 0, 0];
}

function ringMeanLab(prep, cx, cy, rIn, rOut) {
  const w = prep.w, h = prep.h;
  const x0 = Math.max(0, Math.floor(cx - rOut)), x1 = Math.min(w - 1, Math.ceil(cx + rOut));
  const y0 = Math.max(0, Math.floor(cy - rOut)), y1 = Math.min(h - 1, Math.ceil(cy + rOut));
  let a = 0, b = 0, c = 0, cnt = 0;
  const ri2 = rIn * rIn, ro2 = rOut * rOut;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 < ri2 || d2 > ro2) continue;
      const i = (y * w + x) * 3;
      a += prep.Lab[i]; b += prep.Lab[i + 1]; c += prep.Lab[i + 2];
      cnt++;
    }
  }
  return cnt ? [a / cnt, b / cnt, c / cnt] : null;
}

function meanGradientRing(prep, cx, cy, rIn, rOut) {
  const w = prep.w, h = prep.h;
  const x0 = Math.max(0, Math.floor(cx - rOut)), x1 = Math.min(w - 1, Math.ceil(cx + rOut));
  const y0 = Math.max(0, Math.floor(cy - rOut)), y1 = Math.min(h - 1, Math.ceil(cy + rOut));
  let gx = 0, gy = 0, cnt = 0;
  const ri2 = rIn * rIn, ro2 = rOut * rOut;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 < ri2 || d2 > ro2) continue;
      const i = y * w + x;
      gx += prep.gx[i]; gy += prep.gy[i];
      cnt++;
    }
  }
  return cnt ? { x: gx / cnt, y: gy / cnt } : { x: 0, y: 0 };
}

function hfVarianceDisk(prep, cx, cy, r) {
  const w = prep.w, h = prep.h;
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  let sum = 0, sum2 = 0, cnt = 0;
  const r2 = r * r;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > r2) continue;
      const v = prep.hf[y * w + x];
      sum += v; sum2 += v * v; cnt++;
    }
  }
  if (!cnt) return 0;
  const m = sum / cnt;
  return Math.max(0, sum2 / cnt - m * m);
}

/* ---------- scoring (J(s), lower is better) ---------- */

const SCORE_WEIGHTS = Object.freeze({ lab: 1.0, grad: 0.5, hf: 0.4, iso: 0.4, dist: 0.15 });

/**
 * J(s): isophote/aligned gradient source score (spec §4.4).
 */
function scoreSource(prep, target, cand, opts) {
  const ws = Object.assign({}, SCORE_WEIGHTS, opts && opts.weights);
  const w = prep.w, h = prep.h;
  const R = target.r;
  const tc = { x: target.x, y: target.y };
  const tLab = ringMeanLab(prep, tc.x, tc.y, R * 1.05, R * 1.6) || meanLabDisk(prep, tc.x, tc.y, R);
  const tGrad = meanGradientRing(prep, tc.x, tc.y, R * 1.05, R * 1.6);
  const sLab = meanLabDisk(prep, cand.x, cand.y, R);
  // local Lab mean of the candidate ring to compare like-for-like sky tone
  const sRing = ringMeanLab(prep, cand.x, cand.y, R * 1.05, R * 1.6) || sLab;
  const sGrad = meanGradientRing(prep, cand.x, cand.y, R * 1.05, R * 1.6);
  const labDiff = Math.hypot(tLab[0] - sLab[0], tLab[1] - sLab[1], tLab[2] - sLab[2]) / 100;
  const ringDiff = Math.hypot(tLab[0] - sRing[0], tLab[1] - sRing[1], tLab[2] - sRing[2]) / 100;
  const d1 = Math.min(labDiff, ringDiff * 1.5 + labDiff * 0.5);
  const d2 = Math.hypot(tGrad.x - sGrad.x, tGrad.y - sGrad.y) * 200;
  const d3 = Math.sqrt(Math.max(0, hfVarianceDisk(prep, cand.x, cand.y, R))) * 400;
  const dx = cand.x - tc.x, dy = cand.y - tc.y;
  const dist = Math.hypot(dx, dy) || 1e-6;
  const gLen = Math.hypot(tGrad.x, tGrad.y);
  const d4 = gLen > 1e-5 ? Math.abs((dx * tGrad.x + dy * tGrad.y) / (dist * gLen)) : 0;
  const d5 = dist / Math.max(1e-6, R);
  const J = ws.lab * d1 + ws.grad * d2 + ws.hf * d3 + ws.iso * d4 + ws.dist * d5;
  return {
    score: J,
    terms: { lab: d1, grad: d2, hf: d3, iso: d4, dist: d5 },
    // simple 0..1 quality for display: closer to 1 is better
    quality: clamp01(1 - J / 2.2)
  };
}

/**
 * Search candidate source positions in the ring [2.2R, 6.5R] (edge cases up
 * to 8R) skipping forbidden area, other spots (dilated 2.2R) and borders.
 */
function findSourceCandidates(prep, target, opts) {
  const o = opts || {};
  const w = prep.w, h = prep.h;
  const R = target.r;
  const minD = R * (o.minDistFactor || DEFAULTS.sourceMinDistFactor);
  const maxD = R * (o.maxDistFactor || DEFAULTS.sourceMaxDistFactor);
  const forbidden = o.forbidden || null;
  const spots = o.spots || [];
  const topK = o.topK || DEFAULTS.topK;
  const step = Math.max(1, Math.round(R * (o.stepFactor || 0.5)));
  const results = [];
  const margin = R + 1;
  for (let dy = -maxD; dy <= maxD; dy += step) {
    for (let dx = -maxD; dx <= maxD; dx += step) {
      const dist = Math.hypot(dx, dy);
      if (dist < minD || dist > maxD) continue;
      const x = Math.round(target.x + dx), y = Math.round(target.y + dy);
      if (x < margin || y < margin || x >= w - margin || y >= h - margin) continue;
      // sample region must be clean sky
      let bad = false;
      if (forbidden) {
        for (let a = 0; a < 8 && !bad; a++) {
          const ang = (a / 8) * Math.PI * 2;
          for (let rr = R * 0.5; rr <= R * 1.2; rr += R * 0.35) {
            const sx = Math.round(x + Math.cos(ang) * rr), sy = Math.round(y + Math.sin(ang) * rr);
            if (sx < 0 || sy < 0 || sx >= w || sy >= h || forbidden[sy * w + sx]) { bad = true; break; }
          }
        }
      }
      if (bad) continue;
      for (let s = 0; s < spots.length && !bad; s++) {
        const sp = spots[s];
        if (sp === target) continue;
        if (Math.hypot(sp.x - x, sp.y - y) < Math.max(R * 2.2, sp.r + R)) bad = true;
      }
      if (bad) continue;
      const sc = scoreSource(prep, target, { x: x, y: y }, o);
      results.push({ x: x, y: y, score: sc.score, quality: sc.quality, terms: sc.terms });
    }
  }
  results.sort(function (a, b) { return a.score - b.score; });
  // keep spatially distinct top candidates
  const picked = [];
  for (let i = 0; i < results.length && picked.length < topK; i++) {
    const r = results[i];
    if (picked.some(function (p) { return Math.hypot(p.x - r.x, p.y - r.y) < Math.max(4, R); })) continue;
    picked.push(r);
  }
  return picked;
}

/* ---------- heal simulation (frequency-separated, harmonic low-freq) ---------- */

/**
 * Simulate LR-style heal (`SpotType="heal"`) inside the ROI.
 * `mask` is a hard 0/1 Uint8Array over the ROI.
 * Returns { rgb: Float32Array(rw*rh*3 0..1), alpha: Float32Array(rw*rh) }.
 */
function simulateHeal(opts) {
  const o = opts || {};
  const prep = o.prep;
  const roi = o.roi;
  const mask = o.mask;
  const dx = Math.round(o.dx || 0), dy = Math.round(o.dy || 0);
  const feather = o.feather == null ? DEFAULTS.featherSky : o.feather;
  const rw = roi.w, rh = roi.h, n = rw * rh;
  const rgb = new Float32Array(n * 3);
  const alphaF = new Float32Array(n);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x;
      alphaF[i] = mask[i] ? 1 : 0;
      const gx = roi.x0 + x, gy = roi.y0 + y;
      const p = (gy * prep.w + gx) * 4;
      rgb[i * 3] = prep.data[p] / 255;
      rgb[i * 3 + 1] = prep.data[p + 1] / 255;
      rgb[i * 3 + 2] = prep.data[p + 2] / 255;
    }
  }
  const radiusEst = Math.max(1, Math.sqrt(n / Math.max(1, o.diskArea || n)) * 4);
  const blurR = Math.max(1, Math.round((o.featherRadius || radiusEst) * 0.22));
  // soft alpha: blur of the hard mask
  const softA = boxMean(alphaF, rw, rh, Math.max(1, Math.round(feather * 2)));
  for (let i = 0; i < n; i++) alphaF[i] = clamp01(softA[i] * 1.35);

  // high-frequency texture of the source (from full image luminance)
  const srcHF = new Float32Array(n * 3);
  if (o.sourceHF) {
    srcHF.set(o.sourceHF);
  } else {
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const i = y * rw + x;
        const sx = clamp(roi.x0 + x + dx, 0, prep.w - 1), sy = clamp(roi.y0 + y + dy, 0, prep.h - 1);
        const si = Math.round(sy) * prep.w + Math.round(sx);
        // high-frequency luminance at source
        let mean = 0, cnt = 0;
        const rr = Math.max(1, blurR);
        for (let yy = -rr; yy <= rr; yy += Math.max(1, rr)) {
          for (let xx = -rr; xx <= rr; xx += Math.max(1, rr)) {
            const px = clamp(Math.round(sx) + xx, 0, prep.w - 1), py = clamp(Math.round(sy) + yy, 0, prep.h - 1);
            mean += prep.L[py * prep.w + px]; cnt++;
          }
        }
        mean /= cnt;
        const hf = prep.L[si] - mean;
        srcHF[i * 3] = hf; srcHF[i * 3 + 1] = hf; srcHF[i * 3 + 2] = hf;
      }
    }
  }

  // harmonic low-frequency interpolation inside the mask (Dirichlet boundary)
  const T = new Float32Array(n * 3);
  T.set(rgb);
  // initialise inside pixels with boundary mean
  const boundary = [];
  for (let y = 1; y < rh - 1; y++) {
    for (let x = 1; x < rw - 1; x++) {
      const i = y * rw + x;
      if (!mask[i]) continue;
      for (let k = 0; k < 4; k++) {
        const nx = x + [1, -1, 0, 0][k], ny = y + [0, 0, 1, -1][k];
        const ni = ny * rw + nx;
        if (!mask[ni]) boundary.push(ni);
      }
    }
  }
  for (let c = 0; c < 3; c++) {
    let bm = 0;
    for (let b = 0; b < boundary.length; b++) bm += rgb[boundary[b] * 3 + c];
    bm = boundary.length ? bm / boundary.length : 0;
    for (let i = 0; i < n; i++) if (mask[i]) T[i * 3 + c] = bm;
  }
  const maskCount = o.maskCount || mask.reduce(function (a, v) { return a + (v ? 1 : 0); }, 0);
  const iterRadius = Math.sqrt(Math.max(1, maskCount) / Math.PI);
  const iterations = o.iterations || Math.max(12, Math.min(220, Math.ceil(iterRadius * iterRadius * 1.0)));
  const tmp = new Float32Array(n * 3);
  for (let it = 0; it < iterations; it++) {
    tmp.set(T);
    for (let y = 1; y < rh - 1; y++) {
      for (let x = 1; x < rw - 1; x++) {
        const i = y * rw + x;
        if (!mask[i]) continue;
        const a = (y * rw + x - 1) * 3, b = (y * rw + x + 1) * 3;
        const u = ((y - 1) * rw + x) * 3, d = ((y + 1) * rw + x) * 3;
        for (let c = 0; c < 3; c++) {
          tmp[i * 3 + c] = 0.25 * (T[a + c] + T[b + c] + T[u + c] + T[d + c]);
        }
      }
    }
    T.set(tmp);
  }

  // composite: I_healed = (1 - a) * orig + a * (T_LF + S_HF)
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const a = alphaF[i];
    for (let c = 0; c < 3; c++) {
      const healed = clamp01(T[i * 3 + c] + srcHF[i * 3 + c] * 0.85);
      out[i * 3 + c] = a > 0 ? (1 - a) * rgb[i * 3 + c] + a * healed : rgb[i * 3 + c];
    }
  }
  return { rgb: out, alpha: alphaF, original: rgb, roi: roi, mask: mask };
}

function equalizeLuts(rgb, n) {
  const luts = [];
  for (let c = 0; c < 3; c++) {
    const H = new Uint32Array(256);
    for (let i = 0; i < n; i++) {
      const v = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + c] * 255)));
      H[v]++;
    }
    const L = new Uint8Array(256);
    const r0 = H[0];
    if (r0 === n || n <= 0) {
      for (let v = 0; v < 256; v++) L[v] = v;
    } else {
      let acc = 0;
      const denom = n - r0;
      for (let v = 0; v < 256; v++) {
        acc += H[v];
        L[v] = Math.round(255 * (acc - r0) / denom);
      }
    }
    luts.push(L);
  }
  return luts;
}

function applyLut(rgb, luts, n) {
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const v = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + c] * 255)));
      out[i * 3 + c] = luts[c][v] / 255;
    }
  }
  return out;
}

/**
 * Auto-QC metrics on a simulated heal result.
 *  - eqResidualDelta: residual high-frequency contrast inside the healed
 *    target under the Equalize mapping (lower = more invisible)
 *  - edgeRingArtifact: mean gradient jump across the target boundary (lower = no ring)
 */
function qualityMetrics(sim, roi, mask, o) {
  const rw = roi.w, rh = roi.h, n = rw * rh;
  const luts = equalizeLuts(sim.original, n);
  const eqHealed = applyLut(sim.rgb, luts, n);
  const eqOrig = applyLut(sim.original, luts, n);
  const luma = function (rgb, i) { return 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2]; };
  const Lh = new Float32Array(n), Lo = new Float32Array(n);
  for (let i = 0; i < n; i++) { Lh[i] = luma(eqHealed, i); Lo[i] = luma(eqOrig, i); }
  const blurRadius = Math.max(2, Math.round((o && o.blurR) || Math.sqrt(mask.filter(Boolean).length / Math.PI) * 0.6));
  const blurH = boxMean(Lh, rw, rh, blurRadius);
  const blurO = boxMean(Lo, rw, rh, blurRadius);

  // residual inside the mask (healed vs before) and on the clean surrounding sky
  let res = 0, resBase = 0, cnt = 0, resOut = 0, cntOut2 = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) {
      res += Math.abs(Lh[i] - blurH[i]);
      resBase += Math.abs(Lo[i] - blurO[i]);
      cnt++;
    } else {
      resOut += Math.abs(Lh[i] - blurH[i]);
      cntOut2++;
    }
  }
  const eqResidualDelta = cnt ? res / cnt : 0;
  const baselineResidual = cnt ? resBase / cnt : 0;
  const skyResidual = cntOut2 ? resOut / cntOut2 : 0;

  // boundary gradient artifact: compare mean |gradient| across boundary pixels
  const inDiv = distanceToFeature(mask, rw, rh);
  let ringIn = 0, cntIn = 0, ringOut = 0, cntOut = 0, bIn = 0, bOut = 0;
  for (let y = 1; y < rh - 1; y++) {
    for (let x = 1; x < rw - 1; x++) {
      const i = y * rw + x;
      const gx = Lh[i + 1] - Lh[i - 1], gy = Lh[i + rw] - Lh[i - rw];
      const gm = Math.hypot(gx, gy) * 0.5;
      const gxo = Lo[i + 1] - Lo[i - 1], gyo = Lo[i + rw] - Lo[i - rw];
      const gmo = Math.hypot(gxo, gyo) * 0.5;
      const d = mask[i] ? -inDiv[i] : inDiv[i];
      if (mask[i] && d <= 2.5) { ringIn += gm; bIn += gmo; cntIn++; }
      else if (!mask[i] && d <= 2.5) { ringOut += gm; bOut += gmo; cntOut++; }
    }
  }
  const gin = cntIn ? ringIn / cntIn : 0;
  const gout = cntOut ? ringOut / cntOut : 0;
  // edgeRingArtifact is the *change* introduced by healing across the boundary
  const edgeAfter = Math.abs(gin - gout);
  const edgeBefore = cntOut && cntIn ? Math.abs(bIn / cntIn - bOut / cntOut) : 0;
  const edgeRingArtifact = Math.abs(edgeAfter - edgeBefore) * 0.5 + Math.min(edgeAfter, edgeBefore) * 0.0;
  const maxResidual = o && o.maxResidual != null ? o.maxResidual : DEFAULTS.qcMaxResidualDelta;
  const maxEdge = o && o.maxEdge != null ? o.maxEdge : DEFAULTS.qcMaxEdgeRingArtifact;
  const residualOk = eqResidualDelta <= maxResidual || eqResidualDelta <= skyResidual * 1.2 + 1e-4;
  const edgeOk = edgeRingArtifact <= maxEdge || edgeRingArtifact <= edgeBefore * 0.5 + 0.004;
  return {
    eqResidualDelta: Math.round(eqResidualDelta * 1e6) / 1e6,
    edgeRingArtifact: Math.round(edgeRingArtifact * 1e6) / 1e6,
    passed: residualOk && edgeOk,
    measured: { residualRaw: eqResidualDelta, baselineResidual: baselineResidual, edgeRaw: edgeRingArtifact, edgeBefore: edgeBefore }
  };
}

/* ---------- plan builders ---------- */

function diskMask(roi, cx, cy, r) {
  const mask = new Uint8Array(roi.w * roi.h);
  const r2 = r * r;
  for (let y = 0; y < roi.h; y++) {
    for (let x = 0; x < roi.w; x++) {
      const dx = roi.x0 + x - cx, dy = roi.y0 + y - cy;
      if (dx * dx + dy * dy <= r2) mask[y * roi.w + x] = 1;
    }
  }
  return mask;
}

function dabsMask(roi, dabs) {
  const mask = new Uint8Array(roi.w * roi.h);
  for (let k = 0; k < dabs.length; k++) {
    const d = dabs[k];
    const x0 = Math.max(0, Math.floor(d.x - d.r - roi.x0)), x1 = Math.min(roi.w - 1, Math.ceil(d.x + d.r - roi.x0));
    const y0 = Math.max(0, Math.floor(d.y - d.r - roi.y0)), y1 = Math.min(roi.h - 1, Math.ceil(d.y + d.r - roi.y0));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = roi.x0 + x - d.x, dy = roi.y0 + y - d.y;
        if (dx * dx + dy * dy <= d.r * d.r) mask[y * roi.w + x] = 1;
      }
    }
  }
  return mask;
}

function evaluateHealCandidate(prep, roi, mask, dx, dy, feather, diskArea, qcOpts) {
  const sim = simulateHeal({ prep: prep, roi: roi, mask: mask, dx: dx, dy: dy, feather: feather, diskArea: diskArea });
  const metrics = qualityMetrics(sim, roi, mask, qcOpts);
  return { metrics: metrics, sim: sim };
}

/**
 * Plan a repair for one detection (px coordinates).
 *
 * @param {object} params
 * @param {object} params.prep prepare(orig image)
 * @param {object} params.detection { x, y, r, confidence, edgeCase, zone }
 * @param {object} params.seg segmentation result (width/height/forbidden)
 * @param {object[]} [params.allDetections]
 * @param {object} [params.options]
 * @returns {object} contract spot (normalised)
 */
function planSpot(params) {
  const o = params.options || {};
  const prep = params.prep;
  const det = params.detection;
  const w = prep.w, h = prep.h;
  const forbidden = params.seg && params.seg.forbidden ? params.seg.forbidden : new Uint8Array(w * h);
  const others = (params.allDetections || []).map(function (d) { return { x: d.x, y: d.y, r: d.r }; });
  const isEdge = det.edgeCase === 'aircraft_boundary';
  /* Auto-cover (default): measure the blob and solve R / feather so the opaque
     core covers the dust with a margin. coverMode 'fixed' restores the legacy
     fixed radiusGrow + featherSky/featherEdge behaviour. */
  const autoCover = o.coverMode !== 'fixed';
  let feather, radiusPx, fit = null;
  if (autoCover) {
    fit = spotFit.fitSpotRadius(prep, det, o);
    feather = clamp(fit.feather, 0, 1);
    radiusPx = fit.radiusPx;
  } else {
    feather = clamp(isEdge ? (o.featherEdge == null ? DEFAULTS.featherEdge : o.featherEdge) : (o.featherSky == null ? DEFAULTS.featherSky : o.featherSky), 0, 1);
    radiusPx = Math.max(2, det.r * (o.radiusGrow == null ? FIXED_RADIUS_GROW : o.radiusGrow));
  }
  const fitMeta = fit ? {
    rHint: Math.round(fit.rHint * 1000) / 1000,
    rMeas: fit.rMeas,
    rEff: fit.rEff,
    contrast: fit.contrast,
    grow: Math.round(fit.grow * 1000) / 1000,
    coreRatio: Math.round(fit.coreRatio * 1000) / 1000
  } : null;
  const selfRef = others.find(function (s) { return s.x === det.x && s.y === det.y; });

  if (isEdge) {
    const built = buildDabs({
      cx: det.x, cy: det.y, r: radiusPx, width: w, height: h, forbidden: forbidden,
      feather: feather, maxDabs: o.maxDabs || DEFAULTS.maxDabs, stepFactor: o.dabStepFactor || DEFAULTS.dabStepFactor
    });
    if (built && built.dabs.length) {
      const intrusion = countIntrusion(built.dabs, forbidden, w, h, feather);
      const shift = chooseDabSourceShift(built.dabs, {
        width: w, height: h, forbidden: forbidden,
        spots: others, self: selfRef, radiusPx: radiusPx, maxDistFactor: o.sourceEdgeMaxDistFactor || DEFAULTS.sourceEdgeMaxDistFactor
      });
      const pad = Math.ceil(radiusPx * 2.4);
      const roi = roiOf(det.x, det.y, pad, w, h);
      const mask = dabsMask(roi, built.dabs);
      const edgeCaseDx = shift ? shift.dx : 0, edgeCaseDy = shift ? shift.dy : 0;
      const ev = evaluateHealCandidate(prep, roi, mask, edgeCaseDx, edgeCaseDy, feather, built.dabs.reduce(function (a, d) { return a + Math.PI * d.r * d.r; }, 0), o.qc);
      const dabsNorm = built.dabs.map(function (d) { return { x: d.x / w, y: d.y / h, r: d.r / w }; });
      const spot = makeSpot({
        origin: det.origin || 'auto',
        zone: det.zone,
        edgeCase: 'aircraft_boundary',
        confidence: det.confidence,
        target: {
          shape: 'paint',
          feather: feather,
          opacity: 1,
          brushRadius: Math.max.apply(null, built.dabs.map(function (d) { return d.r; })) / w,
          dabs: dabsNorm,
          pinX: built.pinX / w,
          pinY: built.pinY / h
        },
        source: {
          cx: (built.pinX + edgeCaseDx) / w,
          cy: (built.pinY + edgeCaseDy) / h,
          score: shift ? 0.8 : 0.4,
          candidates: shift ? [{ cx: (built.pinX + edgeCaseDx) / w, cy: (built.pinY + edgeCaseDy) / h, score: 0.8 }] : []
        },
        verify: { eqResidualDelta: ev.metrics.eqResidualDelta, edgeRingArtifact: ev.metrics.edgeRingArtifact, passed: intrusion === 0 && ev.metrics.passed },
        id: det.id
      });
      if (fitMeta) spot.fit = fitMeta;
      if (intrusion > 0) spot.verify.passed = false;
      return spot;
    }
    // No safe crescent -> caller should demote / skip this spot
    return null;
  }

  // pure sky: ellipse
  const targets = others.map(function (s) { return { x: s.x, y: s.y, r: s.r }; });
  const cands = findSourceCandidates(prep, { x: det.x, y: det.y, r: radiusPx }, {
    forbidden: forbidden,
    spots: targets,
    topK: o.topK || DEFAULTS.topK,
    minDistFactor: o.sourceMinDistFactor || DEFAULTS.sourceMinDistFactor,
    maxDistFactor: o.sourceMaxDistFactor || DEFAULTS.sourceMaxDistFactor
  });
  const pad = Math.ceil(radiusPx * 3);
  const roi = roiOf(det.x, det.y, pad, w, h);
  const mask = diskMask(roi, det.x, det.y, radiusPx);
  const diskArea = Math.PI * radiusPx * radiusPx;
  const evaluated = [];
  const list = cands.length ? cands : [{ x: Math.min(w - 1, det.x + radiusPx * 3), y: det.y, quality: 0.2, score: 1.5 }];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const dx = c.x - det.x, dy = c.y - det.y;
    const ev = evaluateHealCandidate(prep, roi, mask, dx, dy, feather, diskArea, o.qc);
    evaluated.push({ cand: c, dx: dx, dy: dy, ev: ev });
  }
  evaluated.sort(function (a, b) {
    // prefer passed, then lower combined metric, then lower J
    if (a.ev.metrics.passed !== b.ev.metrics.passed) return a.ev.metrics.passed ? -1 : 1;
    const ma = a.ev.metrics.eqResidualDelta + a.ev.metrics.edgeRingArtifact + a.cand.score * 0.004;
    const mb = b.ev.metrics.eqResidualDelta + b.ev.metrics.edgeRingArtifact + b.cand.score * 0.004;
    return ma - mb;
  });
  let best = evaluated[0];
  let bestFeather = feather;
  /* If QC failed, try a slightly wider feather once — but never so wide that
     the opaque core stops covering the measured dust radius. */
  if (!best.ev.metrics.passed && feather < 0.95) {
    const coverCap = autoCover && fit ? (1 - 1.0 / fit.grow) : 0.95;
    const f2 = clamp(Math.min(feather + (autoCover ? 0.06 : 0.10), coverCap), 0, 1);
    if (f2 > feather + 0.004) {
      const ev2 = evaluateHealCandidate(prep, roi, mask, best.dx, best.dy, f2, diskArea, o.qc);
      if (ev2.metrics.eqResidualDelta + ev2.metrics.edgeRingArtifact < best.ev.metrics.eqResidualDelta + best.ev.metrics.edgeRingArtifact) {
        best = { cand: best.cand, dx: best.dx, dy: best.dy, ev: ev2 };
        bestFeather = f2;
      }
    }
  }
  const normCands = list.map(function (c) {
    return { cx: (det.x + (c.x - det.x)) / w, cy: (det.y + (c.y - det.y)) / h, score: c.quality != null ? c.quality : clamp01(1 - c.score) };
  });
  const spot = makeSpot({
    id: det.id,
    origin: det.origin || 'auto',
    zone: det.zone,
    edgeCase: 'pure_sky',
    confidence: det.confidence,
    target: {
      shape: 'ellipse',
      cx: det.x / w,
      cy: det.y / h,
      radius: Math.max(radiusPx / w, 1 / Math.max(w, 1)),
      feather: bestFeather,
      opacity: 1
    },
    source: {
      cx: (det.x + best.dx) / w,
      cy: (det.y + best.dy) / h,
      score: best.cand.quality != null ? best.cand.quality : clamp01(1 - (best.cand.score || 0)),
      candidates: normCands
    },
    verify: {
      eqResidualDelta: best.ev.metrics.eqResidualDelta,
      edgeRingArtifact: best.ev.metrics.edgeRingArtifact,
      passed: best.ev.metrics.passed
    }
  });
  if (fitMeta) spot.fit = fitMeta;
  return spot;
}

/**
 * Full plan builder.
 * ctx: { orig (same dims as eq), eq, segmentation, detections, options, viewToRaw?, masks? }
 */
function buildRepairPlan(ctx) {
  const o = ctx.options || {};
  const eq = toRgba(ctx.eq);
  const orig = ctx.orig && ctx.orig.width === eq.width && ctx.orig.height === eq.height ? ctx.orig : ctx.eq;
  const prep = prepare(orig);
  const dets = (ctx.detections || []).slice();
  const spots = [];
  const rejected = [];
  for (let i = 0; i < dets.length; i++) {
    const det = dets[i];
    const spot = planSpot({
      prep: prep,
      detection: det,
      seg: ctx.segmentation,
      allDetections: dets.filter(function (_, k) { return k !== i; }),
      options: o
    });
    if (spot) spots.push(spot);
    else rejected.push({ detection: det, reason: 'no_safe_crescent' });
  }
  const plan = makePlan({
    engine: ctx.engine,
    image: { width: eq.width, height: eq.height },
    masks: ctx.masks || {},
    spots: spots,
    meta: {
      contentHash: ctx.contentHash || '',
      viewToRaw: ctx.viewToRaw || null,
      rejected: rejected,
      exif: ctx.exif || null
    }
  });
  return plan;
}

module.exports = {
  SCORE_WEIGHTS,
  srgbToLinear,
  rgbToLab,
  prepare,
  scoreSource,
  findSourceCandidates,
  simulateHeal,
  equalizeLuts,
  qualityMetrics,
  planSpot,
  buildRepairPlan
};
