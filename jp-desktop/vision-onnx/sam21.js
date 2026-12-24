'use strict';

/**
 * vision-onnx · sam21.js
 * Cross-platform ONNX Prompt-to-Mask runner for SAM 2.1 Hiera-Small (Windows).
 * Uses `sam21_small_encoder.onnx` + `sam21_small_decoder.onnx` in models-win/.
 * Includes dual high-resolution skip features (256x256 and 128x128) for sharp edges.
 */

const ort = require('onnxruntime-node');
const sharp = require('sharp');
const { sigmoidProbs, guidedFilterGray } = require('./guided-filter');

const SAM_SIZE = 1024;
const OUT_MAX_EDGE = 640;
const MEAN = [123.675, 116.28, 103.53];
const STD_INV = [1 / 58.395, 1 / 57.12, 1 / 57.375];

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function encodeBitMask(binU8, w, h) {
  const total = w * h;
  const bytes = Buffer.alloc(Math.ceil(total / 8));
  for (let i = 0; i < total; i++) {
    if (binU8[i]) bytes[i >> 3] |= (1 << (7 - (i & 7)));
  }
  return { w, h, b64: bytes.toString('base64') };
}

function keepLargestComponent(bin, w, h) {
  return keepComponents(bin, w, h, null);
}

function keepComponents(bin, w, h, minRatio) {
  const n = w * h;
  const vis = new Int32Array(n);
  const stack = [];
  const areas = new Map();
  let bestCid = 0;
  let bestArea = 0;
  let cid = 0;
  for (let i0 = 0; i0 < n; i0++) {
    if (!bin[i0] || vis[i0]) continue;
    cid++;
    stack.length = 0;
    stack.push(i0);
    vis[i0] = cid;
    let area = 0;
    while (stack.length) {
      const q = stack.pop();
      area++;
      const qx = q % w;
      const qy = (q - qx) / w;
      if (qx > 0 && bin[q - 1] && !vis[q - 1]) { vis[q - 1] = cid; stack.push(q - 1); }
      if (qx < w - 1 && bin[q + 1] && !vis[q + 1]) { vis[q + 1] = cid; stack.push(q + 1); }
      if (qy > 0 && bin[q - w] && !vis[q - w]) { vis[q - w] = cid; stack.push(q - w); }
      if (qy < h - 1 && bin[q + w] && !vis[q + w]) { vis[q + w] = cid; stack.push(q + w); }
    }
    areas.set(cid, area);
    if (area > bestArea) {
      bestArea = area;
      bestCid = cid;
    }
  }
  const out = new Uint8Array(n);
  if (!bestCid) return out;
  const keep = new Set([bestCid]);
  if (minRatio != null && minRatio > 0) {
    const minArea = Math.max(20, Math.round(bestArea * minRatio));
    for (const [k, a] of areas.entries()) {
      if (a >= minArea) keep.add(k);
    }
  }
  for (let i = 0; i < n; i++) if (keep.has(vis[i])) out[i] = 1;
  return out;
}

