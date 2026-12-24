'use strict';

/**
 * vision-onnx · guided-filter.js
 * Pure-JS O(1)/px Fast Guided Filter for cross-platform SAM / RMBG edge refinement.
 * Smooths low-res float probability masks against original RGB luminance so edges
 * snap crisply to real aircraft contours without OpenCV/Python dependencies.
 */

function boxBlurPass(src, dst, tmp, w, h, r) {
  if (r <= 0) {
    dst.set(src);
    return;
  }
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const fv = src[row];
    const lv = src[row + w - 1];
    let acc = (r + 1) * fv;
    for (let j = 0; j < r; j++) acc += src[row + Math.min(w - 1, j)];
    for (let x = 0; x < w; x++) {
      const ri = x + r < w ? src[row + x + r] : lv;
      const li = x - r - 1 >= 0 ? src[row + x - r - 1] : fv;
      acc += ri - li;
      tmp[row + x] = acc * inv;
    }
  }
  for (let x = 0; x < w; x++) {
    const fv = tmp[x];
    const lv = tmp[(h - 1) * w + x];
    let acc = (r + 1) * fv;
    for (let j = 0; j < r; j++) acc += tmp[Math.min(h - 1, j) * w + x];
    for (let y = 0; y < h; y++) {
      const ri = y + r < h ? tmp[(y + r) * w + x] : lv;
      const li = y - r - 1 >= 0 ? tmp[(y - r - 1) * w + x] : fv;
      acc += ri - li;
      dst[y * w + x] = acc * inv;
    }
  }
}

function sigmoidProbs(logits) {
  const n = logits.length;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const z = logits[i] < -20 ? -20 : (logits[i] > 20 ? 20 : logits[i]);
    out[i] = 1 / (1 + Math.exp(-z));
  }
  return out;
}

function guidedFilterGray(guideI, srcP, w, h, r, eps) {
  const rad = r != null ? r : 4;
  const e = eps != null ? eps : 0.004;
  const n = w * h;
  const tmp = new Float32Array(n);
  const meanI = new Float32Array(n);
  const meanP = new Float32Array(n);
  boxBlurPass(guideI, meanI, tmp, w, h, rad);
  boxBlurPass(srcP, meanP, tmp, w, h, rad);

  const II = new Float32Array(n);
  const IP = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const iv = guideI[i];
    II[i] = iv * iv;
    IP[i] = iv * srcP[i];
  }
  const corrI = new Float32Array(n);
  const corrIP = new Float32Array(n);
  boxBlurPass(II, corrI, tmp, w, h, rad);
  boxBlurPass(IP, corrIP, tmp, w, h, rad);

  const a = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const mI = meanI[i];
    const mP = meanP[i];
    const varI = Math.max(0, corrI[i] - mI * mI);
    const covIP = corrIP[i] - mI * mP;
    const ai = covIP / (varI + e);
    a[i] = ai;
    b[i] = mP - ai * mI;
  }
  const meanA = new Float32Array(n);
  const meanB = new Float32Array(n);
  boxBlurPass(a, meanA, tmp, w, h, rad);
  boxBlurPass(b, meanB, tmp, w, h, rad);

  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = meanA[i] * guideI[i] + meanB[i];
    out[i] = v < 0 ? 0 : (v > 1 ? 1 : v);
  }
  return out;
}

module.exports = { boxBlurPass, sigmoidProbs, guidedFilterGray };
