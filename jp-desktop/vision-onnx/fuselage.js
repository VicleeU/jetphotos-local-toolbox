'use strict';

const ort = require('onnxruntime-node');
const sharp = require('sharp');

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function normPt(p) {
  return {
    x: Number(clamp(p.x, 0, 1).toFixed(5)),
    y: Number(clamp(p.y, 0, 1).toFixed(5))
  };
}

function decodeInput(input) {
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === 'string') {
    const m = /^data:image\/\w+;base64,(.+)$/.exec(input);
    if (m) return Buffer.from(m[1], 'base64');
    return input; // file path
  }
  throw new Error('invalid image input');
}

async function runPoseOnCrop(imgBuf, origW, origH, px0, py0, px1, py1, getSession, minConf = 0.35) {
  const cw = px1 - px0;
  const ch = py1 - py0;
  if (cw < 16 || ch < 16) return null;

  const sz = 640;
  const sc = Math.min(sz / cw, sz / ch);
  const dw = Math.max(1, Math.round(cw * sc));
  const dh = Math.max(1, Math.round(ch * sc));
  const padX = Math.floor((sz - dw) / 2);
  const padY = Math.floor((sz - dh) / 2);
  const exactPadX = (sz - cw * sc) / 2.0;
  const exactPadY = (sz - ch * sc) / 2.0;

  const { data } = await sharp(imgBuf)
    .rotate()
    .extract({ left: px0, top: py0, width: cw, height: ch })
    .resize(dw, dh, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .extend({
      top: padY,
      bottom: sz - dh - padY,
      left: padX,
      right: sz - dw - padX,
      background: { r: 114, g: 114, b: 114 }
    })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const plane = sz * sz;
  const inputData = new Float32Array(3 * plane);
  const inv = 1.0 / 255.0;
  for (let i = 0; i < plane; i++) {
    inputData[i] = data[i * 3] * inv;
    inputData[plane + i] = data[i * 3 + 1] * inv;
    inputData[2 * plane + i] = data[i * 3 + 2] * inv;
  }

  const sess = await getSession('jp-pose.onnx');
  const inName = sess.inputNames[0];
  const outName = sess.outputNames[0];
  const outMap = await sess.run({ [inName]: new ort.Tensor('float32', inputData, [1, 3, sz, sz]) });
  const outTensor = outMap[outName];
  if (!outTensor || outTensor.dims.length !== 3 || outTensor.dims[1] < 17) return null;

  const anchors = outTensor.dims[2];
  const ptr = outTensor.data;
  let bestA = -1;
  let bestConf = -1;
  const confBase = 4 * anchors;
  for (let a = 0; a < anchors; a++) {
    const conf = ptr[confBase + a];
    if (conf > bestConf) {
      bestConf = conf;
      bestA = a;
    }
  }
  if (bestA < 0 || bestConf < minConf) return null;

  const mapKp = (idx) => {
    const x640 = ptr[(5 + idx * 3) * anchors + bestA];
    const y640 = ptr[(5 + idx * 3 + 1) * anchors + bestA];
    const cx = clamp((x640 - exactPadX) / sc, 0, cw);
    const cy = clamp((y640 - exactPadY) / sc, 0, ch);
    return {
      x: clamp((px0 + cx) / origW, 0, 1),
      y: clamp((py0 + cy) / origH, 0, 1)
    };
  };

  return {
    top: mapKp(0),
    bot: mapKp(1),
    left: mapKp(2),
    right: mapKp(3),
    conf: bestConf
  };
}

async function runForegroundMask(imgBuf, getSession) {
  const S = 1024;
  const { data } = await sharp(imgBuf)
    .rotate()
    .resize(S, S, { fit: 'fill', kernel: sharp.kernel.cubic })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const plane = S * S;
  const inputData = new Float32Array(3 * plane);
  const inv = 1.0 / 255.0;
  for (let i = 0; i < plane; i++) {
    inputData[i] = data[i * 3] * inv - 0.5;
    inputData[plane + i] = data[i * 3 + 1] * inv - 0.5;
    inputData[2 * plane + i] = data[i * 3 + 2] * inv - 0.5;
  }

  const sess = await getSession('rmbg-1.4.onnx');
  const inName = sess.inputNames[0];
  const outName = sess.outputNames[0];
  const outMap = await sess.run({ [inName]: new ort.Tensor('float32', inputData, [1, 3, S, S]) });
  const out = outMap[outName].data;

  // Normalize mask to 0..255 Uint8
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < plane; i++) {
    const v = out[i];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  const span = mx - mn;
  const maskU8 = Buffer.allocUnsafe(plane);
  if (span > 1e-4) {
    const scale = 255.0 / span;
    for (let i = 0; i < plane; i++) {
      maskU8[i] = Math.max(0, Math.min(255, Math.round((out[i] - mn) * scale)));
    }
  } else {
    maskU8.fill(0);
  }
  return { maskU8, size: S };
}

async function resizeMask(maskU8, srcSize, dstW, dstH) {
  return sharp(maskU8, { raw: { width: srcSize, height: srcSize, channels: 1 } })
    .resize(dstW, dstH, { fit: 'fill', kernel: sharp.kernel.cubic })
    .extractChannel(0)
    .raw()
    .toBuffer();
}

async function detectFuselage(input, { getSession }) {
  try {
    const src = decodeInput(input);
    // Normalize EXIF orientation into an in-memory buffer once
    const { data: normRgba, info } = await sharp(src)
      .rotate()
      .toFormat('png')
      .toBuffer({ resolveWithObject: true });

    const origW = info.width;
    const origH = info.height;
    if (!origW || !origH || origW < 16 || origH < 16) {
      return { ok: false, error: 'image too small' };
    }

    // STAGE 1: RMBG-1.4 Foreground Silhouette Mask (1:1 equivalent to Apple Vision Foreground Mask)
    let maskRes = null;
    try {
      maskRes = await runForegroundMask(normRgba, getSession);
    } catch {
      maskRes = null;
    }

    const fallbackDirectPose = async () => {
      const p = await runPoseOnCrop(normRgba, origW, origH, 0, 0, origW, origH, getSession, 0.68);
      if (p) {
        return {
          ok: true,
          engine: 'onnx-pose-fallback',
          top: normPt(p.top),
          bottom: normPt(p.bot),
          left: normPt(p.left),
          right: normPt(p.right)
        };
      }
      return { ok: false, error: 'no foreground subject' };
    };

    if (!maskRes) return await fallbackDirectPose();

    // 1A) High-res silhouette grid (up to 1000px) for sub-pixel L/R & contour snapping
    const scaleHi = Math.min(1.0, 1000.0 / Math.max(origW, origH));
    const WH = Math.max(64, Math.round(origW * scaleHi));
    const HH = Math.max(64, Math.round(origH * scaleHi));
    const grayHi = await resizeMask(maskRes.maskU8, maskRes.size, WH, HH);

    const MHi = new Uint8Array(WH * HH);
    let fgHi = 0;
    let allXMin = WH, allXMax = 0, allYMin = HH, allYMax = 0;
    for (let y = 0; y < HH; y++) {
      const row = y * WH;
      for (let x = 0; x < WH; x++) {
        const i = row + x;
        if (grayHi[i] > 127) {
          MHi[i] = 1;
          fgHi++;
          if (x < allXMin) allXMin = x;
          if (x > allXMax) allXMax = x;
          if (y < allYMin) allYMin = y;
          if (y > allYMax) allYMax = y;
        }
      }
    }
    if (fgHi < 40) return await fallbackDirectPose();

    const hiLab = new Int32Array(WH * HH);
    const stack = [];
    let hiBestCid = 0, hiBestArea = 0, hiCid = 0;
    for (let i0 = 0; i0 < WH * HH; i0++) {
      if (hiLab[i0] !== 0 || MHi[i0] === 0) continue;
      hiCid++;
      stack.length = 0;
      stack.push(i0);
      hiLab[i0] = hiCid;
      let area = 0;
      while (stack.length > 0) {
        const q = stack.pop();
        area++;
        const qx = q % WH;
        const qy = (q - qx) / WH;
        if (qx > 0 && hiLab[q - 1] === 0 && MHi[q - 1] !== 0) { hiLab[q - 1] = hiCid; stack.push(q - 1); }
        if (qx < WH - 1 && hiLab[q + 1] === 0 && MHi[q + 1] !== 0) { hiLab[q + 1] = hiCid; stack.push(q + 1); }
        if (qy > 0 && hiLab[q - WH] === 0 && MHi[q - WH] !== 0) { hiLab[q - WH] = hiCid; stack.push(q - WH); }
        if (qy < HH - 1 && hiLab[q + WH] === 0 && MHi[q + WH] !== 0) { hiLab[q + WH] = hiCid; stack.push(q + WH); }
      }
      if (area > hiBestArea) { hiBestArea = area; hiBestCid = hiCid; }
    }

    let leftHiX = WH, rightHiX = 0;
    for (let y = 0; y < HH; y++) {
      const row = y * WH;
      for (let x = 0; x < WH; x++) {
        if (hiLab[row + x] !== hiBestCid) continue;
        if (x < leftHiX) leftHiX = x;
        if (x > rightHiX) rightHiX = x;
      }
    }
    const leftYs = [], rightYs = [];
    for (let y = 0; y < HH; y++) {
      if (hiLab[y * WH + leftHiX] === hiBestCid) leftYs.push(y);
      if (hiLab[y * WH + rightHiX] === hiBestCid) rightYs.push(y);
    }
    leftYs.sort((a, b) => a - b);
    rightYs.sort((a, b) => a - b);
    const avLeft = {
      x: (leftHiX + 0.5) / WH,
      y: (leftYs[Math.floor(leftYs.length / 2)] + 0.5) / HH
    };
    const avRight = {
      x: (rightHiX + 0.5) / WH,
      y: (rightYs[Math.floor(rightYs.length / 2)] + 0.5) / HH
    };

    // 1B) Compact 400px grid for Chamfer + PCA fuselage barrel baseline
    const scaleLo = Math.min(1.0, 400.0 / Math.max(origW, origH));
    const W = Math.max(32, Math.round(origW * scaleLo));
    const H = Math.max(32, Math.round(origH * scaleLo));
    const grayLo = await resizeMask(maskRes.maskU8, maskRes.size, W, H);
    const M = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      if (grayLo[i] > 127) M[i] = 1;
    }

    const INF = 1000000;
    const D = new Int32Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (M[i] === 0) { D[i] = 0; continue; }
        if (x === 0 || y === 0 || x === W - 1 || y === H - 1) { D[i] = 3; continue; }
        let v = INF;
        if (D[i - 1] + 3 < v) v = D[i - 1] + 3;
        if (D[i - W] + 3 < v) v = D[i - W] + 3;
        if (D[i - W - 1] + 4 < v) v = D[i - W - 1] + 4;
        if (D[i - W + 1] + 4 < v) v = D[i - W + 1] + 4;
        D[i] = v;
      }
    }
    let maxD = 0;
    for (let y = H - 2; y >= 1; y--) {
      for (let x = W - 2; x >= 1; x--) {
        const i = y * W + x;
        if (M[i] === 0) continue;
        let v = D[i];
        if (D[i + 1] + 3 < v) v = D[i + 1] + 3;
        if (D[i + W] + 3 < v) v = D[i + W] + 3;
        if (D[i + W + 1] + 4 < v) v = D[i + W + 1] + 4;
        if (D[i + W - 1] + 4 < v) v = D[i + W - 1] + 4;
        D[i] = v;
        if (v > maxD) maxD = v;
      }
    }
    if (maxD < 6) return await fallbackDirectPose();

    const coreTh = Math.trunc(maxD * 0.42);
    const lab = new Int32Array(W * H);
    let bestCid = 0, bestArea = 0, cid = 0;
    for (let i0 = 0; i0 < W * H; i0++) {
      if (lab[i0] !== 0 || D[i0] < coreTh) continue;
      cid++;
      stack.length = 0;
      stack.push(i0);
      lab[i0] = cid;
      let area = 0;
      while (stack.length > 0) {
        const q = stack.pop();
        area++;
        const qx = q % W;
        const qy = (q - qx) / W;
        if (qx > 0 && lab[q - 1] === 0 && D[q - 1] >= coreTh) { lab[q - 1] = cid; stack.push(q - 1); }
        if (qx < W - 1 && lab[q + 1] === 0 && D[q + 1] >= coreTh) { lab[q + 1] = cid; stack.push(q + 1); }
        if (qy > 0 && lab[q - W] === 0 && D[q - W] >= coreTh) { lab[q - W] = cid; stack.push(q - W); }
        if (qy < H - 1 && lab[q + W] === 0 && D[q + W] >= coreTh) { lab[q + W] = cid; stack.push(q + W); }
      }
      if (area > bestArea) { bestArea = area; bestCid = cid; }
    }
    if (bestCid === 0) return await fallbackDirectPose();

    let sw = 0, mx = 0, my = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (lab[i] === bestCid) {
          const wt = D[i];
          sw += wt; mx += x * wt; my += y * wt;
        }
      }
    }
    mx /= Math.max(1, sw);
    my /= Math.max(1, sw);
    let sxx = 0, syy = 0, sxy = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (lab[i] === bestCid) {
          const wt = D[i], dx = x - mx, dy = y - my;
          sxx += dx * dx * wt; syy += dy * dy * wt; sxy += dx * dy * wt;
        }
      }
    }
    const theta = 0.5 * Math.atan2(2.0 * sxy, sxx - syy);
    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    let coreUMin = 1e9, coreUMax = -1e9;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (lab[y * W + x] === bestCid) {
          const u = (x - mx) * cosT + (y - my) * sinT;
          if (u < coreUMin) coreUMin = u;
          if (u > coreUMax) coreUMax = u;
        }
      }
    }

    const sampleM = (x, y) => {
      const ix = Math.round(x), iy = Math.round(y);
      if (ix < 0 || ix >= W || iy < 0 || iy >= H) return false;
      return M[iy * W + ix] !== 0;
    };

    const uSpan = coreUMax - coreUMin;
    const u0 = Math.floor(coreUMin + uSpan * 0.15);
    const u1 = Math.ceil(coreUMax - uSpan * 0.15);
    const tops = [], bots = [];
    const maxV = Math.max(W, H) * 0.45;
    const searchR = Math.trunc(maxD / 3.0) + 4;
    for (let ui = u0; ui <= u1; ui++) {
      let vSeed = null;
      for (let dv = 0; dv <= searchR; dv++) {
        if (sampleM(mx + ui * cosT - dv * sinT, my + ui * sinT + dv * cosT)) { vSeed = dv; break; }
        if (sampleM(mx + ui * cosT + dv * sinT, my + ui * sinT - dv * cosT)) { vSeed = -dv; break; }
      }
      if (vSeed === null) continue;
      let vt = vSeed;
      while (vt > -maxV && sampleM(mx + ui * cosT - (vt - 1) * sinT, my + ui * sinT + (vt - 1) * cosT)) vt -= 1;
      let vb = vSeed;
      while (vb < maxV && sampleM(mx + ui * cosT - (vb + 1) * sinT, my + ui * sinT + (vb + 1) * cosT)) vb += 1;
      tops.push(vt);
      bots.push(vb);
    }
    tops.sort((a, b) => a - b);
    bots.sort((a, b) => a - b);
    const tubeTop = tops.length === 0 ? -20.0 : tops[Math.trunc(tops.length * 0.58)];
    const tubeBot = bots.length === 0 ? 20.0 : bots[Math.trunc(bots.length * 0.42)];

    const sliceFill = (u) => {
      const vStart = Math.floor(tubeTop), vEnd = Math.ceil(tubeBot);
      let hit = 0, tot = 0;
      for (let vi = vStart; vi <= vEnd; vi++) {
        tot++;
        if (sampleM(mx + u * cosT - vi * sinT, my + u * sinT + vi * cosT)) hit++;
      }
      return tot > 0 ? hit / tot : 0;
    };

    let uMin = 0, uMax = 0, gap = 0, uCur = 0;
    while (uCur > -W) {
      uCur -= 1;
      if (sliceFill(uCur) >= 0.35) { uMin = uCur; gap = 0; } else { gap++; if (gap > 3) break; }
    }
    gap = 0; uCur = 0;
    while (uCur < W) {
      uCur += 1;
      if (sliceFill(uCur) >= 0.35) { uMax = uCur; gap = 0; } else { gap++; if (gap > 3) break; }
    }

    let topP = { x: mx, y: H }, botP = { x: mx, y: 0 }, foundV = false;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (M[y * W + x] === 0) continue;
        const dx = x - mx, dy = y - my;
        const u = dx * cosT + dy * sinT;
        const v = -dx * sinT + dy * cosT;
        if (u < uMin || u > uMax || v < tubeTop || v > tubeBot) continue;
        foundV = true;
        if (y < topP.y) topP = { x, y };
        if (y > botP.y) botP = { x, y };
      }
    }
    if (!foundV) return await fallbackDirectPose();

    let finalTop = { x: (topP.x + 0.5) / W, y: (topP.y + 0.5) / H };
    let finalBot = { x: (botP.x + 0.5) / W, y: (botP.y + 0.5) / H };
    let finalLeft = avLeft;
    let finalRight = avRight;
    let engineName = 'onnx-rmbg';

    const maxRadiusNorm = (maxD / 3.0) / H;
    const colMinHi = new Int32Array(WH).fill(HH);
    const colMaxHi = new Int32Array(WH).fill(-1);
    for (let y = 0; y < HH; y++) {
      const row = y * WH;
      for (let x = 0; x < WH; x++) {
        if (hiLab[row + x] === hiBestCid) {
          if (y < colMinHi[x]) colMinHi[x] = y;
          if (y > colMaxHi[x]) colMaxHi[x] = y;
        }
      }
    }

    const despikedSpan = (nx, halfW = 0.018) => {
      const x0 = Math.max(0, Math.floor((nx - halfW) * WH));
      const x1 = Math.min(WH - 1, Math.ceil((nx + halfW) * WH));
      if (x0 > x1) return null;
      const ts = [], bs = [];
      for (let x = x0; x <= x1; x++) {
        if (colMaxHi[x] >= 0) {
          ts.push((colMinHi[x] + 0.5) / HH);
          bs.push((colMaxHi[x] + 0.5) / HH);
        }
      }
      if (ts.length < 3) return null;
      ts.sort((a, b) => a - b);
      bs.sort((a, b) => a - b);
      return {
        topY: ts[Math.floor(ts.length / 4)],
        botY: bs[Math.floor((bs.length * 3) / 4)]
      };
    };

    const scanCoreBackedExtremes = (fuseH, minX, maxX) => {
      const pitchSlope = sinT / (cosT >= 0 ? Math.max(0.01, cosT) : Math.min(-0.01, cosT));
      if (Math.abs(cosT) < 0.65 || Math.abs(pitchSlope) < 0.09) return { top: null, bot: null };
      const mxNorm = (mx + 0.5) / W;
      const upOnRight = pitchSlope < 0;
      let bestTop = null, bestBot = null;

      for (let cx = 0; cx < W; cx++) {
        const nx = (cx + 0.5) / W;
        if (nx < minX + 0.025 || nx > maxX - 0.025) continue;
        let cMin = H, cMax = -1;
        for (let cy = 0; cy < H; cy++) {
          if (lab[cy * W + cx] === bestCid) {
            if (cy < cMin) cMin = cy;
            if (cy > cMax) cMax = cy;
          }
        }
        if (cMax < 0) continue;
        const sp = despikedSpan(nx);
        if (!sp) continue;
        const colH = sp.botY - sp.topY;
        if (colH > fuseH * 1.18 || colH < fuseH * 0.45) continue;

        const coreTopNorm = (cMin + 0.5) / H;
        const coreBotNorm = (cMax + 0.5) / H;

        const inUphill = upOnRight ? (nx >= mxNorm) : (nx <= mxNorm);
        if (inUphill) {
          const topDist = coreTopNorm - sp.topY;
          if (topDist >= -0.004 && topDist <= maxRadiusNorm * 0.53) {
            if (!bestTop || sp.topY < bestTop.y) bestTop = { x: nx, y: sp.topY };
          }
        }

        const inDownhill = upOnRight ? (nx <= mxNorm - 0.04) : (nx >= mxNorm + 0.04);
        if (inDownhill) {
          const botDist = sp.botY - coreBotNorm;
          if (botDist >= -0.004 && botDist <= maxRadiusNorm * 0.53) {
            if (!bestBot || sp.botY > bestBot.y) bestBot = { x: nx, y: sp.botY };
          }
        }
      }
      return { top: bestTop, bot: bestBot };
    };

    const snapLevelRoof = (mlTop, fuseH, minX, maxX) => {
      const pitchSlope = sinT / (cosT >= 0 ? Math.max(0.01, cosT) : Math.min(-0.01, cosT));
      if (Math.abs(cosT) < 0.65 || Math.abs(pitchSlope) >= 0.09) return null;
      const maxLift = Math.max(0.06, fuseH * 0.40);
      const cands = [];
      for (let cx = 0; cx < W; cx++) {
        const nx = (cx + 0.5) / W;
        if (nx < minX + 0.08 || nx > maxX - 0.08) continue;
        let cMin = H, cMax = -1;
        for (let cy = 0; cy < H; cy++) {
          if (lab[cy * W + cx] === bestCid) {
            if (cy < cMin) cMin = cy;
            if (cy > cMax) cMax = cy;
          }
        }
        if (cMax < 0) continue;
        const sp = despikedSpan(nx, 0.016);
        if (!sp) continue;
        const coreTopNorm = (cMin + 0.5) / H;
        const topDist = coreTopNorm - sp.topY;
        if (topDist >= -0.004 && topDist <= maxRadiusNorm * 0.53 && Math.abs(sp.topY - mlTop.y) <= maxLift) {
          cands.push({ x: nx, y: sp.topY });
        }
      }
      if (cands.length < 5) return null;
      const sortedY = cands.map(c => c.y).sort((a, b) => a - b);
      const roofY = sortedY[Math.floor(sortedY.length / 4)];
      let bestX = mlTop.x, bestDx = 1e9;
      for (const c of cands) {
        if (Math.abs(c.y - roofY) <= 0.006) {
          const dx = Math.abs(c.x - mlTop.x);
          if (dx < bestDx) { bestDx = dx; bestX = c.x; }
        }
      }
      return { x: bestX, y: roofY };
    };

    // STAGE 2 & 3: YOLO11s-Pose ONNX Refiner on Foreground Crop + Fusion (1:1 parity with Swift)
    const x0 = clamp(allXMin / WH - 0.06, 0, 1);
    const x1 = clamp(allXMax / WH + 0.06, 0, 1);
    const y0 = clamp(allYMin / HH - 0.10, 0, 1);
    const y1 = clamp(allYMax / HH + 0.10, 0, 1);
    const px0 = Math.round(x0 * origW);
    const px1 = Math.max(px0 + 16, Math.min(origW, Math.round(x1 * origW)));
    const py0 = Math.round(y0 * origH);
    const py1 = Math.max(py0 + 16, Math.min(origH, Math.round(y1 * origH)));

    const ml = await runPoseOnCrop(normRgba, origW, origH, px0, py0, px1, py1, getSession, 0.35);
    if (ml && ml.top.y < ml.bot.y - 0.02 && ml.left.x < ml.right.x - 0.05) {
      if (ml.left.x - avLeft.x > 0.045) finalLeft = ml.left;
      if (avRight.x - ml.right.x > 0.045) finalRight = ml.right;

      const fuseH = Math.max(0.04, ml.bot.y - ml.top.y);
      const coreExt = scanCoreBackedExtremes(fuseH, finalLeft.x, finalRight.x);

      let tx = clamp(ml.top.x, finalLeft.x + 0.01, finalRight.x - 0.01);
      let ty = ml.top.y;
      const spT = despikedSpan(tx, 0.014);
      if (spT) {
        if (Math.abs(spT.topY - ty) <= 0.025 || ty < spT.topY) ty = spT.topY;
        else ty = Math.min(ty, spT.botY - 0.02);
      }
      if (coreExt.top && coreExt.top.y < ty - 0.004) {
        tx = coreExt.top.x; ty = coreExt.top.y;
      } else {
        const lr = snapLevelRoof(ml.top, fuseH, finalLeft.x, finalRight.x);
        if (lr && lr.y < ty - 0.003 && (ty - lr.y) <= Math.max(0.06, fuseH * 0.40)) {
          tx = lr.x; ty = lr.y;
        }
      }

      let bx = clamp(ml.bot.x, finalLeft.x + 0.01, finalRight.x - 0.01);
      let by = ml.bot.y;
      const spB = despikedSpan(bx, 0.014);
      if (spB) {
        if (Math.abs(spB.botY - by) <= 0.025 || by > spB.botY) by = spB.botY;
        else by = Math.max(by, Math.max(ty + 0.02, spB.topY + 0.01));
      }
      if (coreExt.bot && coreExt.bot.y > by + 0.004) {
        bx = coreExt.bot.x; by = coreExt.bot.y;
      }

      if (ty < by - 0.015) {
        finalTop = { x: tx, y: ty };
        finalBot = { x: bx, y: by };
        engineName = 'onnx-rmbg+pose-refiner';
      }
    }

    // Compact 1-bit packed masks (<=160px long edge) for cross-platform contour refinement & dust protection
    const packBitMask = (srcW, srcH, isFg, maxEdge = 160) => {
      const sc = Math.min(1, maxEdge / Math.max(srcW, srcH));
      const dw = Math.max(16, Math.round(srcW * sc));
      const dh = Math.max(16, Math.round(srcH * sc));
      const bytes = Buffer.alloc(Math.ceil((dw * dh) / 8));
      for (let y = 0; y < dh; y++) {
        const sy = Math.min(srcH - 1, Math.max(0, Math.floor(((y + 0.5) * srcH) / dh)));
        const row = y * dw;
        for (let x = 0; x < dw; x++) {
          const sx = Math.min(srcW - 1, Math.max(0, Math.floor(((x + 0.5) * srcW) / dw)));
          if (isFg(sx, sy)) {
            const i = row + x;
            bytes[i >> 3] |= (1 << (7 - (i & 7)));
          }
        }
      }
      return { w: dw, h: dh, b64: bytes.toString('base64') };
    };

    let finalBox = {
      x: Number(clamp(allXMin / WH, 0, 1).toFixed(5)),
      y: Number(clamp(allYMin / HH, 0, 1).toFixed(5)),
      w: Number(clamp((allXMax - allXMin + 1) / WH, 0, 1).toFixed(5)),
      h: Number(clamp((allYMax - allYMin + 1) / HH, 0, 1).toFixed(5))
    };
    let fullMask = packBitMask(WH, HH, (x, y) => hiLab[y * WH + x] === hiBestCid, 480);
    let samIou = null;

    // STAGES 3-6: Pure-Local SAM 2.1 Hiera-Small Refinement (zero external AI)
    try {
      const { segmentWithSam } = require('./sam21');
      const coarseFgAt = (nx, ny) => {
        const cx = Math.max(0, Math.min(WH - 1, Math.floor(clamp(nx, 0, 1) * WH)));
        const cy = Math.max(0, Math.min(HH - 1, Math.floor(clamp(ny, 0, 1) * HH)));
        return hiLab[cy * WH + cx] === hiBestCid;
      };
      const isClearBg = (nx, ny, padNorm = 0.035) => {
        const cx = Math.floor(clamp(nx, 0, 1) * WH);
        const cy = Math.floor(clamp(ny, 0, 1) * HH);
        const rx = Math.max(2, Math.floor(padNorm * WH));
        const ry = Math.max(2, Math.floor(padNorm * HH));
        const step = Math.max(1, Math.floor(Math.min(rx, ry) / 4));
        for (let yy = Math.max(0, cy - ry); yy <= Math.min(HH - 1, cy + ry); yy += step) {
          const rOff = yy * WH;
          for (let xx = Math.max(0, cx - rx); xx <= Math.min(WH - 1, cx + rx); xx += step) {
            if (hiLab[rOff + xx] === hiBestCid) return false;
          }
        }
        return true;
      };
      const midY = (finalTop.y + finalBot.y) * 0.5;
      const posPoints = [];
      for (const f of [0.22, 0.38, 0.50, 0.62, 0.78]) {
        const px = finalLeft.x + (finalRight.x - finalLeft.x) * f;
        const py = clamp(midY, finalTop.y, finalBot.y);
        if (coarseFgAt(px, py)) posPoints.push([px, py]);
      }
      if (posPoints.length < 2) {
        for (const [px, py] of [
          [finalBox.x + finalBox.w * 0.50, finalBox.y + finalBox.h * 0.50],
          [finalBox.x + finalBox.w * 0.32, finalBox.y + finalBox.h * 0.52],
          [finalBox.x + finalBox.w * 0.68, finalBox.y + finalBox.h * 0.52]
        ]) {
          if (coarseFgAt(px, py)) posPoints.push([px, py]);
        }
      }
      const negPoints = [];
      for (const [nx, ny] of [
        [finalBox.x + finalBox.w * 0.05, finalBox.y + finalBox.h * 0.06],
        [finalBox.x + finalBox.w * 0.95, finalBox.y + finalBox.h * 0.06],
        [finalBox.x + finalBox.w * 0.05, finalBox.y + finalBox.h * 0.94],
        [finalBox.x + finalBox.w * 0.95, finalBox.y + finalBox.h * 0.94],
        [finalBox.x + finalBox.w * 0.50, finalBox.y + finalBox.h * 0.04],
        [finalBox.x + finalBox.w * 0.50, finalBox.y + finalBox.h * 0.96]
      ]) {
        if (negPoints.length >= 4) break;
        if (isClearBg(nx, ny, 0.035)) negPoints.push([nx, ny]);
      }
      if (posPoints.length && typeof input === 'string') {
        const samRes = await segmentWithSam(input, { aircraftBox: finalBox, posPoints, negPoints }, { getSession });
        if (samRes && samRes.ok && samRes.fullMask) {
          // IoU gate vs coarse RMBG-1.4 mask
          const sm = samRes.fullMask;
          const sw = sm.w, sh = sm.h;
          const sBytes = Buffer.from(sm.b64, 'base64');
          let inter = 0, uni = 0;
          let sMinX = sw, sMaxX = -1;
          for (let y = 0; y < sh; y++) {
            const cy = Math.min(HH - 1, Math.max(0, Math.floor((y * HH) / sh)));
            const row = y * sw, cRow = cy * WH;
            for (let x = 0; x < sw; x++) {
              const i = row + x;
              const sFg = ((sBytes[i >> 3] >> (7 - (i & 7))) & 1) === 1;
              if (sFg) { if (x < sMinX) sMinX = x; if (x > sMaxX) sMaxX = x; }
              const cx = Math.min(WH - 1, Math.max(0, Math.floor((x * WH) / sw)));
              const aFg = hiLab[cRow + cx] === hiBestCid;
              if (sFg && aFg) inter++;
              if (sFg || aFg) uni++;
            }
          }
          const iou = uni > 0 ? inter / uni : 0;
          samIou = Number(iou.toFixed(4));
          if (iou >= 0.35 && sMaxX >= sMinX) {
            fullMask = samRes.fullMask;
            if (samRes.aircraftBox) finalBox = samRes.aircraftBox;
            engineName += '+sam2.1';
            const samLeftX = (sMinX + 0.5) / sw;
            const samRightX = (sMaxX + 0.5) / sw;
            if (Math.abs(samLeftX - finalLeft.x) <= 0.045) finalLeft = { x: samLeftX, y: finalLeft.y };
            if (Math.abs(samRightX - finalRight.x) <= 0.045) finalRight = { x: samRightX, y: finalRight.y };
          }
        }
      }
    } catch {
      // Safe fallback to RMBG-1.4 coarse mask when SAM 2.1 models are absent/unavailable
    }

    const coreMask = packBitMask(W, H, (x, y) => lab[y * W + x] === bestCid, 480);

    const out = {
      ok: true,
      engine: engineName,
      top: normPt(finalTop),
      bottom: normPt(finalBot),
      left: normPt(finalLeft),
      right: normPt(finalRight),
      aircraftBox: finalBox,
      fullMask,
      coreMask
    };
    if (samIou != null) out.samIou = samIou;
    return out;
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

