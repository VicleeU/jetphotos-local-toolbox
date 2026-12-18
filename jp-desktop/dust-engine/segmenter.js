'use strict';

/**
 * dust-engine · segmenter.js
 *
 * Pure computation segmenter: turns RGBA pixels (+ optional host-provided
 * subject alpha from CoreML / ONNX) into
 *   - soft sky probability / binary sky mask
 *   - guided-filter refined subject alpha
 *   - ForbiddenMask = Dilate(alpha > 0.15, safetyMarginPx) ∪ (1 - skyMask)
 * It never talks to Electron, the DOM, sockets or XML.
 *
 * Image objects are `{ data: Uint8ClampedArray|Uint8Array (RGBA), width, height }`.
 */

const { clamp, clamp01 } = require('./contracts');

const SUBJECT_ALPHA_THRESHOLD = 0.15;

/* ---------- basic helpers ---------- */

function toRgba(img) {
  if (!img || !img.data || !img.width || !img.height) throw new Error('segmenter: invalid image');
  const w = img.width | 0, h = img.height | 0;
  let data = img.data;
  if (!(data instanceof Uint8ClampedArray)) data = new Uint8ClampedArray(data);
  return { data: data, width: w, height: h };
}

function luminanceOf(img) {
  const { data, width: w, height: h } = toRgba(img);
  const out = new Float32Array(w * h);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
  }
  return out;
}

function makeUniform(size, v) {
  const a = new Float32Array(size);
  a.fill(v == null ? 1 : v);
  return a;
}

/* ---------- box filter via integral images ---------- */

function integral(src, w, h) {
  const iw = w + 1;
  const out = new Float64Array(iw * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    const srcRow = y * w;
    const dstRow = (y + 1) * iw;
    const prevRow = y * iw;
    for (let x = 0; x < w; x++) {
      row += src[srcRow + x];
      out[dstRow + x + 1] = out[prevRow + x + 1] + row;
    }
  }
  return out;
}

function boxMean(src, w, h, r) {
  const rad = Math.max(0, Math.round(r));
  if (rad <= 0) return Float32Array.from(src);
  const I = integral(src, w, h);
  const iw = w + 1;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);
      const sum = I[(y1 + 1) * iw + (x1 + 1)] - I[y0 * iw + (x1 + 1)] - I[(y1 + 1) * iw + x0] + I[y0 * iw + x0];
      out[y * w + x] = sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
    }
  }
  return out;
}

/* ---------- guided filter (He et al.) ---------- */

/**
 * Edge-refining guided filter. `guide` is a grayscale float array (0..1),
 * `input` is the soft mask to refine. Returns Float32Array in 0..1.
 */
function guidedFilter(guide, input, w, h, r, eps) {
  const rad = Math.max(1, Math.round(r == null ? 2 : r));
  const ep = eps == null ? 1e-3 : eps;
  const meanI = boxMean(guide, w, h, rad);
  const meanP = boxMean(input, w, h, rad);
  const prod = new Float32Array(w * h);
  const sq = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    prod[i] = guide[i] * input[i];
    sq[i] = guide[i] * guide[i];
  }
  const meanIP = boxMean(prod, w, h, rad);
  const meanII = boxMean(sq, w, h, rad);
  const a = new Float32Array(w * h);
  const b = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const varI = meanII[i] - meanI[i] * meanI[i];
    const cov = meanIP[i] - meanI[i] * meanP[i];
    const ai = cov / (varI + ep);
    a[i] = ai;
    b[i] = meanP[i] - ai * meanI[i];
  }
  const meanA = boxMean(a, w, h, rad);
  const meanB = boxMean(b, w, h, rad);
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    out[i] = clamp01(meanA[i] * guide[i] + meanB[i]);
  }
  return out;
}

/* ---------- exact Euclidean distance transform (Felzenszwalb) ---------- */

const EDT_INF = 1e20;

function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0;
  z[0] = -EDT_INF;
  z[1] = EDT_INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = EDT_INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) + f[p];
  }
}

/**
 * Squared Euclidean distance (in px²) from every pixel to the nearest pixel
 * where `feature[i] === 0` is *false* (i.e. binary feature array 0/1; distance
 * is measured to the nearest 1-pixel). Returns Float32Array of squared px.
 */
function distanceTransformSquared(binary, w, h) {
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  const tmp = new Float64Array(w * h);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = binary[y * w + x] ? 0 : EDT_INF;
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) tmp[y * w + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = tmp[y * w + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) out[y * w + x] = d[x];
  }
  return out;
}

/** Euclidean distance in px to the nearest pixel where binary[i] === 1. */
function distanceToFeature(binary, w, h) {
  const sq = distanceTransformSquared(binary, w, h);
  const out = new Float32Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = Math.sqrt(sq[i]);
  return out;
}

/* ---------- morphology ---------- */

