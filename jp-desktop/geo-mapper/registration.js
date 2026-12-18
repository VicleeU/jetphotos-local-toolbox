'use strict';

/**
 * geo-mapper · registration.js
 *
 * Layer-3 visual registration fallback: when a spot sits in complex clouds and
 * the raw ROI snap cannot lock it, estimate the residual (translation + scale)
 * between the exported view and the raw thumbnail via normalized
 * cross-correlation on downscaled luminance images. Pure computation.
 */

function grayscaleDownscale(img, maxSide) {
  // img: {data RGBA, width, height} or {L Float32Array, width, height}
  const w0 = img.width, h0 = img.height;
  const scale = Math.min(1, (maxSide || 256) / Math.max(w0, h0));
  const w = Math.max(8, Math.round(w0 * scale)), h = Math.max(8, Math.round(h0 * scale));
  const out = new Float32Array(w * h);
  const src = img.L || null;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = Math.min(w0 - 1, Math.floor((x + 0.5) * w0 / w));
      const sy = Math.min(h0 - 1, Math.floor((y + 0.5) * h0 / h));
      const i = sy * w0 + sx;
      if (src) out[y * w + x] = src[i];
      else {
        const p = i * 4;
        out[y * w + x] = (0.299 * img.data[p] + 0.587 * img.data[p + 1] + 0.114 * img.data[p + 2]) / 255;
      }
    }
  }
  return { L: out, width: w, height: h, scaleX: w / w0, scaleY: h / h0 };
}

/**
 * Normalized cross-correlation of `mov` shifted by (dx, dy) px against `ref`.
 * Both are {L, width, height} of the same size; overlap must be at least 35 %.
 */
function ncc(ref, mov, dx, dy) {
  const w = ref.width, h = ref.height;
  let n = 0, sA = 0, sB = 0, sAA = 0, sBB = 0, sAB = 0;
  for (let y = 0; y < h; y++) {
    const my = y + dy;
    if (my < 0 || my >= h) continue;
    for (let x = 0; x < w; x++) {
      const mx = x + dx;
      if (mx < 0 || mx >= w) continue;
      const a = ref.L[y * w + x], b = mov.L[my * w + mx];
      n++; sA += a; sB += b; sAA += a * a; sBB += b * b; sAB += a * b;
    }
  }
  if (n < w * h * 0.35) return -Infinity;
  const num = sAB - sA * sB / n;
  const den = Math.sqrt(Math.max(1e-12, (sAA - sA * sA / n) * (sBB - sB * sB / n)));
  return num / den;
}

/**
 * Estimate the integer translation (dx, dy) such that
 * mov(x + dx, y + dy) best matches ref(x, y). Coarse-to-fine search.
 * @returns {{dx:number, dy:number, score:number, ok:boolean}}
 */
function estimateShift(ref, mov, opts) {
  const o = opts || {};
  const maxShift = Math.max(1, Math.round(o.maxShift || Math.min(ref.width, ref.height) * 0.15));
  let best = { dx: 0, dy: 0, score: -Infinity };
  const step = Math.max(1, Math.round(o.coarseStep || 4));
  for (let dy = -maxShift; dy <= maxShift; dy += step) {
    for (let dx = -maxShift; dx <= maxShift; dx += step) {
      const s = ncc(ref, mov, dx, dy);
      if (s > best.score) best = { dx: dx, dy: dy, score: s };
    }
  }
  // refine around the coarse best
  const cx = best.dx, cy = best.dy;
  for (let dy = cy - step; dy <= cy + step; dy++) {
    for (let dx = cx - step; dx <= cx + step; dx++) {
      if (Math.abs(dx) > maxShift || Math.abs(dy) > maxShift) continue;
      const s = ncc(ref, mov, dx, dy);
      if (s > best.score) best = { dx: dx, dy: dy, score: s };
    }
  }
  return { dx: best.dx, dy: best.dy, score: best.score, ok: best.score > (o.minScore == null ? 0.5 : o.minScore) };
}

/**
 * Similarity fallback (scale + translation): `ref` is the exported view luma,
 * `mov` the raw thumbnail luma. Returns mapping from view px to raw px:
 *   rawX = (viewX * scale + dx), rawY = (viewY * scale + dy)
 * coordinates are in each image's own pixel space.
 */
function registerSimilarity(refImg, movImg, opts) {
  const o = opts || {};
  const ref = grayscaleDownscale(refImg, o.maxSide || 256);
  const mov = grayscaleDownscale(movImg, o.maxSide || 256);
  const scales = o.scales || [0.94, 0.97, 1.0, 1.03, 1.06];
  let best = null;
  for (let s = 0; s < scales.length; s++) {
    const sc = scales[s];
    // resample mov to ref grid scaled by sc around centre
    const w = ref.width, h = ref.height;
    const res = { L: new Float32Array(w * h), width: w, height: h };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = Math.round((x - w / 2) * sc + mov.width / 2);
        const sy = Math.round((y - h / 2) * sc + mov.height / 2);
        const xi = Math.max(0, Math.min(w - 1, Math.round(sx * mov.width / w)));
        const yi = Math.max(0, Math.min(h - 1, Math.round(sy * mov.height / h)));
        res.L[y * w + x] = mov.L[yi * mov.width + xi];
      }
    }
    const sh = estimateShift(ref, res, Object.assign({}, o, { maxShift: Math.min(w, h) * 0.12 }));
    const score = sh.score;
    if (!best || score > best.score) best = { scale: sc, dx: sh.dx, dy: sh.dy, score: score };
  }
  const refScaleX = ref.width / refImg.width, refScaleY = ref.height / refImg.height;
  const movScaleX = mov.width / movImg.width, movScaleY = mov.height / movImg.height;
  // view px -> raw px: viewPx * (movW/refW) ... then undo shift
  const toRawX = (movImg.width / ref.width);
  const toRawY = (movImg.height / ref.height);
  return {
    scale: best.scale,
    dx: best.dx,
    dy: best.dy,
    score: best.score,
    ok: best.score > (o.minScore == null ? 0.5 : o.minScore),
    // rawX = (viewX - dx * (refW/viewW?) ...) simplified linear mapping with central scale
    mapViewPxToRawPx: function (vx, vy) {
      const rx = (vx * refScaleX) / (best.scale || 1) - best.dx;
      const ry = (vy * refScaleY) / (best.scale || 1) - best.dy;
      return { x: rx * toRawX, y: ry * toRawY };
    },
    meta: { refScaleX, refScaleY, movScaleX, movScaleY }
  };
}

module.exports = { grayscaleDownscale, ncc, estimateShift, registerSimilarity };