async function segmentWithSam(imgInput, prompt, deps) {
  const t0 = Date.now();
  const getSession = deps && deps.getSession;
  if (typeof getSession !== 'function') {
    return { ok: false, error: 'onnx getSession missing' };
  }
  const p = prompt && typeof prompt === 'object' ? prompt : {};

  let inputBuf = null;
  if (Buffer.isBuffer(imgInput)) {
    inputBuf = imgInput;
  } else if (typeof imgInput === 'string') {
    const m = /^data:image\/[\w.+-]+;base64,(.+)$/.exec(imgInput);
    if (m) inputBuf = Buffer.from(m[1], 'base64');
  }
  if (!inputBuf) return { ok: false, error: 'invalid image input' };

  const meta = await sharp(inputBuf).metadata();
  const origW = meta.width || 0;
  const origH = meta.height || 0;
  if (origW < 16 || origH < 16) return { ok: false, error: 'image too small' };

  const scale = SAM_SIZE / Math.max(origW, origH);
  const newW = Math.max(1, Math.min(SAM_SIZE, Math.round(origW * scale)));
  const newH = Math.max(1, Math.min(SAM_SIZE, Math.round(origH * scale)));

  const { data: rgb } = await sharp(inputBuf)
    .resize(newW, newH, { fit: 'fill', kernel: 'lanczos3' })
    .extend({ top: 0, left: 0, bottom: SAM_SIZE - newH, right: SAM_SIZE - newW, background: { r: 0, g: 0, b: 0 } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const plane = SAM_SIZE * SAM_SIZE;
  const chw = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const base = i * 3;
    chw[i] = (rgb[base] - MEAN[0]) * STD_INV[0];
    chw[plane + i] = (rgb[base + 1] - MEAN[1]) * STD_INV[1];
    chw[2 * plane + i] = (rgb[base + 2] - MEAN[2]) * STD_INV[2];
  }

  const encSess = await getSession('sam21_small_encoder.onnx', { allowDml: false });
  const decSess = await getSession('sam21_small_decoder.onnx', { allowDml: false });

  const encOut = await encSess.run({ image: new ort.Tensor('float32', chw, [1, 3, SAM_SIZE, SAM_SIZE]) });
  const emb = encOut.image_embeddings;
  const h0 = encOut.high_res_feats_0;
  const h1 = encOut.high_res_feats_1;

  const outSc = Math.min(1, OUT_MAX_EDGE / Math.max(origW, origH));
  const dw = Math.max(16, Math.round(origW * outSc));
  const dh = Math.max(16, Math.round(origH * outSc));

  // Build 0..1 grayscale guide luminance aligned to (dw, dh) for Fast Guided Filter
  const { data: guideRgb } = await sharp(inputBuf)
    .resize(dw, dh, { fit: 'fill', kernel: 'lanczos3' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const guideGray = new Float32Array(dw * dh);
  const inv255 = 1 / 255;
  for (let i = 0; i < dw * dh; i++) {
    const p3 = i * 3;
    guideGray[i] = (0.299 * guideRgb[p3] + 0.587 * guideRgb[p3 + 1] + 0.114 * guideRgb[p3 + 2]) * inv255;
  }

  async function decodeOnce(box, posPts, negPts) {
    const coords = [];
    const labels = [];
    if (box && Number(box.w) > 0.005 && Number(box.h) > 0.005) {
      coords.push(clamp(Number(box.x) || 0, 0, 1) * newW, clamp(Number(box.y) || 0, 0, 1) * newH);
      labels.push(2);
      coords.push(clamp((Number(box.x) || 0) + (Number(box.w) || 0), 0, 1) * newW, clamp((Number(box.y) || 0) + (Number(box.h) || 0), 0, 1) * newH);
      labels.push(3);
    }
    const pushArr = (arr, lbl) => {
      if (!Array.isArray(arr)) return;
      for (const pt of arr) {
        let x = null, y = null;
        if (Array.isArray(pt) && pt.length >= 2) { x = Number(pt[0]); y = Number(pt[1]); }
        else if (pt && typeof pt === 'object' && pt.x != null && pt.y != null) { x = Number(pt.x); y = Number(pt.y); }
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        coords.push(clamp(x, 0, 1) * newW, clamp(y, 0, 1) * newH);
        labels.push(lbl);
      }
    };
    pushArr(posPts, 1);
    pushArr(negPts, 0);
    if (!labels.length) return null;

    const decOut = await decSess.run({
      image_embeddings: emb,
      high_res_feats_0: h0,
      high_res_feats_1: h1,
      point_coords: new ort.Tensor('float32', Float32Array.from(coords), [1, labels.length, 2]),
      point_labels: new ort.Tensor('float32', Float32Array.from(labels), [1, labels.length])
    });
    const masksT = decOut.masks;
    const iouData = decOut.iou_predictions.data;
    const numMasks = masksT.dims[1];
    const mH = masksT.dims[2];
    const mW = masksT.dims[3];
    let bestIdx = 0;
    let bestIou = -1e9;
    for (let k = 0; k < numMasks; k++) {
      if (iouData[k] > bestIou) { bestIou = iouData[k]; bestIdx = k; }
    }
    const validW = (mW * newW) / SAM_SIZE;
    const validH = (mH * newH) / SAM_SIZE;
    const mData = masksT.data;
    const baseOff = bestIdx * mH * mW;
    const logits = new Float32Array(dw * dh);
    for (let y = 0; y < dh; y++) {
      const sy = clamp(((y + 0.5) / dh) * validH - 0.5, 0, mH - 1);
      const y0 = Math.floor(sy);
      const y1 = Math.min(mH - 1, y0 + 1);
      const fy = sy - y0;
      const rowOff = y * dw;
      for (let x = 0; x < dw; x++) {
        const sx = clamp(((x + 0.5) / dw) * validW - 0.5, 0, mW - 1);
        const x0 = Math.floor(sx);
        const x1 = Math.min(mW - 1, x0 + 1);
        const fx = sx - x0;
        const v00 = mData[baseOff + y0 * mW + x0];
        const v10 = mData[baseOff + y0 * mW + x1];
        const v01 = mData[baseOff + y1 * mW + x0];
        const v11 = mData[baseOff + y1 * mW + x1];
        logits[rowOff + x] = (v00 + (v10 - v00) * fx) * (1 - fy) + (v01 + (v11 - v01) * fx) * fy;
      }
    }
    // Continuous 0..1 sigmoid probabilities -> Fast Guided Filter snaps edges to real RGB silhouette
    const rawProb = sigmoidProbs(logits);
    const smoothProb = guidedFilterGray(guideGray, rawProb, dw, dh, 4, 0.004);
    const rawBin = new Uint8Array(dw * dh);
    let fgCount = 0;
    for (let i = 0; i < dw * dh; i++) {
      if (smoothProb[i] >= 0.5) { rawBin[i] = 1; fgCount++; }
    }
    if (fgCount < 20) return null;
    return { rawBin, score: clamp(bestIou, 0, 1) };
  }

  // Pass 1: Full aircraft mask
  const fullDec = await decodeOnce(p.aircraftBox, p.posPoints, p.negPoints);
  if (!fullDec) return { ok: false, error: 'empty sam2.1 mask' };
  const cleanFull = keepLargestComponent(fullDec.rawBin, dw, dh);
  let xMin = dw, xMax = -1, yMin = dh, yMax = -1;
  for (let y = 0; y < dh; y++) {
    const row = y * dw;
    for (let x = 0; x < dw; x++) {
      if (cleanFull[row + x]) {
        if (x < xMin) xMin = x;
        if (x > xMax) xMax = x;
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
      }
    }
  }
  if (xMax < xMin) return { ok: false, error: 'empty sam2.1 mask' };

  // Pass 2: Core fuselage barrel mask (reuses emb/h0/h1, clipped strictly inside cleanFull)
  let coreMask = null;
  let coreScore = null;
  if (p.coreBox || (Array.isArray(p.corePosPoints) && p.corePosPoints.length)) {
    const coreDec = await decodeOnce(p.coreBox, p.corePosPoints, p.coreNegPoints);
    if (coreDec) {
      const intersected = new Uint8Array(dw * dh);
      let cCnt = 0;
      for (let i = 0; i < dw * dh; i++) {
        if (coreDec.rawBin[i] && cleanFull[i]) { intersected[i] = 1; cCnt++; }
      }
      if (cCnt >= 20) {
        // Keep all significant fuselage segments (>=8% of largest) so an occluding engine/wing never chops off the tailcone
        const cleanCore = keepComponents(intersected, dw, dh, 0.08);
        coreMask = encodeBitMask(cleanCore, dw, dh);
        coreScore = coreDec.score;
      }
    }
  }

  const out = {
    ok: true,
    engine: 'onnx-sam2.1-small',
    score: fullDec.score,
    elapsedMs: Date.now() - t0,
    aircraftBox: {
      x: Number((xMin / dw).toFixed(5)),
      y: Number((yMin / dh).toFixed(5)),
      w: Number(((xMax - xMin + 1) / dw).toFixed(5)),
      h: Number(((yMax - yMin + 1) / dh).toFixed(5))
    },
    fullMask: encodeBitMask(cleanFull, dw, dh)
  };
  if (coreMask) {
    out.coreMask = coreMask;
    out.coreScore = coreScore;
  }
  return out;
}

module.exports = { segmentWithSam };