function dilateMask(mask, w, h, radius) {
  const r = Math.max(0, Math.round(radius));
  if (r <= 0) return Uint8Array.from(mask);
  const dist = distanceToFeature(mask, w, h);
  const out = new Uint8Array(w * h);
  const r2 = r * r;
  for (let i = 0; i < out.length; i++) out[i] = (dist[i] <= r + 1e-6 || dist[i] * dist[i] <= r2) ? 1 : 0;
  return out;
}

/** Binary sky heuristic used when no AI sky model is provided. */
function estimateSkyProb(img) {
  const { data, width: w, height: h } = toRgba(img);
  const lum = luminanceOf(img);
  const blur = boxMean(lum, w, h, Math.max(2, Math.round(Math.min(w, h) * 0.01)));
  const prob = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, p = i * 4;
      const r = data[p] / 255, g = data[p + 1] / 255, b = data[p + 2] / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx <= 0 ? 0 : (mx - mn) / mx;
      const L = lum[i];
      // blue or neutral bright: sky & clouds. Warm/dark/very saturated -> not sky.
      const blueish = clamp01((b - r) * 6 + 0.35);
      const bright = clamp01((L - 0.22) / 0.30);
      const neutral = clamp01(1 - Math.max(0, sat - 0.35) * 3);
      const flat = clamp01(1 - Math.abs(L - blur[i]) * 14);
      // vertical prior: sky rarely occupies the very bottom rows
      const vertical = clamp01(1.15 - (y / Math.max(1, h - 1)) * 0.45);
      const s = clamp01((blueish * 0.45 + bright * 0.35 + neutral * 0.20) * flat * vertical);
      prob[i] = s;
    }
  }
  return prob;
}

/**
 * Connected sky region growing from the top edge: keeps only pixels reachable
 * from the top rows through sky-like pixels. Removes bright ground/building
 * blobs that are not connected to the top of the frame.
 */
function growSkyFromTop(prob, w, h, threshold) {
  const th = threshold == null ? 0.42 : threshold;
  const seen = new Uint8Array(w * h);
  const stack = [];
  const pass = (x, y) => {
    const i = y * w + x;
    if (seen[i] || prob[i] < th) return;
    seen[i] = 1;
    stack.push(i);
  };
  for (let x = 0; x < w; x++) pass(x, 0);
  // also start from top corners of side columns (a wing can occupy the top centre)
  for (let y = 0; y < Math.min(h, Math.round(h * 0.15)); y++) {
    pass(0, y);
    pass(w - 1, y);
  }
  while (stack.length) {
    const i = stack.pop();
    const x = i % w, y = (i - x) / w;
    if (x > 0) pass(x - 1, y);
    if (x < w - 1) pass(x + 1, y);
    if (y > 0) pass(x, y - 1);
    if (y < h - 1) pass(x, y + 1);
  }
  return seen;
}

/**
 * Fill only *dust-sized* holes fully enclosed by sky (specks that lower the
 * local sky probability and would otherwise punch a tiny hole in the
 * connected sky mask — exactly where we need to detect dust).
 *
 * A large non-sky region completely surrounded by sky (an aircraft in flight,
 * a distant tower) is NOT a dust hole: it must stay non-sky / forbidden. The
 * area and bounding-box limits below separate the two. Non-sky pixels
 * connected to any image border (ground, buildings, trees) are never filled.
 */
function fillSkyHoles(connected, w, h, opts) {
  const o = opts || {};
  const n = w * h;
  const maxArea = o.maxArea != null ? o.maxArea : Math.max(64, Math.round(n * 0.0012));
  const maxDim = o.maxDim != null ? o.maxDim : Math.max(12, Math.round(Math.min(w, h) * 0.035));
  const visited = new Uint8Array(n);
  const out = Uint8Array.from(connected);
  const stack = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const start = y * w + x;
      if (connected[start] || visited[start]) continue;
      stack.length = 0;
      stack.push(start);
      visited[start] = 1;
      const cells = [];
      let tooBig = false, touches = false;
      let minx = x, maxx = x, miny = y, maxy = y;
      while (stack.length) {
        const j = stack.pop();
        const jx = j % w, jy = (j - jx) / w;
        if (!tooBig) {
          cells.push(j);
          if (cells.length > maxArea) tooBig = true;
          if (jx < minx) minx = jx; else if (jx > maxx) maxx = jx;
          if (jy < miny) miny = jy; else if (jy > maxy) maxy = jy;
          if (jx === 0 || jy === 0 || jx === w - 1 || jy === h - 1) touches = true;
        }
        if (jx > 0 && !connected[j - 1] && !visited[j - 1]) { visited[j - 1] = 1; stack.push(j - 1); }
        if (jx < w - 1 && !connected[j + 1] && !visited[j + 1]) { visited[j + 1] = 1; stack.push(j + 1); }
        if (jy > 0 && !connected[j - w] && !visited[j - w]) { visited[j - w] = 1; stack.push(j - w); }
        if (jy < h - 1 && !connected[j + w] && !visited[j + w]) { visited[j + w] = 1; stack.push(j + w); }
      }
      if (tooBig || touches) continue;
      if ((maxx - minx + 1) > maxDim || (maxy - miny + 1) > maxDim) continue;
      for (let k = 0; k < cells.length; k++) out[cells[k]] = 1;
    }
  }
  return out;
}

