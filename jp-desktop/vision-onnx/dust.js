'use strict';

const ort = require('onnxruntime-node');
const sharp = require('sharp');

function decodeInput(input) {
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === 'string') {
    const m = /^data:image\/\w+;base64,(.+)$/.exec(input);
    if (m) return Buffer.from(m[1], 'base64');
    return input;
  }
  throw new Error('invalid image input');
}

function boxBlurPass(src, dst, tmp, w, h, r) {
  if (r <= 0) {
    dst.set(src);
    return;
  }
  const inv = 1.0 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const fv = src[row], lv = src[row + w - 1];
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
    const fv = tmp[x], lv = tmp[(h - 1) * w + x];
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

function gaussBlur1D(src, w, h, sigma) {
  const wIdeal = Math.sqrt(12.0 * sigma * sigma / 3.0 + 1.0);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl -= 1;
  const wu = wl + 2;
  const mIdeal = (12.0 * sigma * sigma - 3 * wl * wl - 12 * wl - 9.0) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const r0 = Math.trunc(((0 < m ? wl : wu) - 1) / 2);
  const r1 = Math.trunc(((1 < m ? wl : wu) - 1) / 2);
  const r2 = Math.trunc(((2 < m ? wl : wu) - 1) / 2);

  const n = w * h;
  const a = new Float32Array(src);
  const b = new Float32Array(n);
  const tmp = new Float32Array(n);
  boxBlurPass(a, b, tmp, w, h, Math.max(1, r0));
  boxBlurPass(b, a, tmp, w, h, Math.max(1, r1));
  boxBlurPass(a, b, tmp, w, h, Math.max(1, r2));
  return b;
}

function dilateEllipse(src, w, h, rad) {
  const out = new Float32Array(w * h);
  const offsets = [];
  const r2 = rad * rad;
  for (let dy = -rad; dy <= rad; dy++) {
    for (let dx = -rad; dx <= rad; dx++) {
      if (dx * dx + dy * dy <= r2) offsets.push([dx, dy]);
    }
  }
  const nOff = offsets.length;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let mv = 0;
      for (let k = 0; k < nOff; k++) {
        const xx = Math.min(w - 1, Math.max(0, x + offsets[k][0]));
        const yy = Math.min(h - 1, Math.max(0, y + offsets[k][1]));
        const v = src[yy * w + xx];
        if (v > mv) mv = v;
      }
      out[row + x] = mv;
    }
  }
  return out;
}

function morphBox1D(src, w, h, r, isMax) {
  const n = w * h;
  const tmp = new Float32Array(n);
  const dq = new Int32Array(Math.max(w, h) + 2 * r + 4);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let head = 0, tail = 0;
    for (let i = 0; i < w + r; i++) {
      const xi = Math.min(w - 1, i);
      const v = src[row + xi];
      if (isMax) {
        while (tail > head && src[row + Math.min(w - 1, dq[tail - 1])] <= v) tail--;
      } else {
        while (tail > head && src[row + Math.min(w - 1, dq[tail - 1])] >= v) tail--;
      }
      dq[tail++] = i;
      const xOut = i - r;
      if (xOut >= 0) {
        const leftLim = xOut - r;
        while (head < tail && dq[head] < leftLim) head++;
        tmp[row + xOut] = src[row + Math.min(w - 1, Math.max(0, dq[head]))];
      }
    }
  }

  const out = new Float32Array(n);
  for (let x = 0; x < w; x++) {
    let head = 0, tail = 0;
    for (let i = 0; i < h + r; i++) {
      const yi = Math.min(h - 1, i);
      const v = tmp[yi * w + x];
      if (isMax) {
        while (tail > head && tmp[Math.min(h - 1, dq[tail - 1]) * w + x] <= v) tail--;
      } else {
        while (tail > head && tmp[Math.min(h - 1, dq[tail - 1]) * w + x] >= v) tail--;
      }
      dq[tail++] = i;
      const yOut = i - r;
      if (yOut >= 0) {
        const topLim = yOut - r;
        while (head < tail && dq[head] < topLim) head++;
        out[yOut * w + x] = tmp[Math.min(h - 1, Math.max(0, dq[head])) * w + x];
      }
    }
  }
  return out;
}

function blackTopHatBox(src, w, h, r, scale) {
  const dil = morphBox1D(src, w, h, r, true);
  const cls = morphBox1D(dil, w, h, r, false);
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    out[i] = Math.min(5.0, Math.max(0.0, (cls[i] - src[i]) * scale));
  }
  return out;
}

