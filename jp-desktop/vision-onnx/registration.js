'use strict';

const fs = require('fs');
const ort = require('onnxruntime-node');
const sharp = require('sharp');
const { runForegroundMask } = require('./fuselage');

let cachedDict = null;

function loadDict(dictPath) {
  if (cachedDict) return cachedDict;
  const lines = fs.readFileSync(dictPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  cachedDict = lines;
  return cachedDict;
}

function decodeInput(input) {
  if (Buffer.isBuffer(input)) return input;
  if (typeof input === 'string') {
    const m = /^data:image\/\w+;base64,(.+)$/.exec(input);
    if (m) return Buffer.from(m[1], 'base64');
    return input;
  }
  throw new Error('invalid image input');
}

/* ---------- 1:1 Global ICAO Aircraft Registration Parser (ported from jp-vision.swift) ---------- */
function repairDigits(s) {
  return s
    .replace(/O/g, '0').replace(/Q/g, '0').replace(/D/g, '0')
    .replace(/I/g, '1').replace(/L/g, '1')
    .replace(/S/g, '5').replace(/Z/g, '2');
}

function repairLetters(s) {
  return s
    .replace(/0/g, 'O').replace(/1/g, 'I')
    .replace(/5/g, 'S').replace(/8/g, 'B');
}

const ONE_LET_ALPHA = new Set(['G', 'D', 'F', 'I', 'M']);
const TWO_LET_ALPHA = new Set([
  'VH', 'ZK', '9V', '9M', '9H', 'A6', 'A7', 'EC', 'OE', 'OH', 'PH', 'OO', 'HB', 'EI', 'CS',
  'SP', 'SE', 'LN', 'OY', 'TC', 'VT', 'PK', 'HS', 'UR', 'SU', 'ET', 'PR', 'PP', 'PT', 'PS',
  'LV', 'CC', 'XA', 'XB', 'XC', '4X', '4R', 'AP', 'S2', 'OK', 'OM', 'HA', 'YR', 'LZ', 'SX',
  '9A', 'YU', 'S5', 'YL', 'LY', 'ES', 'TF', '5B', 'JY', '9K', 'CN', 'TS', 'ZS', '5Y', '9N', 'XY'
]);

function normalizeAndValidateReg(rawToken) {
  let tok = String(rawToken || '').toUpperCase()
    .replace(/[–—−_·•]/g, '-')
    .replace(/\s+/g, '');
  while (tok.startsWith('-') || tok.startsWith('.')) tok = tok.slice(1);
  while (tok.endsWith('-') || tok.endsWith('.')) tok = tok.slice(0, -1);
  if (tok.length < 4 || tok.length > 10) return null;

  if (/^(A3[0-8]\d|A220|B7[0-8]\d|7[0-8]\d|C919|C909|ARJ21|CRJ\d|ERJ\d|E1[79]\d|ATR\d|Q400|MD11|DC10|ETOPS|NOSTEP|DANGER|RESCUE)/.test(tok)) {
    return null;
  }
  if (/^[AB]-?(?:318|319|320|321|330|340|350|380|707|717|727|737|747|757|767|777|787)/.test(tok)) {
    return null;
  }

  if (tok.startsWith('8-') && tok.length >= 6 && tok.length <= 7) {
    tok = 'B-' + tok.slice(2);
  }

  // 1) China / Taiwan / HK / Macau
  if (tok.startsWith('B-') || (tok.startsWith('B') && tok.length === 5 && !tok.includes('-'))) {
    const hasDash = tok.includes('-');
    const sufRaw = tok.startsWith('B-') ? tok.slice(2) : tok.slice(1);
    const cand = 'B-' + sufRaw;
    if (/^B-(?:\d{4,5}|\d{2}[A-Z0-9]{2}|[HKLM][A-Z]{2}|[0-9][A-Z0-9]{3})$/.test(cand)) {
      return [cand, hasDash ? 1.25 : 1.0];
    }
    if (sufRaw.length === 4 || sufRaw.length === 5) {
      const digSuf = repairDigits(sufRaw);
      if (/^\d{4,5}$/.test(digSuf)) return ['B-' + digSuf, hasDash ? 1.05 : 0.85];
    }
    if (sufRaw.length === 3) {
      const letSuf = repairLetters(sufRaw);
      if (/^[HKLM][A-Z]{2}$/.test(letSuf)) return ['B-' + letSuf, hasDash ? 1.05 : 0.85];
    }
  }

  // 2) Japan
  if (tok.startsWith('JA') && !tok.includes('-') && tok.length === 6) {
    const suf = tok.slice(2);
    if (/^(?:\d{4}|\d{3}[A-Z]|\d{2}[A-Z]{2}|\d{2}[A-Z]\d)$/.test(suf)) return ['JA' + suf, 1.15];
  }

  // 3) Korea
  if (tok.startsWith('HL') && !tok.includes('-') && tok.length === 6) {
    const dig = repairDigits(tok.slice(2));
    if (/^\d{4}$/.test(dig)) return ['HL' + dig, 1.15];
  }

  // 4) USA
  if (tok.startsWith('N') && !tok.includes('-') && tok.length >= 4 && tok.length <= 6) {
    if (/^N[1-9]\d{1,4}[A-HJ-NP-Z]{0,2}$/.test(tok)) return [tok, 1.02];
  }

  // 5) Hyphenated global prefixes
  const dash = tok.indexOf('-');
  if (dash > 0) {
    const pre = tok.slice(0, dash);
    const suf = tok.slice(dash + 1);
    if (ONE_LET_ALPHA.has(pre) && suf.length === 4) {
      const ls = repairLetters(suf);
      if (/^[A-Z]{4}$/.test(ls)) return [pre + '-' + ls, ls === suf ? 1.25 : 1.05];
    }
    if (pre === 'C' && suf.length === 4) {
      const ls = repairLetters(suf);
      if (/^[FG][A-Z]{3}$/.test(ls)) return ['C-' + ls, ls === suf ? 1.25 : 1.05];
    }
    if (TWO_LET_ALPHA.has(pre) && suf.length === 3) {
      const ls = repairLetters(suf);
      if (/^[A-Z]{3}$/.test(ls)) return [pre + '-' + ls, ls === suf ? 1.25 : 1.05];
    }
    if (pre === 'VN' && suf.length === 4) {
      const first = repairLetters(suf.slice(0, 1));
      const rest = repairDigits(suf.slice(1));
      if (/^[A-Z]\d{3}$/.test(first + rest)) return ['VN-' + first + rest, 1.22];
    }
    if (pre === 'RP' && suf.length === 5 && suf.startsWith('C')) {
      const rest = repairDigits(suf.slice(1));
      if (/^\d{4}$/.test(rest)) return ['RP-C' + rest, 1.22];
    }
    if ((pre === 'VP' || pre === 'VQ') && suf.length === 3) {
      const ls = repairLetters(suf);
      if (/^[BC][A-Z]{2}$/.test(ls)) return [pre + '-' + ls, 1.22];
    }
    if ((pre === 'RA' || pre === 'UK') && suf.length === 5) {
      const ds = repairDigits(suf);
      if (/^\d{5}$/.test(ds)) return [pre + '-' + ds, 1.22];
    }
    if (pre === 'HZ' && suf.length >= 2 && suf.length <= 4 && /^[A-Z0-9]{2,4}$/.test(suf)) {
      return ['HZ-' + suf, 1.18];
    }
    if (pre === 'EW' && suf.length === 5 && /^\d{3}[A-Z]{2}$/.test(suf)) return ['EW-' + suf, 1.20];
    if (pre === 'UP' && (suf.length === 4 || suf.length === 5) && /^[A-Z0-9]{4,5}$/.test(suf)) {
      return ['UP-' + suf, 1.18];
    }
    if (pre === 'A4O' && suf.length === 2) {
      const ls = repairLetters(suf);
      if (/^[A-Z]{2}$/.test(ls)) return ['A4O-' + ls, 1.20];
    }
    if (pre === 'A9C' && (suf.length === 2 || suf.length === 3)) {
      const ls = repairLetters(suf);
      if (/^[A-Z]{2,3}$/.test(ls)) return ['A9C-' + ls, 1.20];
    }
    if (pre === 'JU' && suf.length === 4) {
      const ds = repairDigits(suf);
      if (/^\d{4}$/.test(ds)) return ['JU-' + ds, 1.18];
    }
    if ((pre === 'XU' || pre === 'P') && suf.length === 3) {
      const ds = repairDigits(suf);
      if (/^\d{3}$/.test(ds)) return [pre + '-' + ds, 1.15];
    }
    if (pre === 'RDPL' && suf.length === 5) {
      const ds = repairDigits(suf);
      if (/^\d{5}$/.test(ds)) return ['RDPL-' + ds, 1.22];
    }
  }
  return null;
}

function extractRegsFromLine(line) {
  const results = [];
  const cleaned = String(line || '').toUpperCase().replace(/[–—−·•_]/g, '-');
  const parts = cleaned.split(/[\s,;:|/()\[\]{}<>"'!?]+/).filter(Boolean);
  const candidates = [...parts];
  for (let i = 0; i < parts.length - 1; i++) {
    const a = parts[i], b = parts[i + 1];
    if (a.length <= 4 && b.length >= 2 && b.length <= 5) {
      candidates.push(a + '-' + b);
      candidates.push(a + b);
    }
  }
  for (let i = 0; i < parts.length - 2; i++) {
    if (parts[i + 1] === '-') {
      candidates.push(parts[i] + '-' + parts[i + 2]);
    }
  }
  const seen = new Set();
  for (const c of candidates) {
    const hit = normalizeAndValidateReg(c);
    if (hit && !seen.has(hit[0])) {
      seen.add(hit[0]);
      results.push(hit);
    }
  }
  return results;
}

/* ---------- PP-OCRv3 DBNet Detection + PP-OCRv5 English CTC Recognition ---------- */
async function detectTextBoxes(imgBuf, imgW, imgH, detSess) {
  const maxSide = 1280;
  const scale = Math.min(1.0, maxSide / Math.max(imgW, imgH));
  const rW = Math.max(32, Math.round(imgW * scale));
  const rH = Math.max(32, Math.round(imgH * scale));
  const pW = Math.ceil(rW / 32) * 32;
  const pH = Math.ceil(rH / 32) * 32;

  const { data } = await sharp(imgBuf)
    .resize(rW, rH, { fit: 'fill', kernel: sharp.kernel.cubic })
    .extend({ top: 0, left: 0, bottom: pH - rH, right: pW - rW, background: { r: 0, g: 0, b: 0 } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // PaddleOCR DBNet normalization (BGR, ImageNet mean/std)
  const plane = pH * pW;
  const inp = new Float32Array(3 * plane);
  const mean0 = 0.485, mean1 = 0.456, mean2 = 0.406;
  const std0 = 0.229, std1 = 0.224, std2 = 0.225;
  const inv = 1.0 / 255.0;
  for (let i = 0; i < plane; i++) {
    const r = data[i * 3] * inv;
    const g = data[i * 3 + 1] * inv;
    const b = data[i * 3 + 2] * inv;
    inp[i] = (b - mean0) / std0;
    inp[plane + i] = (g - mean1) / std1;
    inp[2 * plane + i] = (r - mean2) / std2;
  }

  const inName = detSess.inputNames[0];
  const outName = detSess.outputNames[0];
  const outMap = await detSess.run({ [inName]: new ort.Tensor('float32', inp, [1, 3, pH, pW]) });
  const prob = outMap[outName].data;

  // Connected components on probability map within [0..rW, 0..rH]
  const thr = 0.25;
  const vis = new Uint8Array(rW * rH);
  const stack = [];
  const boxes = [];

  for (let y = 0; y < rH; y++) {
    for (let x = 0; x < rW; x++) {
      const vi = y * rW + x;
      if (vis[vi] || prob[y * pW + x] < thr) continue;
      vis[vi] = 1;
      stack.length = 0;
      stack.push(vi);
      let xMin = x, xMax = x, yMin = y, yMax = y;
      let area = 0, scoreSum = 0;
      while (stack.length > 0) {
        const q = stack.pop();
        const qx = q % rW;
        const qy = (q - qx) / rW;
        const pv = prob[qy * pW + qx];
        area++;
        scoreSum += pv;
        if (qx < xMin) xMin = qx;
        if (qx > xMax) xMax = qx;
        if (qy < yMin) yMin = qy;
        if (qy > yMax) yMax = qy;

        if (qx > 0 && !vis[q - 1] && prob[qy * pW + (qx - 1)] >= thr) { vis[q - 1] = 1; stack.push(q - 1); }
        if (qx < rW - 1 && !vis[q + 1] && prob[qy * pW + (qx + 1)] >= thr) { vis[q + 1] = 1; stack.push(q + 1); }
        if (qy > 0 && !vis[q - rW] && prob[(qy - 1) * pW + qx] >= thr) { vis[q - rW] = 1; stack.push(q - rW); }
        if (qy < rH - 1 && !vis[q + rW] && prob[(qy + 1) * pW + qx] >= thr) { vis[q + rW] = 1; stack.push(q + rW); }
      }
      const bw = xMax - xMin + 1;
      const bh = yMax - yMin + 1;
      const meanScore = scoreSum / Math.max(1, area);
      if (area < 14 || bw < 8 || bh < 4 || meanScore < 0.42) continue;

      // DBNet unclip expansion (generous padding so aircraft reg edges are never clipped)
      const padY = Math.max(3, Math.round(bh * 0.42));
      const padX = Math.max(5, Math.round(bh * 0.55));
      const ox0 = Math.max(0, Math.floor((xMin - padX) / scale));
      const oy0 = Math.max(0, Math.floor((yMin - padY) / scale));
      const ox1 = Math.min(imgW, Math.ceil((xMax + padX + 1) / scale));
      const oy1 = Math.min(imgH, Math.ceil((yMax + padY + 1) / scale));
      if (ox1 - ox0 >= 8 && oy1 - oy0 >= 6) {
        boxes.push({ x0: ox0, y0: oy0, x1: ox1, y1: oy1, score: meanScore });
      }
    }
  }

  boxes.sort((a, b) => b.score - a.score);
  return boxes.slice(0, 32);
}

async function recognizeBox(imgBuf, box, recSess, dict) {
  const cw = box.x1 - box.x0;
  const ch = box.y1 - box.y0;
  if (cw < 8 || ch < 6) return null;
  // Skip very tall narrow vertical noise
  if (ch > cw * 2.2) return null;

  const targetH = 48;
  const targetW = Math.min(640, Math.max(48, Math.round((cw / ch) * targetH)));
  const { data } = await sharp(imgBuf)
    .extract({ left: box.x0, top: box.y0, width: cw, height: ch })
    .resize(targetW, targetH, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const plane = targetH * targetW;
  const inp = new Float32Array(3 * plane);
  const inv = 1.0 / 255.0;
  for (let i = 0; i < plane; i++) {
    // BGR [-1, 1]
    inp[i] = (data[i * 3 + 2] * inv - 0.5) / 0.5;
    inp[plane + i] = (data[i * 3 + 1] * inv - 0.5) / 0.5;
    inp[2 * plane + i] = (data[i * 3] * inv - 0.5) / 0.5;
  }

  const inName = recSess.inputNames[0];
  const outName = recSess.outputNames[0];
  const outMap = await recSess.run({ [inName]: new ort.Tensor('float32', inp, [1, 3, targetH, targetW]) });
  const out = outMap[outName];
  const T = out.dims[1];
  const C = out.dims[2];
  const ptr = out.data;

  let text = '';
  let prev = 0;
  let confSum = 0;
  let confCnt = 0;
  for (let t = 0; t < T; t++) {
    const base = t * C;
    let bestC = 0;
    let bestV = ptr[base];
    for (let c = 1; c < C; c++) {
      const v = ptr[base + c];
      if (v > bestV) { bestV = v; bestC = c; }
    }
    if (bestC !== 0 && bestC !== prev) {
      if (bestC - 1 < dict.length) text += dict[bestC - 1];
      else if (bestC === dict.length + 1) text += ' ';
      confSum += bestV;
      confCnt++;
    }
    prev = bestC;
  }
  const clean = text.trim();
  if (!clean) return null;
  const conf = confCnt > 0 ? Math.min(1.0, Math.max(0.0, confSum / confCnt)) : 0;
  return [clean, conf];
}

async function runOcrOnBuffer(imgBuf, imgW, imgH, detSess, recSess, dict) {
  const boxes = await detectTextBoxes(imgBuf, imgW, imgH, detSess);
  const out = [];
  for (const box of boxes) {
    try {
      const hit = await recognizeBox(imgBuf, box, recSess, dict);
      if (hit && hit[1] >= 0.35) out.push(hit);
    } catch {}
  }
  return out;
}

async function upscaleCrop(imgBuf, imgW, imgH, normRect, targetScale) {
  const x0 = Math.max(0, Math.floor(normRect.x * imgW));
  const y0 = Math.max(0, Math.floor(normRect.y * imgH));
  const x1 = Math.min(imgW, Math.ceil((normRect.x + normRect.w) * imgW));
  const y1 = Math.min(imgH, Math.ceil((normRect.y + normRect.h) * imgH));
  const cw = x1 - x0, ch = y1 - y0;
  if (cw < 32 || ch < 24) return null;

  const effScale = Math.min(targetScale, 2000.0 / Math.max(1.0, Math.max(cw, ch)));
  const outW = Math.round(cw * Math.max(1.0, effScale));
  const outH = Math.round(ch * Math.max(1.0, effScale));

  const buf = await sharp(imgBuf)
    .extract({ left: x0, top: y0, width: cw, height: ch })
    .resize(outW, outH, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .linear(1.16, -(128 * 0.16))
    .png()
    .toBuffer();

  return { buf, w: outW, h: outH };
}

async function detectSubjectBBox(imgBuf, getSession) {
  try {
    const { maskU8, size } = await runForegroundMask(imgBuf, getSession);
    let minX = size, minY = size, maxX = -1, maxY = -1;
    const step = 4;
    for (let y = 0; y < size; y += step) {
      const row = y * size;
      for (let x = 0; x < size; x += step) {
        if (maskU8[row + x] > 90) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX <= minX || maxY <= minY) return null;
    const nw = (maxX - minX) / size;
    const nh = (maxY - minY) / size;
    if (nw < 0.08 || nh < 0.05) return null;
    return { x: minX / size, y: minY / size, w: nw, h: nh };
  } catch {
    return null;
  }
}

async function detectRegistration(input, { getSession, getModelPath }) {
  try {
    const src = decodeInput(input);
    const meta = await sharp(src).rotate().metadata();
    const rawW = meta.width || 0, rawH = meta.height || 0;
    if (rawW < 32 || rawH < 32) return { ok: false, error: 'image too small' };

    const maxS = Math.max(rawW, rawH);
    const capScale = maxS > 2600 ? (2600 / maxS) : 1.0;
    const fullW = Math.round(rawW * capScale);
    const fullH = Math.round(rawH * capScale);
    const fullBuf = await sharp(src)
      .rotate()
      .resize(fullW, fullH, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
      .png()
      .toBuffer();

    const [detSess, recSess] = await Promise.all([
      getSession('ppocr_det.onnx'),
      getSession('ppocr_rec_en.onnx')
    ]);
    const dict = loadDict(getModelPath('ppocr_dict_en.txt'));

    const scores = new Map();
    const ingest = (lines, cropTag, cropWeight) => {
      for (const [txt, conf] of lines) {
        const hits = extractRegsFromLine(txt);
        for (const [reg, fmtBonus] of hits) {
          const acc = scores.get(reg) || { score: 0, bestConf: 0, crops: new Set() };
          const s = conf * cropWeight * fmtBonus;
          if (!acc.crops.has(cropTag)) {
            acc.score += s;
            acc.crops.add(cropTag);
          } else if (s > acc.score) {
            acc.score = s;
          }
          if (conf > acc.bestConf) acc.bestConf = conf;
          scores.set(reg, acc);
        }
      }
    };

    // Pass 1: Full image OCR
    ingest(await runOcrOnBuffer(fullBuf, fullW, fullH, detSess, recSess, dict), 'full', 1.0);

    // Pass 2: Subject fuselage left/right 2.2x upscaled crops (catches small aft-fuselage registrations)
    const sb = await detectSubjectBBox(fullBuf, getSession);
    if (sb) {
      const padX = sb.w * 0.04, padY = sb.h * 0.06;
      const x0 = Math.max(0, sb.x - padX);
      const y0 = Math.max(0, sb.y - padY);
      const x1 = Math.min(1, sb.x + sb.w + padX);
      const y1 = Math.min(1, sb.y + sb.h + padY);
      const bw = x1 - x0, bh = y1 - y0;
      const leftRect = { x: x0, y: y0, w: bw * 0.58, h: bh * 0.88 };
      const rightRect = { x: x1 - bw * 0.58, y: y0, w: bw * 0.58, h: bh * 0.88 };

      const cropL = await upscaleCrop(fullBuf, fullW, fullH, leftRect, 2.2);
      if (cropL) ingest(await runOcrOnBuffer(cropL.buf, cropL.w, cropL.h, detSess, recSess, dict), 'left2x', 1.15);

      const cropR = await upscaleCrop(fullBuf, fullW, fullH, rightRect, 2.2);
      if (cropR) ingest(await runOcrOnBuffer(cropR.buf, cropR.w, cropR.h, detSess, recSess, dict), 'right2x', 1.15);
    } else if (scores.size === 0) {
      const cropM = await upscaleCrop(fullBuf, fullW, fullH, { x: 0.08, y: 0.18, w: 0.84, h: 0.64 }, 2.0);
      if (cropM) ingest(await runOcrOnBuffer(cropM.buf, cropM.w, cropM.h, detSess, recSess, dict), 'mid2x', 1.05);
    }

    const ranked = Array.from(scores.entries())
      .map(([reg, acc]) => ({
        reg,
        score: acc.score + (acc.crops.size >= 2 ? 0.35 : 0),
        conf: acc.bestConf,
        hits: acc.crops.size
      }))
      .sort((a, b) => b.score - a.score);

    const top = ranked[0];
    return {
      ok: true,
      engine: 'OnnxPPOCR',
      reg: top ? top.reg : '',
      confidence: top ? Number(top.conf.toFixed(3)) : 0,
      candidates: ranked.slice(0, 4).map((item) => ({
        reg: item.reg,
        score: Number(item.score.toFixed(3)),
        conf: Number(item.conf.toFixed(3)),
        hits: item.hits
      }))
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = { detectRegistration };
