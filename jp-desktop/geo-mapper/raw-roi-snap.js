'use strict';

/**
 * geo-mapper · raw-roi-snap.js
 *
 * Layer-2 RAW local dark-spot snap: given a small ROI decoded around the
 * coarse coordinate, refine the dust spot centroid directly on raw pixels by
 * local high-pass weighted centroid. This locks the spot to the physical
 * sensor location, immune to lens-profile differences.
 */

function luminance(img) {
  const { data, width: w, height: h } = img;
  const out = new Float32Array(w * h);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) / 255;
  }
  return out;
}

function boxMean(src, w, h, r) {
  const rad = Math.max(1, Math.round(r));
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - rad), y1 = Math.min(h - 1, y + rad);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - rad), x1 = Math.min(w - 1, x + rad);
      let s = 0, c = 0;
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) { s += src[yy * w + xx]; c++; }
      out[y * w + x] = s / c;
    }
  }
  return out;
}

/**
 * Refine the dark-spot centroid inside a raw ROI.
 *
 * @param {object} opts
 * @param {object} opts.roi RGBA image ({data,width,height})
 * @param {number} opts.cx coarse center x in ROI pixels
 * @param {number} opts.cy coarse center y in ROI pixels
 * @param {number} [opts.searchR=10] maximum snap distance (px)
 * @param {number} [opts.highpassR=6] high-pass box radius (px)
 * @returns {{x:number,y:number,r:number,strength:number,ok:boolean}}
 */
function snapDarkSpot(opts) {
  const o = opts || {};
  const roi = o.roi;
  if (!roi || !roi.data || !roi.width || !roi.height) throw new Error('snapDarkSpot: invalid roi');
  const w = roi.width, h = roi.height;
  const lum = luminance(roi);
  const hpR = Math.max(2, Math.round(o.highpassR || 6));
  const bg = boxMean(lum, w, h, hpR);
  const searchR = Math.max(1, Math.round(o.searchR == null ? 10 : o.searchR));
  const cx = Number(o.cx), cy = Number(o.cy);
  const x0 = Math.max(0, Math.floor(cx - searchR)), x1 = Math.min(w - 1, Math.ceil(cx + searchR));
  const y0 = Math.max(0, Math.floor(cy - searchR)), y1 = Math.min(h - 1, Math.ceil(cy + searchR));

  let bestX = cx, bestY = cy, bestDip = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > searchR * searchR) continue;
      const dip = bg[y * w + x] - lum[y * w + x];
      if (dip > bestDip) { bestDip = dip; bestX = x; bestY = y; }
    }
  }
  if (!(bestDip > 0.004)) return { x: cx, y: cy, r: Math.max(2, hpR * 0.5), strength: Math.max(0, bestDip), ok: false };

  // weighted centroid around the peak (radius = highpassR)
  const wr = Math.max(2, Math.min(hpR, searchR));
  let sw = 0, sx = 0, sy = 0;
  for (let y = Math.max(0, Math.floor(bestY - wr)); y <= Math.min(h - 1, Math.ceil(bestY + wr)); y++) {
    for (let x = Math.max(0, Math.floor(bestX - wr)); x <= Math.min(w - 1, Math.ceil(bestX + wr)); x++) {
      const dx = x - bestX, dy = y - bestY;
      if (dx * dx + dy * dy > wr * wr) continue;
      const dip = bg[y * w + x] - lum[y * w + x];
      if (dip <= bestDip * 0.25) continue;
      const wt = dip - bestDip * 0.25;
      sw += wt; sx += wt * x; sy += wt * y;
    }
  }
  const nx = sw > 0 ? sx / sw : bestX, ny = sw > 0 ? sy / sw : bestY;

  // radial extent where dip drops to 25 % of the peak
  let rOut = 2;
  for (let r = 2; r <= Math.min(wr * 2, Math.ceil(w)); r++) {
    let s = 0, c = 0;
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      const xx = Math.round(nx + Math.cos(a) * r), yy = Math.round(ny + Math.sin(a) * r);
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      s += bg[yy * w + xx] - lum[yy * w + xx]; c++;
    }
    if (c && s / c > bestDip * 0.25) rOut = r + 0.5;
  }
  return {
    x: Math.round(nx * 100) / 100,
    y: Math.round(ny * 100) / 100,
    r: Math.round(rOut * 100) / 100,
    strength: Math.round(bestDip * 1e6) / 1e6,
    ok: true,
    deltaPx: Math.round(Math.hypot(nx - cx, ny - cy) * 100) / 100
  };
}

module.exports = { luminance, boxMean, snapDarkSpot };