async function loadRGBFloat(input) {
  const src = decodeInput(input);
  const { data, info } = await sharp(src)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, n = w * h;
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  const inv = 1.0 / 255.0;
  for (let i = 0; i < n; i++) {
    r[i] = data[i * 3] * inv;
    g[i] = data[i * 3 + 1] * inv;
    b[i] = data[i * 3 + 2] * inv;
  }
  return { w, h, r, g, b };
}

async function detectDust(origInput, eqInput, sens, { getSession }) {
  try {
    const [oImg, eImg] = await Promise.all([loadRGBFloat(origInput), loadRGBFloat(eqInput)]);
    const W = Math.min(oImg.w, eImg.w);
    const H = Math.min(oImg.h, eImg.h);
    const W2 = Math.floor(W / 2) * 2;
    const H2 = Math.floor(H / 2) * 2;
    if (W2 < 64 || H2 < 64) return { ok: false, error: 'image too small' };
    const N = W2 * H2;

    const oR = new Float32Array(N), oG = new Float32Array(N), oB = new Float32Array(N);
    const eR = new Float32Array(N), eG = new Float32Array(N), eB = new Float32Array(N);
    for (let y = 0; y < H2; y++) {
      for (let x = 0; x < W2; x++) {
        const siO = y * oImg.w + x, siE = y * eImg.w + x, di = y * W2 + x;
        oR[di] = oImg.r[siO]; oG[di] = oImg.g[siO]; oB[di] = oImg.b[siO];
        eR[di] = eImg.r[siE]; eG[di] = eImg.g[siE]; eB[di] = eImg.b[siE];
      }
    }

    // 1. Sky Semantic Region Masks (exact 1:1 parity with jp-vision.swift)
    const Y = new Float32Array(N), sat = new Float32Array(N), Y2 = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const r = oR[i], g = oG[i], b = oB[i];
      const yv = 0.299 * r + 0.587 * g + 0.114 * b;
      Y[i] = yv; Y2[i] = yv * yv;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      sat[i] = (mx - mn) / (mx + 1e-4);
    }

    const grad = new Float32Array(N);
    for (let y = 1; y < H2 - 1; y++) {
      const r0 = (y - 1) * W2, r1 = y * W2, r2 = (y + 1) * W2;
      for (let x = 1; x < W2 - 1; x++) {
        const gx = ((Y[r0 + x + 1] + 2 * Y[r1 + x + 1] + Y[r2 + x + 1]) -
                    (Y[r0 + x - 1] + 2 * Y[r1 + x - 1] + Y[r2 + x - 1])) * 0.25;
        const gy = ((Y[r2 + x - 1] + 2 * Y[r2 + x] + Y[r2 + x + 1]) -
                    (Y[r0 + x - 1] + 2 * Y[r0 + x] + Y[r0 + x + 1])) * 0.25;
        grad[r1 + x] = Math.sqrt(gx * gx + gy * gy);
      }
    }
    const hf = gaussBlur1D(grad, W2, H2, 5.0);
    const ym4 = gaussBlur1D(Y, W2, H2, 4.0);
    const y2m4 = gaussBlur1D(Y2, W2, H2, 4.0);
    const subjRaw = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const ys4 = Math.sqrt(Math.max(0, y2m4[i] - ym4[i] * ym4[i]));
      const a = Math.min(1, Math.max(0, (hf[i] - 0.015) / 0.020));
      const b = Math.min(1, Math.max(0, (ys4 - 0.028) / 0.030));
      subjRaw[i] = Math.max(a, b);
    }
    const subjDil = dilateEllipse(subjRaw, W2, H2, 5);
    const subjP = gaussBlur1D(subjDil, W2, H2, 4.0);
    for (let i = 0; i < N; i++) subjP[i] = Math.min(1, Math.max(0, subjP[i]));

    const ym24 = gaussBlur1D(Y, W2, H2, 24.0);
    const ym48 = gaussBlur1D(Y, W2, H2, 48.0);
    const sm32 = gaussBlur1D(sat, W2, H2, 32.0);
    const hp24sq = new Float32Array(N), hp48sq = new Float32Array(N), shpsq = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const d24 = Y[i] - ym24[i]; hp24sq[i] = d24 * d24;
      const d48 = Y[i] - ym48[i]; hp48sq[i] = d48 * d48;
      const ds = sat[i] - sm32[i]; shpsq[i] = ds * ds;
    }
    const me24 = gaussBlur1D(hp24sq, W2, H2, 16.0);
    const me48 = gaussBlur1D(hp48sq, W2, H2, 28.0);
    const sme = gaussBlur1D(shpsq, W2, H2, 20.0);
    const cloudRaw = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const c1 = Math.min(1, Math.max(0, (Math.sqrt(Math.max(0, me24[i])) - 0.0038) / 0.0065));
      const c2 = Math.min(1, Math.max(0, (Math.sqrt(Math.max(0, me48[i])) - 0.0065) / 0.0110));
      const c3 = Math.min(1, Math.max(0, (Math.sqrt(Math.max(0, sme[i])) - 0.0080) / 0.0140)) * 0.85;
      cloudRaw[i] = Math.max(c1, c2, c3) * (1.0 - subjP[i]);
    }
    const cloudP = gaussBlur1D(cloudRaw, W2, H2, 10.0);
    const clearP = new Float32Array(N);
    let sumClear = 0, sumCloud = 0, sumSubj = 0;
    for (let i = 0; i < N; i++) {
      cloudP[i] = Math.min(1, Math.max(0, cloudP[i]));
      const cp = Math.min(1, Math.max(0, (1.0 - subjP[i]) * (1.0 - cloudP[i])));
      clearP[i] = cp;
      sumClear += cp; sumCloud += cloudP[i]; sumSubj += subjP[i];
    }

    // 2. Build 8-Channel Physics-Invariant Input Tensor
    const eqY = new Float32Array(N), orY = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      eqY[i] = (eR[i] + eG[i] + eB[i]) / 3.0;
      orY[i] = (oR[i] + oG[i] + oB[i]) / 3.0;
    }
    const bg6 = gaussBlur1D(eqY, W2, H2, 6.0);
    const bg12 = gaussBlur1D(eqY, W2, H2, 12.0);
    const bg22 = gaussBlur1D(eqY, W2, H2, 22.0);
    const bgB10 = gaussBlur1D(eB, W2, H2, 10.0);
    const bgO10 = gaussBlur1D(orY, W2, H2, 10.0);

    const padH = (8 - (H2 % 8)) % 8;
    const padW = (8 - (W2 % 8)) % 8;
    const pH = H2 + padH, pW = W2 + padW;
    const plane = pH * pW;
    const tensor0 = new Float32Array(8 * plane);
    for (let y = 0; y < pH; y++) {
      const sy = y < H2 ? y : Math.max(0, 2 * H2 - 2 - y);
      const dY = y * pW;
      for (let x = 0; x < pW; x++) {
        const sx = x < W2 ? x : Math.max(0, 2 * W2 - 2 - x);
        const si = sy * W2 + sx;
        const di = dY + x;
        const b12 = bg12[si];
        tensor0[0 * plane + di] = Math.min(4.0, Math.max(-2.0, (bg6[si] - eqY[si]) * 6.0));
        tensor0[1 * plane + di] = Math.min(4.0, Math.max(-2.0, (b12 - eqY[si]) * 6.0));
        tensor0[2 * plane + di] = Math.min(4.0, Math.max(-2.0, (bg22[si] - eqY[si]) * 6.0));
        tensor0[3 * plane + di] = Math.min(4.0, Math.max(-2.0, ((b12 - eqY[si]) / Math.max(0.12, b12)) * 4.0));
        tensor0[4 * plane + di] = Math.min(4.0, Math.max(-2.0, (bgB10[si] - eB[si]) * 6.0));
        tensor0[5 * plane + di] = Math.min(4.0, Math.max(-2.0, (bgO10[si] - orY[si]) * 25.0));
        tensor0[6 * plane + di] = clearP[si];
        tensor0[7 * plane + di] = cloudP[si];
      }
    }

    // 3. Stage-1 U-Net with 4x Flip-TTA
    const dustSess = await getSession('jp-dust.onnx');
    const outH = H2 >> 1, outW = W2 >> 1;
    const pOutH = pH >> 1, pOutW = pW >> 1;
    const flipBuf = new Float32Array(8 * plane);

    const runStage1Pass = async (flipH, flipV) => {
      let srcArr = tensor0;
      if (flipH || flipV) {
        for (let c = 0; c < 8; c++) {
          const cOff = c * plane;
          for (let y = 0; y < pH; y++) {
            const sy = flipV ? (pH - 1 - y) : y;
            const sRow = cOff + sy * pW;
            const dRow = cOff + y * pW;
            if (flipH) {
              for (let x = 0; x < pW; x++) flipBuf[dRow + x] = tensor0[sRow + (pW - 1 - x)];
            } else {
              flipBuf.set(tensor0.subarray(sRow, sRow + pW), dRow);
            }
          }
        }
        srcArr = flipBuf;
      }
      const outMap = await dustSess.run({ input: new ort.Tensor('float32', srcArr, [1, 8, pH, pW]) });
      const oPtr = outMap.heatmap.data;
      const res = new Float32Array(outW * outH);
      for (let y = 0; y < outH; y++) {
        const sy = flipV ? (pOutH - 1 - y) : y;
        const sRow = sy * pOutW;
        const dRow = y * outW;
        for (let x = 0; x < outW; x++) {
          const sx = flipH ? (pOutW - 1 - x) : x;
          res[dRow + x] = oPtr[sRow + sx];
        }
      }
      return res;
    };

    const pass0 = await runStage1Pass(false, false);
    const passH = await runStage1Pass(true, false);
    const passV = await runStage1Pass(false, true);
    const passHV = await runStage1Pass(true, true);

    const probTTA = new Float32Array(outW * outH);
    const probRaw = new Float32Array(outW * outH);
    const cldHalf = new Float32Array(outW * outH);
    for (let y = 0; y < outH; y++) {
      const fy = y * 2;
      for (let x = 0; x < outW; x++) {
        const fx = x * 2;
        const sp = (subjP[fy * W2 + fx] + subjP[fy * W2 + fx + 1] +
                    subjP[(fy + 1) * W2 + fx] + subjP[(fy + 1) * W2 + fx + 1]) * 0.25;
        const cp = (cloudP[fy * W2 + fx] + cloudP[fy * W2 + fx + 1] +
                    cloudP[(fy + 1) * W2 + fx] + cloudP[(fy + 1) * W2 + fx + 1]) * 0.25;
        const idx = y * outW + x;
        cldHalf[idx] = cp;
        const mask = sp < 0.55 ? 1.0 : 0.0;
        probTTA[idx] = (pass0[idx] + passH[idx] + passV[idx] + passHV[idx]) * 0.25 * mask;
        probRaw[idx] = pass0[idx] * mask;
      }
    }

    // 4. High-Recall Proposal Extraction + Local Sky Z-Score Backup
    const rawProps = [];
    const propClr = 0.045, propCld = 0.038;
    const minProp = Math.min(propClr, propCld) * 0.85;
    for (let y = 1; y < outH - 1; y++) {
      for (let x = 1; x < outW - 1; x++) {
        const p = probTTA[y * outW + x];
        if (p < minProp) continue;
        let isMax = true;
        for (let dy = -2; dy <= 2 && isMax; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= outH) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= outW) continue;
            if (probTTA[yy * outW + xx] > p) { isMax = false; break; }
          }
        }
        if (!isMax) continue;
        const cp = cldHalf[y * outW + x];
        if (p >= propClr * (1.0 - cp) + propCld * cp) {
          rawProps.push({ score: p, x: x * 2 + 1, y: y * 2 + 1, pTTA: p, pRaw: probRaw[y * outW + x] });
        }
      }
    }

    const dipO = new Float32Array(N), dipOsq = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const d = bgO10[i] - orY[i];
      dipO[i] = d; dipOsq[i] = d * d;
    }
    const varO = gaussBlur1D(dipOsq, W2, H2, 14.0);
    const zO = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (clearP[i] > 0.65 && subjP[i] < 0.20) {
        const sd = Math.max(0.0022, Math.sqrt(Math.max(1e-7, varO[i])));
        zO[i] = dipO[i] / sd;
      }
    }
    const zOs = gaussBlur1D(zO, W2, H2, 2.5);
    const extraZ = [];
    for (let y = 3; y < H2 - 3; y++) {
      for (let x = 3; x < W2 - 3; x++) {
        const zv = zOs[y * W2 + x];
        if (zv < 1.55) continue;
        let isMax = true;
        for (let dy = -5; dy <= 5 && isMax; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H2) continue;
          for (let dx = -5; dx <= 5; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= W2) continue;
            if (zOs[yy * W2 + xx] > zv) { isMax = false; break; }
          }
        }
        if (isMax) extraZ.push([zv, x, y]);
      }
    }
    extraZ.sort((a, b) => b[0] - a[0]);
    for (let i = 0; i < Math.min(30, extraZ.length); i++) {
      const [zv, x0, y0] = extraZ[i];
      const hy = Math.min(outH - 1, y0 >> 1), hx = Math.min(outW - 1, x0 >> 1);
      const pt = probTTA[hy * outW + hx], pr = probRaw[hy * outW + hx];
      rawProps.push({ score: pt + 0.01 * Math.min(zv, 4.0), x: x0, y: y0, pTTA: pt, pRaw: pr });
    }

    rawProps.sort((a, b) => b.score - a.score);
    const props = [];
    for (const pr of rawProps) {
      let dup = false;
      for (const k of props) {
        const dx = pr.x - k.x, dy = pr.y - k.y;
        if (dx * dx + dy * dy < 121.0) { dup = true; break; }
      }
      if (!dup) {
        props.push(pr);
        if (props.length >= 180) break;
      }
    }

    // 5. Stage-2 Full-Res 48x48 Fused Refiner (v13 6-ch + v14 8-ch 4-View SE-ResNet)
    let refSess = null, ref14Sess = null;
    try { refSess = await getSession('jp-dust-refiner.onnx'); } catch {}
    try { ref14Sess = await getSession('jp-dust-refiner-v14.onnx'); } catch {}

    const weberFull = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const b12 = bg12[i];
      weberFull[i] = Math.min(5.0, Math.max(-2.0, ((b12 - eqY[i]) / Math.max(0.12, b12)) * 5.0));
    }

    let thE7 = null, thE13 = null, thO9 = null, claheO = null, neutMin = null, neutSpr = null;
    if (ref14Sess && props.length > 0) {
      thE7 = blackTopHatBox(eqY, W2, H2, 7, 5.0);
      thE13 = blackTopHatBox(eqY, W2, H2, 13, 5.0);
      thO9 = blackTopHatBox(orY, W2, H2, 9, 30.0);
      const mu24 = gaussBlur1D(orY, W2, H2, 24.0);
      const d24 = new Float32Array(N), d24sq = new Float32Array(N);
      for (let i = 0; i < N; i++) { const d = mu24[i] - orY[i]; d24[i] = d; d24sq[i] = d * d; }
      const var24 = gaussBlur1D(d24sq, W2, H2, 24.0);
      claheO = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        claheO[i] = Math.min(5.0, Math.max(-3.0, d24[i] / Math.max(0.0020, Math.sqrt(Math.max(1e-7, var24[i])))));
      }
      const bgR = gaussBlur1D(oR, W2, H2, 10.0);
      const bgG = gaussBlur1D(oG, W2, H2, 10.0);
      const bgB = gaussBlur1D(oB, W2, H2, 10.0);
      neutMin = new Float32Array(N);
      neutSpr = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        const dr = (bgR[i] - oR[i]) / Math.max(0.05, bgR[i]);
        const dg = (bgG[i] - oG[i]) / Math.max(0.05, bgG[i]);
        const db = (bgB[i] - oB[i]) / Math.max(0.05, bgB[i]);
        const mn = Math.min(dr, dg, db);
        const mx = Math.max(dr, dg, db);
        neutMin[i] = Math.min(5.0, Math.max(-2.0, mn * 35.0));
        neutSpr[i] = Math.min(5.0, Math.max(0.0, (mx - mn) * 35.0));
      }
    }

    const reflectIdx = (v, lim) => {
      let r = v;
      if (r < 0) r = -r;
      if (r >= lim) r = 2 * lim - 2 - r;
      return Math.min(lim - 1, Math.max(0, r));
    };

    const boxMean = (src, cx, cy, rad) => {
      let s = 0, cnt = 0;
      for (let dy = -rad; dy <= rad; dy++) {
        const yy = Math.min(H2 - 1, Math.max(0, cy + dy));
        const row = yy * W2;
        for (let dx = -rad; dx <= rad; dx++) {
          const xx = Math.min(W2 - 1, Math.max(0, cx + dx));
          s += src[row + xx]; cnt++;
        }
      }
      return s / Math.max(1, cnt);
    };

    const spokeCos = Array.from({ length: 8 }, (_, k) => Math.cos(k * Math.PI / 4));
    const spokeSin = Array.from({ length: 8 }, (_, k) => Math.sin(k * Math.PI / 4));

    const B = props.length;
    const finalScores = new Float32Array(B);
    const propWebers = new Float32Array(B);
    let usedEngine = 'onnx-v13-2stage';

    if (refSess && B > 0) {
      const pPlane = 48 * 48;
      const patchBuf = new Float32Array(B * 6 * pPlane);
      const metaBuf = new Float32Array(B * 12);
      const hasV14 = !!ref14Sess;
      const patch14Buf = hasV14 ? new Float32Array(B * 8 * pPlane) : null;
      const meta14Buf = hasV14 ? new Float32Array(B * 16) : null;

      const tmpEqY = new Float32Array(pPlane);
      const tmpEqB = new Float32Array(pPlane);
      const tmpOrY = new Float32Array(pPlane);

      for (let bi = 0; bi < B; bi++) {
        const pr = props[bi];
        const xi = pr.x, yi = pr.y;
        const bOff = bi * 6 * pPlane;
        const b14Off = bi * 8 * pPlane;

        let sumY = 0, sumB = 0, sumO = 0;
        for (let py = 0; py < 48; py++) {
          const sy = reflectIdx(yi - 24 + py, H2);
          const sRow = sy * W2;
          const dRow = py * 48;
          for (let px = 0; px < 48; px++) {
            const sx = reflectIdx(xi - 24 + px, W2);
            const si = sRow + sx;
            const k = dRow + px;
            const vy = eqY[si], vb = eB[si], vo = orY[si];
            tmpEqY[k] = vy; sumY += vy;
            tmpEqB[k] = vb; sumB += vb;
            tmpOrY[k] = vo; sumO += vo;
            patchBuf[bOff + 3 * pPlane + k] = weberFull[si];
            patchBuf[bOff + 4 * pPlane + k] = clearP[si];
            patchBuf[bOff + 5 * pPlane + k] = cloudP[si];
            if (patch14Buf) {
              patch14Buf[b14Off + 3 * pPlane + k] = thE7[si];
              patch14Buf[b14Off + 4 * pPlane + k] = thE13[si];
              patch14Buf[b14Off + 5 * pPlane + k] = neutMin[si];
              patch14Buf[b14Off + 6 * pPlane + k] = clearP[si];
              patch14Buf[b14Off + 7 * pPlane + k] = cloudP[si];
            }
          }
        }
        const invP = 1.0 / pPlane;
        const muY = sumY * invP, muB = sumB * invP, muO = sumO * invP;
        let varY = 0, varB = 0, varO2 = 0;
        for (let k = 0; k < pPlane; k++) {
          const dy = tmpEqY[k] - muY; varY += dy * dy;
          const db = tmpEqB[k] - muB; varB += db * db;
          const do0 = tmpOrY[k] - muO; varO2 += do0 * do0;
        }
        const sdY = Math.max(0.015, Math.sqrt(varY * invP));
        const sdB = Math.max(0.015, Math.sqrt(varB * invP));
        const sdO = Math.max(0.0025, Math.sqrt(varO2 * invP));
        const sdO14 = Math.max(0.0022, Math.sqrt(varO2 * invP));
        for (let k = 0; k < pPlane; k++) {
          const v0 = Math.min(4.5, Math.max(-3.5, (muY - tmpEqY[k]) / sdY));
          const v1 = Math.min(4.5, Math.max(-3.5, (muB - tmpEqB[k]) / sdB));
          const v2 = Math.min(4.5, Math.max(-3.5, (muO - tmpOrY[k]) / sdO));
          patchBuf[bOff + 0 * pPlane + k] = v0;
          patchBuf[bOff + 1 * pPlane + k] = v1;
          patchBuf[bOff + 2 * pPlane + k] = v2;
          if (patch14Buf) {
            patch14Buf[b14Off + 0 * pPlane + k] = v0;
            patch14Buf[b14Off + 1 * pPlane + k] = v1;
            patch14Buf[b14Off + 2 * pPlane + k] = Math.min(4.5, Math.max(-3.5, (muO - tmpOrY[k]) / sdO14));
          }
        }

        const b12 = bg12[yi * W2 + xi];
        const m1 = boxMean(eqY, xi, yi, 1);
        const m3 = boxMean(eqY, xi, yi, 3);
        const m7 = boxMean(eqY, xi, yi, 6);
        const weberR3 = (b12 - m3) / Math.max(0.12, b12);
        const weberR7 = (b12 - m7) / Math.max(0.12, b12);
        propWebers[bi] = weberR3;
        const dipBr5 = bgB10[yi * W2 + xi] - boxMean(eB, xi, yi, 4);
        const dipOr5 = (bgO10[yi * W2 + xi] - boxMean(orY, xi, yi, 4)) * 25.0;

        let spokeSum = 0, spokePos = 0;
        const spVals = new Float32Array(8);
        for (let k = 0; k < 8; k++) {
          const sx = Math.min(W2 - 1, Math.max(0, Math.round(xi + spokeCos[k] * 11.0)));
          const sy = Math.min(H2 - 1, Math.max(0, Math.round(yi + spokeSin[k] * 11.0)));
          const dv = eqY[sy * W2 + sx] - m3;
          spVals[k] = dv; spokeSum += dv;
          if (dv > 0.008) spokePos++;
        }
        const radialSym = spokePos / 8.0;
        const ringMean = spokeSum / 8.0;
        let ringVar = 0;
        for (let k = 0; k < 8; k++) { const dd = spVals[k] - ringMean; ringVar += dd * dd; }
        const ringCV = Math.min(4.0, Math.max(0.0, Math.sqrt(ringVar / 8.0) / Math.max(0.015, Math.abs(ringMean))));
        const sharpV = Math.min(4.0, Math.max(0.0, (b12 - m1) / Math.max(0.012, b12 - m3)));

        const mVals12 = [
          pr.pTTA, pr.pRaw, clearP[yi * W2 + xi], cloudP[yi * W2 + xi], subjP[yi * W2 + xi],
          Math.min(4.0, Math.max(-2.0, weberR3 * 4.0)), Math.min(4.0, Math.max(-2.0, weberR7 * 4.0)),
          Math.min(4.0, Math.max(-2.0, dipBr5 * 6.0)), Math.min(4.0, Math.max(-2.0, dipOr5)),
          radialSym, ringCV, sharpV
        ];
        const mOff = bi * 12;
        for (let k = 0; k < 12; k++) metaBuf[mOff + k] = mVals12[k];
        if (meta14Buf) {
          const m14Off = bi * 16;
          for (let k = 0; k < 12; k++) meta14Buf[m14Off + k] = mVals12[k];
          const th7v = boxMean(thE7, xi, yi, 2);
          const th13v = boxMean(thE13, xi, yi, 3);
          const tho9v = boxMean(thO9, xi, yi, 2);
          const nminv = boxMean(neutMin, xi, yi, 2);
          const nsprv = boxMean(neutSpr, xi, yi, 2);
          const clv = boxMean(claheO, xi, yi, 2);
          meta14Buf[m14Off + 12] = th7v;
          meta14Buf[m14Off + 13] = th13v;
          meta14Buf[m14Off + 14] = nminv - 0.35 * nsprv;
          meta14Buf[m14Off + 15] = Math.min(5.0, Math.max(-2.0, 0.5 * clv + 0.5 * tho9v));
        }
      }

      const out2 = await refSess.run({
        patch: new ort.Tensor('float32', patchBuf, [B, 6, 48, 48]),
        meta: new ort.Tensor('float32', metaBuf, [B, 12])
      });
      const p2 = out2.prob.data;
      for (let bi = 0; bi < B; bi++) finalScores[bi] = p2[bi];

      if (ref14Sess && patch14Buf && meta14Buf) {
        const out14 = await ref14Sess.run({
          patch: new ort.Tensor('float32', patch14Buf, [B, 8, 48, 48]),
          meta: new ort.Tensor('float32', meta14Buf, [B, 16])
        });
        const p14 = out14.prob.data;
        for (let bi = 0; bi < B; bi++) {
          finalScores[bi] = 0.5 * finalScores[bi] + 0.5 * p14[bi];
        }
        usedEngine = 'onnx-v14-4view';
      }
    } else {
      usedEngine = 'onnx-region-unet';
      for (let bi = 0; bi < B; bi++) {
        const pr = props[bi];
        const b12 = bg12[pr.y * W2 + pr.x];
        propWebers[bi] = (b12 - boxMean(eqY, pr.x, pr.y, 3)) / Math.max(0.12, b12);
        finalScores[bi] = pr.pTTA;
      }
    }

    // 6. Region-Aware Two-Zone Filtering + Contrast Floor + NMS (1:1 parity)
    const bg24 = gaussBlur1D(eqY, W2, H2, 24.0);
    const bgG20 = gaussBlur1D(eG, W2, H2, 20.0);
    const bgB20 = gaussBlur1D(eB, W2, H2, 20.0);

    let thrClear, thrCloud, hiClear, hiCloud, baseCFloor;
    if (usedEngine === 'onnx-v14-4view' || usedEngine === 'onnx-v13-2stage') {
      if (sens === 'low') { thrClear = 0.96; thrCloud = 0.985; baseCFloor = 0.020; }
      else if (sens === 'high') { thrClear = 0.78; thrCloud = 0.910; baseCFloor = 0.012; }
      else { thrClear = 0.90; thrCloud = 0.965; baseCFloor = 0.016; }
      hiClear = 0.96; hiCloud = 0.985;
    } else {
      if (sens === 'low') { thrClear = 0.44; thrCloud = 0.74; baseCFloor = 0.020; }
      else if (sens === 'high') { thrClear = 0.22; thrCloud = 0.50; baseCFloor = 0.014; }
      else { thrClear = 0.30; thrCloud = 0.60; baseCFloor = 0.016; }
      hiClear = 0.48; hiCloud = 0.76;
    }

    const cands = [], weakCands = [];
    for (let bi = 0; bi < B; bi++) {
      const pr = props[bi];
      const s = finalScores[bi];
      const idxC = pr.y * W2 + pr.x;
      const cp = cloudP[idxC];
      const thr = thrClear * (1.0 - cp) + thrCloud * cp;
      const mY4 = boxMean(eqY, pr.x, pr.y, 4);
      const b24 = bg24[idxC];
      const w24 = (b24 - mY4) / Math.max(0.12, b24);
      const dG = bgG20[idxC] - boxMean(eG, pr.x, pr.y, 4);
      const dB = bgB20[idxC] - boxMean(eB, pr.x, pr.y, 4);
      const maxC = Math.max(propWebers[bi], w24, dG, dB);
      const cFloor = s >= 0.97 ? Math.min(baseCFloor, 0.010) : baseCFloor;
      if (maxC < 0.006) continue;
      if (s >= thr && maxC >= cFloor) {
        const bVal = bg12[idxC];
        let bestR = 6.5;
        for (const r of [4.5, 6.5, 8.5, 10.5]) {
          if (boxMean(eqY, pr.x, pr.y, Math.trunc(r)) < bVal - 0.012) bestR = r;
        }
        const hiThr = hiClear * (1.0 - cp) + hiCloud * cp;
        cands.push({ x: pr.x, y: pr.y, r: bestR, score: s, cloud: cp, high: (s >= hiThr && maxC >= 0.020) });
      } else if (s >= 0.45 && s < thr) {
        weakCands.push({ x: pr.x, y: pr.y, r: 9.0, score: s, cloud: cp, high: false });
      }
    }

    cands.sort((a, b) => b.score - a.score);
    const kept = [];
    for (const c of cands) {
      let dup = false;
      for (const k of kept) {
        const dx = c.x - k.x, dy = c.y - k.y;
        if (dx * dx + dy * dy < 169.0) { dup = true; break; }
      }
      if (!dup) kept.push(c);
    }

    weakCands.sort((a, b) => b.score - a.score);
    const weakKept = [];
    for (const w of weakCands) {
      let dup = false;
      for (const k of kept) {
        const dx = w.x - k.x, dy = w.y - k.y;
        if (dx * dx + dy * dy < 256.0) { dup = true; break; }
      }
      if (!dup) {
        for (const k of weakKept) {
          const dx = w.x - k.x, dy = w.y - k.y;
          if (dx * dx + dy * dy < 256.0) { dup = true; break; }
        }
      }
      if (!dup) {
        weakKept.push(w);
        if (weakKept.length >= 30) break;
      }
    }

    const clearPct = Math.round((sumClear / N) * 100);
    const cloudPct = Math.round((sumCloud / N) * 100);
    const subjPct = Math.max(0, 100 - clearPct - cloudPct);

    const spots = kept.map((sp, idx) => ({
      id: idx + 1,
      x: sp.x,
      y: sp.y,
      nx: Number((sp.x / W2).toFixed(5)),
      ny: Number((sp.y / H2).toFixed(5)),
      r: Number(sp.r.toFixed(1)),
      nr: Number((sp.r / W2).toFixed(5)),
      dPx: Math.round(sp.r * 2.0),
      score: Number(sp.score.toFixed(3)),
      level: sp.high ? 'high' : 'mid',
      zone: sp.cloud >= 0.45 ? 'cloud' : 'clear'
    }));

    const weak = weakKept.map((w) => ({
      nx: Number((w.x / W2).toFixed(5)),
      ny: Number((w.y / H2).toFixed(5)),
      s: Number(w.score.toFixed(3))
    }));

    return { ok: true, engine: usedEngine, clearPct, cloudPct, subjPct, spots, weak };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = { detectDust };