/**
 * Full segmentation entry point.
 *
 * @param {object} opts
 * @param {object} opts.image RGBA image ({data,width,height})
 * @param {Float32Array|Uint8Array|number[]} [opts.subjectAlpha] host AI subject alpha (0..1)
 * @param {number} [opts.safetyMarginPx=3] margin around the subject (px on this image)
 * @param {number} [opts.guidedRadius=2] guided filter radius (px)
 * @returns {{width:number,height:number,skyMask:Uint8Array,skyProb:Float32Array,subjectMask:Float32Array,forbidden:Uint8Array,cloudProb:Float32Array,distanceToForbidden:Float32Array}}
 */
function segment(opts) {
  const o = opts || {};
  const img = toRgba(o.image);
  const w = img.width, h = img.height;
  const lum = luminanceOf(img);
  const n = w * h;
  const margin = Math.max(0, Number(o.safetyMarginPx == null ? 3 : o.safetyMarginPx));

  let subjectAlpha;
  if (o.subjectAlpha && o.subjectAlpha.length === n) {
    subjectAlpha = new Float32Array(n);
    for (let i = 0; i < n; i++) subjectAlpha[i] = clamp01(o.subjectAlpha[i]);
    const rad = Math.max(1, Math.round(o.guidedRadius == null ? 2 : o.guidedRadius));
    subjectAlpha = guidedFilter(lum, subjectAlpha, w, h, rad, o.guidedEps == null ? 1e-3 : o.guidedEps);
  } else {
    subjectAlpha = new Float32Array(n);
  }

  const skyProbRaw = o.skyProb && o.skyProb.length === n ? Float32Array.from(o.skyProb) : estimateSkyProb(img);
  const connected = growSkyFromTop(skyProbRaw, w, h, o.skyThreshold == null ? 0.42 : o.skyThreshold);
  const skyFilled = o.fillHoles === false ? connected : fillSkyHoles(connected, w, h);
  const skyMask = new Uint8Array(n);
  const skyProb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    skyMask[i] = skyFilled[i] ? 1 : 0;
    skyProb[i] = skyFilled[i] ? Math.max(skyProbRaw[i], 0.42) : 0;
  }

  // subject pixels = AI alpha > 0.15, or (when no AI alpha is supplied) every
  // non-sky pixel; dilated by the safety margin so repair touches neither the
  // aircraft nor any structure just outside the sky.
  const subjectRaw = new Uint8Array(n);
  const hasAlpha = !!(o.subjectAlpha && o.subjectAlpha.length === n);
  for (let i = 0; i < n; i++) {
    subjectRaw[i] = hasAlpha ? (subjectAlpha[i] > SUBJECT_ALPHA_THRESHOLD ? 1 : 0) : (skyMask[i] ? 0 : 1);
  }
  const subjectDilated = dilateMask(subjectRaw, w, h, margin);

  const forbidden = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    forbidden[i] = (subjectDilated[i] || !skyMask[i]) ? 1 : 0;
  }

  const distanceToForbidden = distanceToFeature(forbidden, w, h);

  // cloud probability: high local texture / luminance variance inside sky
  const cloudProb = new Float32Array(n);
  const rC = Math.max(4, Math.round(Math.min(w, h) * 0.02));
  const meanL = boxMean(lum, w, h, rC);
  const sq = new Float32Array(n);
  for (let i = 0; i < n; i++) sq[i] = lum[i] * lum[i];
  const meanSq = boxMean(sq, w, h, rC);
  for (let i = 0; i < n; i++) {
    const varr = Math.max(0, meanSq[i] - meanL[i] * meanL[i]);
    const sd = Math.sqrt(varr);
    cloudProb[i] = skyMask[i] ? clamp01((sd - 0.018) / 0.09) : 0;
  }

  return {
    width: w,
    height: h,
    skyMask: skyMask,
    skyProb: skyProb,
    subjectMask: subjectAlpha,
    forbidden: forbidden,
    cloudProb: cloudProb,
    distanceToForbidden: distanceToForbidden
  };
}

module.exports = {
  SUBJECT_ALPHA_THRESHOLD,
  toRgba,
  luminanceOf,
  boxMean,
  makeUniform,
  guidedFilter,
  distanceTransformSquared,
  distanceToFeature,
  dilateMask,
  estimateSkyProb,
  growSkyFromTop,
  fillSkyHoles,
  segment
};