async function detectPoseOnBox(input, box, { getSession }) {
  try {
    if (!box || !(box.w > 0.01) || !(box.h > 0.01)) {
      return { ok: false, error: 'invalid_pose_box' };
    }
    const src = decodeInput(input);
    const { data: normRgba, info } = await sharp(src)
      .rotate()
      .toFormat('png')
      .toBuffer({ resolveWithObject: true });
    const origW = info.width;
    const origH = info.height;
    if (origW < 16 || origH < 16) return { ok: false, error: 'image_too_small' };

    const bx = clamp(Number(box.x) || 0, 0, 1);
    const by = clamp(Number(box.y) || 0, 0, 1);
    const bw = clamp(Number(box.w) || 0, 0, 1 - bx);
    const bh = clamp(Number(box.h) || 0, 0, 1 - by);
    const padX = Math.max(0.03, bw * 0.08);
    const padY = Math.max(0.04, bh * 0.10);
    const px0 = Math.round(clamp(bx - padX, 0, 1) * origW);
    const px1 = Math.max(px0 + 16, Math.min(origW, Math.round(clamp(bx + bw + padX, 0, 1) * origW)));
    const py0 = Math.round(clamp(by - padY, 0, 1) * origH);
    const py1 = Math.max(py0 + 16, Math.min(origH, Math.round(clamp(by + bh + padY, 0, 1) * origH)));

    const ml = await runPoseOnCrop(normRgba, origW, origH, px0, py0, px1, py1, getSession, 0.30);
    if (!ml || ml.top.y >= ml.bot.y - 0.02 || ml.left.x >= ml.right.x - 0.04) {
      return { ok: false, error: 'pose_low_conf' };
    }
    return {
      ok: true,
      engine: 'onnx-jp-pose-box',
      conf: Number((ml.conf || 0).toFixed(4)),
      top: normPt(ml.top),
      bottom: normPt(ml.bot),
      left: normPt(ml.left),
      right: normPt(ml.right)
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = { detectFuselage, detectPoseOnBox, runForegroundMask, runPoseOnCrop };
