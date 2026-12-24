'use strict';

/**
 * agent-harness · contour-refiner.js
 *
 * Pure-JS pixel contour extractor, cross-checker, and sanity corrector
 * shared by both macOS (jp-vision Swift) and Windows (ONNX) pipelines.
 *
 * Design principle:
 *   - External VLM gives semantic priors (aircraftBox, coreBox/coreHull, excludeParts, excludeBoxes).
 *   - Local pixel mask (Apple Vision / RMBG-1.4) provides razor-sharp edges.
 *   - This module fuses both, enforces hard sanity checks, and outputs TWO clean layers:
 *       full: { box, contour, mask }  -> dust protection consumes full.mask (+ excludeBoxes)
 *       core: { contour, points }     -> centering consumes core.points / core.contour extremes
 */

const { boxBlurPass, guidedFilterGray } = require('../vision-onnx/guided-filter');

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function normBox(b) {
  if (!b || typeof b !== 'object') return null;
  const x = clamp01(b.x);
  const y = clamp01(b.y);
  const w = Math.min(1 - x, Math.max(0, Number(b.w) || 0));
  const h = Math.min(1 - y, Math.max(0, Number(b.h) || 0));
  if (w <= 0.005 || h <= 0.005) return null;
  const out = { x, y, w, h };
  if (b.label) out.label = String(b.label).slice(0, 24);
  if (b.part) out.part = String(b.part).slice(0, 24);
  return out;
}

function boxIoU(a, b) {
  const ba = normBox(a);
  const bb = normBox(b);
  if (!ba || !bb) return 0;
  const ix0 = Math.max(ba.x, bb.x);
  const iy0 = Math.max(ba.y, bb.y);
  const ix1 = Math.min(ba.x + ba.w, bb.x + bb.w);
  const iy1 = Math.min(ba.y + ba.h, bb.y + bb.h);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = ba.w * ba.h + bb.w * bb.h - inter;
  return union > 0 ? inter / union : 0;
}

function encodeBitMask(binU8, w, h) {
  const total = w * h;
  const bytes = Buffer.alloc(Math.ceil(total / 8));
  for (let i = 0; i < total; i++) {
    if (binU8[i]) bytes[i >> 3] |= (1 << (7 - (i & 7)));
  }
  return { w, h, b64: bytes.toString('base64') };
}

function decodeBitMask(maskObj) {
  if (!maskObj || typeof maskObj !== 'object' || !maskObj.b64) return null;
  const w = Math.round(Number(maskObj.w) || 0);
  const h = Math.round(Number(maskObj.h) || 0);
  if (w < 8 || h < 8 || w > 1024 || h > 1024) return null;
  const bytes = Buffer.from(String(maskObj.b64), 'base64');
  const total = w * h;
  if (bytes.length < Math.ceil(total / 8)) return null;
  const data = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    data[i] = (bytes[i >> 3] >> (7 - (i & 7))) & 1;
  }
  return { w, h, data };
}

function rasterizeBitMaskToFloat(maskObj, dstW, dstH, dstMask) {
  const m = (maskObj && maskObj.data instanceof Uint8Array) ? maskObj : decodeBitMask(maskObj);
  if (!m || dstW <= 0 || dstH <= 0) return dstMask || null;
  const out = dstMask || new Float32Array(dstW * dstH);
  const sx = m.w / dstW;
  const sy = m.h / dstH;
  for (let y = 0; y < dstH; y++) {
    const fy = Math.min(m.h - 1, Math.max(0, Math.floor((y + 0.5) * sy)));
    const sRow = fy * m.w;
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const fx = Math.min(m.w - 1, Math.max(0, Math.floor((x + 0.5) * sx)));
      if (m.data[sRow + fx]) out[dRow + x] = 1;
    }
  }
  return out;
}

function pointInPoly(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1];
    const xj = poly[j][0], yj = poly[j][1];
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function countOnes(bin) {
  let c = 0;
  for (let i = 0; i < bin.length; i++) if (bin[i]) c++;
  return c;
}

function bboxOfBinaryMask(bin, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (bin[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  return {
    x: Number((x0 / w).toFixed(5)),
    y: Number((y0 / h).toFixed(5)),
    w: Number(((x1 - x0 + 1) / w).toFixed(5)),
    h: Number(((y1 - y0 + 1) / h).toFixed(5))
  };
}

// Ramer-Douglas-Peucker simplification for normalized [x,y] polygons
function rdpSimplify(pts, eps) {
  if (!pts || pts.length <= 4) return pts ? pts.slice() : [];
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a <= 1) continue;
    const ax = pts[a][0], ay = pts[a][1];
    const bx = pts[b][0], by = pts[b][1];
    const dx = bx - ax, dy = by - ay;
    const denom = Math.hypot(dx, dy) || 1e-9;
    let maxD = -1, maxI = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / denom;
      if (d > maxD) { maxD = d; maxI = i; }
    }
    if (maxD > eps && maxI > a && maxI < b) {
      keep[maxI] = 1;
      stack.push([a, maxI], [maxI, b]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function largestComponentMask(bin, w, h) {
  const n = w * h;
  const lab = new Int32Array(n);
  const stack = [];
  let bestCid = 0, bestArea = 0, cid = 0;
  for (let i0 = 0; i0 < n; i0++) {
    if (!bin[i0] || lab[i0]) continue;
    cid++;
    stack.length = 0;
    stack.push(i0);
    lab[i0] = cid;
    let area = 0;
    while (stack.length) {
      const q = stack.pop();
      area++;
      const qx = q % w;
      const qy = (q - qx) / w;
      if (qx > 0 && bin[q - 1] && !lab[q - 1]) { lab[q - 1] = cid; stack.push(q - 1); }
      if (qx < w - 1 && bin[q + 1] && !lab[q + 1]) { lab[q + 1] = cid; stack.push(q + 1); }
      if (qy > 0 && bin[q - w] && !lab[q - w]) { lab[q - w] = cid; stack.push(q - w); }
      if (qy < h - 1 && bin[q + w] && !lab[q + w]) { lab[q + w] = cid; stack.push(q + w); }
    }
    if (area > bestArea) { bestArea = area; bestCid = cid; }
  }
  const out = new Uint8Array(n);
  if (bestCid > 0) {
    for (let i = 0; i < n; i++) if (lab[i] === bestCid) out[i] = 1;
  }
  return out;
}

// Moore-neighbor outer boundary tracer (Jacob's stopping criterion) on largest connected component
// Light single-pass Chaikin corner-cut ONLY for display contour polylines
// (keeps corners tight with ratio=0.22 while eliminating pixel stair-steps; never touches pixel masks or extremes).
function chaikinSmoothClosed(poly, ratio) {
  if (!Array.isArray(poly) || poly.length < 4) return poly || [];
  const t = ratio != null ? ratio : 0.22;
  const s = 1 - t;
  const n = poly.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    out.push([
      Number((a[0] * s + b[0] * t).toFixed(5)),
      Number((a[1] * s + b[1] * t).toFixed(5))
    ]);
    out.push([
      Number((a[0] * t + b[0] * s).toFixed(5)),
      Number((a[1] * t + b[1] * s).toFixed(5))
    ]);
  }
  return out;
}

function traceOuterContour(bin, w, h, epsNorm = 0.006, maxPts = 96) {
  const mainBin = largestComponentMask(bin, w, h);
  let sx = -1, sy = -1;
  outer: for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mainBin[row + x]) { sx = x; sy = y; break outer; }
    }
  }
  if (sx < 0) return [];

  // 8-neighbors clockwise: E(0), SE(1), S(2), SW(3), W(4), NW(5), N(6), NE(7)
  const dx = [1, 1, 0, -1, -1, -1, 0, 1];
  const dy = [0, 1, 1, 1, 0, -1, -1, -1];
  const at = (x, y) => (x >= 0 && y >= 0 && x < w && y < h) ? mainBin[y * w + x] : 0;

  const raw = [];
  let cx = sx, cy = sy;
  let bdir = 4; // previous background pixel relative to start pixel (W is guaranteed empty on first row hit)
  const startBdir = bdir;
  const limit = Math.min(20000, w * h * 2);
  for (let step = 0; step < limit; step++) {
    raw.push([Number(((cx + 0.5) / w).toFixed(5)), Number(((cy + 0.5) / h).toFixed(5))]);
    let found = false;
    let nextBdir = bdir;
    for (let k = 1; k <= 8; k++) {
      const nd = (bdir + k) & 7;
      const nx = cx + dx[nd];
      const ny = cy + dy[nd];
      if (at(nx, ny)) {
        // The immediately preceding neighbor in CW scan was background; express it relative to (nx, ny)
        const prevBgX = cx + dx[(nd + 7) & 7];
        const prevBgY = cy + dy[(nd + 7) & 7];
        const rx = prevBgX - nx;
        const ry = prevBgY - ny;
        for (let t = 0; t < 8; t++) {
          if (dx[t] === rx && dy[t] === ry) { nextBdir = t; break; }
        }
        cx = nx;
        cy = ny;
        bdir = nextBdir;
        found = true;
        break;
      }
    }
    if (!found) break;
    // Jacob's stopping criterion: back at start pixel entering from the same background direction
    if (cx === sx && cy === sy && bdir === startBdir) break;
  }

  let simp = rdpSimplify(raw, epsNorm);
  let curEps = epsNorm;
  while (simp.length > maxPts && curEps < 0.04) {
    curEps *= 1.45;
    simp = rdpSimplify(raw, curEps);
  }
  return simp;
}

// Keep all significant connected components (>= minRatio of largest component area)
// so a fuselage visually split in two by an occluding engine/wing never loses its tailcone.
function significantComponentsMask(bin, w, h, minRatio) {
  const n = w * h;
  const vis = new Int32Array(n);
  const stack = [];
  const areas = new Map();
  let bestCid = 0, bestArea = 0, cid = 0;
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
    if (area > bestArea) { bestArea = area; bestCid = cid; }
  }
  const out = new Uint8Array(n);
  if (!bestCid) return out;
  const keep = new Set([bestCid]);
  const minArea = Math.max(12, Math.round(bestArea * (minRatio || 0.08)));
  for (const [k, a] of areas.entries()) {
    if (a >= minArea) keep.add(k);
  }
  for (let i = 0; i < n; i++) if (keep.has(vis[i])) out[i] = 1;
  return out;
}

// Extreme points from mask with optional vertical despiking and multi-component support
// (prevents narrow winglets/antennas from hijacking top/bottom, and preserves split front+rear fuselage halves).
function extremePointsFromMask(bin, w, h, despike, keepSignificant) {
  const mainBin = keepSignificant ? significantComponentsMask(bin, w, h, 0.08) : largestComponentMask(bin, w, h);
  let topX = 0, topY = h, botX = 0, botY = -1, leftX = w, leftY = 0, rightX = -1, rightY = 0;
  let found = false;
  const colMinY = new Int32Array(w).fill(h);
  const colMaxY = new Int32Array(w).fill(-1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mainBin[row + x]) continue;
      found = true;
      if (y < colMinY[x]) colMinY[x] = y;
      if (y > colMaxY[x]) colMaxY[x] = y;
      if (y < topY) { topY = y; topX = x; }
      if (y > botY) { botY = y; botX = x; }
      if (x < leftX) { leftX = x; leftY = y; }
      if (x > rightX) { rightX = x; rightY = y; }
    }
  }
  if (!found) return null;
  if (despike && rightX - leftX >= 24) {
    // Reject narrow peaks (width < 2.5% of fuselage horizontal span) for top/bottom crown & belly
    // — stops thin antennas/winglets without clipping rounded widebody crowns like B777/A350.
    const minBand = Math.max(3, Math.round((rightX - leftX) * 0.025));
    const maxSpikeTop = topY + Math.round((botY - topY) * 0.25);
    const minSpikeBot = botY - Math.round((botY - topY) * 0.25);
    let dTopY = topY;
    for (let y = topY; y <= maxSpikeTop; y++) {
      let cols = 0;
      for (let x = leftX; x <= rightX; x++) if (colMaxY[x] >= 0 && colMinY[x] <= y) cols++;
      if (cols >= minBand) { dTopY = y; break; }
    }
    let dBotY = botY;
    for (let y = botY; y >= minSpikeBot; y--) {
      let cols = 0;
      for (let x = leftX; x <= rightX; x++) if (colMaxY[x] >= y) cols++;
      if (cols >= minBand) { dBotY = y; break; }
    }
    if (dTopY < dBotY) {
      let sumTx = 0, cntTx = 0, sumBx = 0, cntBx = 0;
      for (let x = leftX; x <= rightX; x++) {
        if (colMaxY[x] >= 0 && colMinY[x] <= dTopY) { sumTx += x; cntTx++; }
        if (colMaxY[x] >= dBotY) { sumBx += x; cntBx++; }
      }
      if (cntTx > 0) { topY = dTopY; topX = Math.round(sumTx / cntTx); }
      if (cntBx > 0) { botY = dBotY; botX = Math.round(sumBx / cntBx); }
    }
  }
  const pt = (x, y) => ({ x: Number(clamp01((x + 0.5) / w).toFixed(5)), y: Number(clamp01((y + 0.5) / h).toFixed(5)) });
  return {
    top: pt(topX, topY),
    bottom: pt(botX, botY),
    left: pt(leftX, leftY),
    right: pt(rightX, rightY)
  };
}

function extremePointsFromContour(poly) {
  if (!poly || poly.length < 2) return null;
  let top = poly[0], bottom = poly[0], left = poly[0], right = poly[0];
  for (const p of poly) {
    if (p[1] < top[1]) top = p;
    if (p[1] > bottom[1]) bottom = p;
    if (p[0] < left[0]) left = p;
    if (p[0] > right[0]) right = p;
  }
  const toPt = (p) => ({ x: Number(clamp01(p[0]).toFixed(5)), y: Number(clamp01(p[1]).toFixed(5)) });
  return { top: toPt(top), bottom: toPt(bottom), left: toPt(left), right: toPt(right) };
}

function boxToPoly(b) {
  const nb = normBox(b);
  if (!nb) return [];
  return [
    [Number(nb.x.toFixed(5)), Number(nb.y.toFixed(5))],
    [Number((nb.x + nb.w).toFixed(5)), Number(nb.y.toFixed(5))],
    [Number((nb.x + nb.w).toFixed(5)), Number((nb.y + nb.h).toFixed(5))],
    [Number(nb.x.toFixed(5)), Number((nb.y + nb.h).toFixed(5))]
  ];
}

function clearBoxInMask(bin, w, h, box) {
  const b = normBox(box);
  if (!b) return;
  const x0 = Math.max(0, Math.floor(b.x * w));
  const y0 = Math.max(0, Math.floor(b.y * h));
  const x1 = Math.min(w, Math.ceil((b.x + b.w) * w));
  const y1 = Math.min(h, Math.ceil((b.y + b.h) * h));
  for (let y = y0; y < y1; y++) {
    const row = y * w;
    for (let x = x0; x < x1; x++) bin[row + x] = 0;
  }
}

function keepBoxOrPolyInMask(srcBin, w, h, box, poly) {
  const out = new Uint8Array(w * h);
  const b = normBox(box);
  const hasPoly = Array.isArray(poly) && poly.length >= 3;
  for (let y = 0; y < h; y++) {
    const ny = (y + 0.5) / h;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!srcBin[row + x]) continue;
      const nx = (x + 0.5) / w;
      let ok = true;
      if (b) ok = nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h;
      if (ok && hasPoly) ok = pointInPoly(nx, ny, poly);
      if (ok) out[row + x] = 1;
    }
  }
  return out;
}

function relaxCoreHullOutward(poly, negPts, pad) {
  if (!Array.isArray(poly) || poly.length < 3) return [];
  const p = Number(pad) || 0.012;
  if (p <= 0) return poly;
  let cx = 0, cy = 0;
  for (const pt of poly) { cx += pt[0]; cy += pt[1]; }
  cx /= poly.length;
  cy /= poly.length;
  const negs = Array.isArray(negPts) ? negPts : [];
  return poly.map((pt) => {
    // Do NOT soften vertices close to any coreNegPoint (wings/engines/vertical tail)
    const nearNeg = negs.some((np) => Array.isArray(np) && np.length >= 2 && Math.hypot(np[0] - pt[0], np[1] - pt[1]) < 0.06);
    if (nearNeg) return pt;
    const dx = pt[0] - cx, dy = pt[1] - cy;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return pt;
    return [Number(clamp01(pt[0] + (dx / len) * p).toFixed(5)), Number(clamp01(pt[1] + (dy / len) * p).toFixed(5))];
  });
}

/**
 * Stage 1 local boundary snap for coreHull:
 *   For each vertex lying strictly inside `fullBin` (and away from `coreNegPoints`),
 *   ray-march along its outward polygon normal up to `maxSnap` (default 2.0%).
 *   ONLY snap if a real `fullBin === 0` (aircraft-vs-sky) boundary is encountered
 *   within `maxSnap`. Vertices facing wing/tail/engine roots never hit sky within
 *   `maxSnap` and therefore stay locked, preventing peripheral leakage while
 *   eliminating 1%-2% inward core shrinkage along the fuselage skin.
 */
function snapCoreHullToFullEdge(poly, fullBin, w, h, negPts, maxSnap) {
  if (!Array.isArray(poly) || poly.length < 3 || !fullBin || w < 8 || h < 8) {
    return { poly: Array.isArray(poly) ? poly : [], snappedCount: 0 };
  }
  const limit = Number.isFinite(Number(maxSnap)) ? Math.max(0, Number(maxSnap)) : 0.025;
  if (limit <= 0) return { poly, snappedCount: 0 };

  const sample = (nx, ny) => {
    if (nx < 0 || nx >= 1 || ny < 0 || ny >= 1) return 0;
    const ix = Math.min(w - 1, Math.max(0, Math.floor(nx * w)));
    const iy = Math.min(h - 1, Math.max(0, Math.floor(ny * h)));
    return fullBin[iy * w + ix] ? 1 : 0;
  };

  // Signed area in screen coordinates (x right, y down):
  // area2 > 0 => CW => outward edge normal is (dy, -dx); area2 < 0 => CCW => (-dy, dx).
  const n = poly.length;
  let area2 = 0, cx = 0, cy = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
    cx += a[0];
    cy += a[1];
  }
  cx /= n;
  cy /= n;
  const sign = area2 >= 0 ? 1 : -1;
  const negs = Array.isArray(negPts) ? negPts.filter((np) => Array.isArray(np) && np.length >= 2) : [];
  const step = Math.max(0.0025, 0.75 / Math.max(w, h));
  const pxPad = 0.75 / Math.max(w, h);
  let snappedCount = 0;

  const out = poly.map((pt, i) => {
    const vx = pt[0], vy = pt[1];
    // Already outside fullBin -> intersection will clip cleanly; never push further out
    if (!sample(vx, vy)) return pt;
    // Protect wing/tail/engine/gear exclusion zones
    if (negs.some((np) => Math.hypot(np[0] - vx, np[1] - vy) < 0.03)) return pt;

    const prev = poly[(i - 1 + n) % n];
    const next = poly[(i + 1) % n];
    let nx = 0, ny = 0;
    const e1x = vx - prev[0], e1y = vy - prev[1];
    const l1 = Math.hypot(e1x, e1y);
    if (l1 > 1e-5) { nx += (sign * e1y) / l1; ny += (-sign * e1x) / l1; }
    const e2x = next[0] - vx, e2y = next[1] - vy;
    const l2 = Math.hypot(e2x, e2y);
    if (l2 > 1e-5) { nx += (sign * e2y) / l2; ny += (-sign * e2x) / l2; }
    let nLen = Math.hypot(nx, ny);
    if (nLen < 1e-4) {
      nx = vx - cx;
      ny = vy - cy;
      nLen = Math.hypot(nx, ny);
    }
    if (nLen < 1e-4) return pt;
    nx /= nLen;
    ny /= nLen;

    let hitSkyDist = -1;
    let lastInsideDist = 0;
    for (let d = step; d <= limit + 1e-6; d += step) {
      const tx = vx + nx * d;
      const ty = vy + ny * d;
      if (negs.some((np) => Math.hypot(np[0] - tx, np[1] - ty) < 0.025)) {
        hitSkyDist = -1;
        break;
      }
      if (!sample(tx, ty)) {
        hitSkyDist = d;
        break;
      }
      lastInsideDist = d;
    }

    if (hitSkyDist > step * 0.5 && lastInsideDist >= step * 0.5) {
      // Snap just onto the outer pixel boundary (+0.75px); subsequent `∩ fullBin` clips cleanly.
      const snapD = Math.min(limit, lastInsideDist + pxPad);
      snappedCount++;
      return [
        Number(clamp01(vx + nx * snapD).toFixed(5)),
        Number(clamp01(vy + ny * snapD).toFixed(5))
      ];
    }
    return pt;
  });

  return { poly: out, snappedCount };
}

function erodeBinaryMask1px(bin, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      if (bin[i] && bin[i - 1] && bin[i + 1] && bin[i - w] && bin[i + w]) {
        out[i] = 1;
      }
    }
  }
  return out;
}

function dilateBinaryMask(bin, w, h, radius) {
  const n = w * h;
  const r = Math.max(1, radius | 0);
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);
  // Horizontal pass (sliding sum)
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = 0; x <= Math.min(w - 1, r); x++) sum += bin[row + x] ? 1 : 0;
    for (let x = 0; x < w; x++) {
      if (sum > 0) tmp[row + x] = 1;
      const addX = x + r + 1;
      const remX = x - r;
      if (addX < w && bin[row + addX]) sum++;
      if (remX >= 0 && bin[row + remX]) sum--;
    }
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = 0; y <= Math.min(h - 1, r); y++) sum += tmp[y * w + x] ? 1 : 0;
    for (let y = 0; y < h; y++) {
      if (sum > 0) out[y * w + x] = 1;
      const addY = y + r + 1;
      const remY = y - r;
      if (addY < h && tmp[addY * w + x]) sum++;
      if (remY >= 0 && tmp[remY * w + x]) sum--;
    }
  }
  return out;
}

/**
 * Stage 2 quantitative over-cut telemetry on `cutBin = fullBin \ coreBin`:
 *   - cutRatio:  fraction of full aircraft area removed from core.
 *   - haloRatio: fraction of a 1.5% ring outside `coreBin` that is still `fullBin === 1`
 *                (high when core shrank uniformly inward along fuselage skin; low when only
 *                wings/tail/engines were cleanly severed at their roots).
 *   - noseGap / tailGap: contiguous `fullBin && !coreBin` distance marching outward along the
 *                tilted fuselage centerline from the core's left/right endpoints (ignores high
 *                T-tail stabilizers / swept wings off the barrel axis).
 */
function computeCoreOvercutMetrics(fullBin, coreBin, w, h) {
  if (!fullBin || !coreBin || w < 8 || h < 8) {
    return { cutRatio: 0, haloRatio: 0, noseGap: 0, tailGap: 0 };
  }
  const n = w * h;
  let fullArea = 0, cutArea = 0;
  let cMinX = w, cMaxX = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (fullBin[i]) {
        fullArea++;
        if (!coreBin[i]) cutArea++;
      }
      if (coreBin[i]) {
        if (x < cMinX) cMinX = x;
        if (x > cMaxX) cMaxX = x;
      }
    }
  }
  const cutRatio = fullArea > 0 ? cutArea / fullArea : 0;

  // Annulus halo (rInner ~0.8% .. rOuter ~2.4%): skips harmless 1-2px polygonal chord sag along
  // curved fuselage skin while staying highly sensitive to true inward over-cut (> 1.5%).
  const maxDim = Math.max(w, h);
  const rInner = Math.max(1, Math.min(4, Math.round(maxDim * 0.008)));
  const rOuter = Math.max(rInner + 2, Math.min(10, Math.round(maxDim * 0.024)));
  const dilInner = dilateBinaryMask(coreBin, w, h, rInner);
  const dilOuter = dilateBinaryMask(coreBin, w, h, rOuter);
  let haloTotal = 0, haloCut = 0;
  for (let i = 0; i < n; i++) {
    if (dilOuter[i] && !dilInner[i]) {
      haloTotal++;
      if (fullBin[i]) haloCut++;
    }
  }
  const haloRatio = haloTotal > 0 ? haloCut / haloTotal : 0;

  let noseGap = 0, tailGap = 0;
  if (cMaxX > cMinX + 4) {
    const endSpan = Math.max(2, Math.round((cMaxX - cMinX) * 0.06));
    let lSumY = 0, lCnt = 0, rSumY = 0, rCnt = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = cMinX; x <= Math.min(cMaxX, cMinX + endSpan); x++) {
        if (coreBin[row + x]) { lSumY += y; lCnt++; }
      }
      for (let x = Math.max(cMinX, cMaxX - endSpan); x <= cMaxX; x++) {
        if (coreBin[row + x]) { rSumY += y; rCnt++; }
      }
    }
    if (lCnt > 0 && rCnt > 0) {
      const lx = (cMinX + 0.5) / w;
      const ly = (lSumY / lCnt + 0.5) / h;
      const rx = (cMaxX + 0.5) / w;
      const ry = (rSumY / rCnt + 0.5) / h;
      const ax = rx - lx, ay = ry - ly;
      const aLen = Math.hypot(ax, ay);
      if (aLen > 0.04) {
        const ux = ax / aLen, uy = ay / aLen;
        const px = -uy, py = ux; // perpendicular unit vector to check barrel thickness
        const step = Math.max(0.003, 1.0 / Math.max(w, h));
        const maxWalk = 0.30;
        const thickOff = 1.5 / Math.max(w, h);
        const isFullAt = (nx, ny) => {
          if (nx < 0 || nx >= 1 || ny < 0 || ny >= 1) return false;
          const ix = Math.min(w - 1, Math.max(0, Math.floor(nx * w)));
          const iy = Math.min(h - 1, Math.max(0, Math.floor(ny * h)));
          return !!fullBin[iy * w + ix];
        };
        const isCoreAt = (nx, ny) => {
          if (nx < 0 || nx >= 1 || ny < 0 || ny >= 1) return false;
          const ix = Math.min(w - 1, Math.max(0, Math.floor(nx * w)));
          const iy = Math.min(h - 1, Math.max(0, Math.floor(ny * h)));
          return !!coreBin[iy * w + ix];
        };
        const marchEnd = (sx, sy, dirX, dirY) => {
          let missStreak = 0;
          let maxDist = 0;
          for (let d = step; d <= maxWalk; d += step) {
            const tx = sx + dirX * d;
            const ty = sy + dirY * d;
            if (tx < 0 || tx >= 1 || ty < 0 || ty >= 1) break;
            if (isCoreAt(tx, ty)) continue;
            // Require pixel hit on centerline or thick ±1.5px band so hairline tips don't fake a chopped barrel
            const hitCenter = isFullAt(tx, ty);
            const hitSide = isFullAt(tx + px * thickOff, ty + py * thickOff) ||
              isFullAt(tx - px * thickOff, ty - py * thickOff);
            if (hitCenter && hitSide) {
              missStreak = 0;
              maxDist = d;
            } else {
              missStreak++;
              if (missStreak >= 2) break;
            }
          }
          return maxDist;
        };
        noseGap = marchEnd(lx, ly, -ux, -uy);
        tailGap = marchEnd(rx, ry, ux, uy);
      }
    }
  }

  return {
    cutRatio: Number(cutRatio.toFixed(3)),
    haloRatio: Number(haloRatio.toFixed(3)),
    noseGap: Number(noseGap.toFixed(4)),
    tailGap: Number(tailGap.toFixed(4))
  };
}

function rasterizePolyToMask(poly, w, h) {
  const out = new Uint8Array(w * h);
  if (!Array.isArray(poly) || poly.length < 3) return out;
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (const pt of poly) {
    if (pt[0] < minX) minX = pt[0];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] < minY) minY = pt[1];
    if (pt[1] > maxY) maxY = pt[1];
  }
  const x0 = Math.max(0, Math.floor(minX * w) - 1);
  const y0 = Math.max(0, Math.floor(minY * h) - 1);
  const x1 = Math.min(w - 1, Math.ceil(maxX * w) + 1);
  const y1 = Math.min(h - 1, Math.ceil(maxY * h) + 1);
  for (let y = y0; y <= y1; y++) {
    const ny = (y + 0.5) / h;
    const row = y * w;
    for (let x = x0; x <= x1; x++) {
      const nx = (x + 0.5) / w;
      if (pointInPoly(nx, ny, poly)) out[row + x] = 1;
    }
  }
  return out;
}

function buildGuideGray(rgbaImg, w, h) {
  if (!rgbaImg || !rgbaImg.data || !rgbaImg.width || !rgbaImg.height) return null;
  const srcW = rgbaImg.width | 0;
  const srcH = rgbaImg.height | 0;
  const src = rgbaImg.data;
  const gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / h));
    const sRow = sy * srcW * 4;
    const dRow = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / w));
      const si = sRow + sx * 4;
      gray[dRow + x] = (0.299 * src[si] + 0.587 * src[si + 1] + 0.114 * src[si + 2]) / 255.0;
    }
  }
  return gray;
}

/**
 * Narrow-band edge snapping around an external AI polygon mask:
 *   - Outside ±bandR: 100% locked to the external AI polygon (cannot lose thin tips or pull far background).
 *   - Inside ±bandR:  Guided Filter against original RGB luminance snaps polygon edges onto crisp pixels.
 *   - Extreme-tip guard: if smoothing shrinks any bbox side by > 1.5%, restores original polygon pixels there.
 */
function narrowBandSnapMask(extBin, w, h, guideGray, localBin) {
  const n = w * h;
  const extF = new Float32Array(n);
  for (let i = 0; i < n; i++) extF[i] = extBin[i] ? 1 : 0;

  const bandR = Math.max(4, Math.min(10, Math.round(Math.max(w, h) * 0.015)));
  const tmp = new Float32Array(n);
  const bandBlur = new Float32Array(n);
  boxBlurPass(extF, bandBlur, tmp, w, h, bandR);

  let refinedP = null;
  if (guideGray && guideGray.length === n) {
    const softP = new Float32Array(n);
    boxBlurPass(extF, softP, tmp, w, h, Math.max(2, Math.round(bandR * 0.45)));
    const pIn = new Float32Array(n);
    for (let i = 0; i < n; i++) pIn[i] = 0.40 * extF[i] + 0.60 * softP[i];
    refinedP = guidedFilterGray(guideGray, pIn, w, h, Math.max(4, bandR - 1), 0.003);
  } else if (localBin && localBin.length === n) {
    refinedP = new Float32Array(n);
    for (let i = 0; i < n; i++) refinedP[i] = 0.60 * extF[i] + 0.40 * (localBin[i] ? 1 : 0);
  } else {
    return new Uint8Array(extBin);
  }

  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (bandBlur[i] > 0.99) out[i] = 1;
    else if (bandBlur[i] < 0.01) out[i] = 0;
    else out[i] = refinedP[i] >= 0.5 ? 1 : 0;
  }

  // Thin-tip preservation guard: if any extreme edge shrunk > 1.5%, restore extBin pixels in that thin margin
  const extBox = bboxOfBinaryMask(extBin, w, h);
  const outBox = bboxOfBinaryMask(out, w, h);
  if (extBox && outBox) {
    const restoreBand = (x0, y0, x1, y1) => {
      const ix0 = Math.max(0, Math.floor(x0 * w)), iy0 = Math.max(0, Math.floor(y0 * h));
      const ix1 = Math.min(w - 1, Math.ceil(x1 * w)), iy1 = Math.min(h - 1, Math.ceil(y1 * h));
      for (let y = iy0; y <= iy1; y++) {
        const row = y * w;
        for (let x = ix0; x <= ix1; x++) if (extBin[row + x]) out[row + x] = 1;
      }
    };
    if (outBox.x - extBox.x > 0.015) restoreBand(extBox.x, extBox.y, extBox.x + 0.035, extBox.y + extBox.h);
    if ((extBox.x + extBox.w) - (outBox.x + outBox.w) > 0.015) restoreBand(extBox.x + extBox.w - 0.035, extBox.y, extBox.x + extBox.w, extBox.y + extBox.h);
    if (outBox.y - extBox.y > 0.015) restoreBand(extBox.x, extBox.y, extBox.x + extBox.w, extBox.y + 0.035);
    if ((extBox.y + extBox.h) - (outBox.y + outBox.h) > 0.015) restoreBand(extBox.x, extBox.y + extBox.h - 0.035, extBox.x + extBox.w, extBox.y + extBox.h);
  }
  return out;
}

function normPoly(poly) {
  if (!Array.isArray(poly)) return [];
  const out = [];
  for (const p of poly) {
    if (Array.isArray(p) && p.length >= 2) {
      out.push([Number(clamp01(p[0]).toFixed(5)), Number(clamp01(p[1]).toFixed(5))]);
    } else if (p && typeof p === 'object' && p.x != null && p.y != null) {
      out.push([Number(clamp01(p.x).toFixed(5)), Number(clamp01(p.y).toFixed(5))]);
    }
  }
  return out.length >= 3 ? out.slice(0, 64) : [];
}

/**
 * Fuse local pixel masks with optional external VLM semantic priors, run sanity checks,
 * and return dual contour layers (`full` and `core`).
 */
function refineContours(params) {
  const p = params || {};
  const ext = p.external && p.external.ok ? p.external : null;
  const localFull = decodeBitMask(p.localMask);
  const localCore = decodeBitMask(p.localCoreMask);
  const extCoreMask = decodeBitMask(p.externalCoreMask);
  const localPts = (p.localPoints && p.localPoints.top && p.localPoints.bottom && p.localPoints.left && p.localPoints.right)
    ? p.localPoints : null;
  const localBox = normBox(p.localBox) || (localFull ? bboxOfBinaryMask(localFull.data, localFull.w, localFull.h) : null);

  const qc = {
    iou: null,
    coreRatio: null,
    corrected: false,
    conflict: false,
    coreFallback: false,
    hasPixelMask: !!localFull
  };

  const excludeBoxes = (ext && Array.isArray(ext.excludeBoxes))
    ? ext.excludeBoxes.map(normBox).filter(Boolean)
    : [];
  const excludeParts = (ext && Array.isArray(ext.excludeParts))
    ? ext.excludeParts.map(normBox).filter(Boolean)
    : [];

  const extAcHullLead = (p.externalLead && ext) ? normPoly(ext.aircraftHull) : [];
  const hasExtLead = extAcHullLead.length >= 6;

  // Fallback when no local pixel mask AND no external-lead polygon exists (pure external or legacy Apple Vision)
  if (!localFull && !hasExtLead) {
    const fBox = (ext && normBox(ext.aircraftBox)) || localBox;
    const extAcHull = ext ? normPoly(ext.aircraftHull) : [];
    const fullContour = extAcHull.length >= 3 ? extAcHull : boxToPoly(fBox);
    const coreHull = ext ? normPoly(ext.coreHull) : [];
    const cBox = ext ? normBox(ext.coreBox) : null;
    let coreContour = coreHull.length >= 3 ? coreHull : (cBox ? boxToPoly(cBox) : fullContour);
    let points = localPts || extremePointsFromContour(coreContour);
    if (ext && !localPts && (coreHull.length >= 3 || cBox)) points = extremePointsFromContour(coreContour);
    const fullPts = extremePointsFromContour(fullContour) || (fBox ? {
      top: { x: Number((fBox.x + fBox.w / 2).toFixed(5)), y: Number(fBox.y.toFixed(5)) },
      bottom: { x: Number((fBox.x + fBox.w / 2).toFixed(5)), y: Number((fBox.y + fBox.h).toFixed(5)) },
      left: { x: Number(fBox.x.toFixed(5)), y: Number((fBox.y + fBox.h / 2).toFixed(5)) },
      right: { x: Number((fBox.x + fBox.w).toFixed(5)), y: Number((fBox.y + fBox.h / 2).toFixed(5)) }
    } : null);
    return {
      full: { box: fBox, contour: fullContour, mask: null, points: fullPts },
      core: { contour: coreContour, points },
      excludeBoxes,
      qc
    };
  }

  // 1) Full aircraft mask:
  //    - Mode 2 (`externalLead=true` with external aircraftHull >= 6 pts): external polygon LEADS,
  //      local Guided Filter ONLY snaps boundaries within a narrow ±bandR ring (never drops thin tips/wheels).
  //    - Other modes (`local`, `sam_hybrid`): local/SAM pixel foundation leads.
  // NOTE: NEVER subtract `excludeBoxes` (terminal buildings / ground BEHIND a parked aircraft)
  // from `fullBin` — those are non-sky dust-exclusion zones for downstream dust detection only.
  let w, h, fullBin;
  if (hasExtLead) {
    if (localFull) {
      w = localFull.w;
      h = localFull.h;
    } else if (p.guideRgba && p.guideRgba.width && p.guideRgba.height) {
      const sc = Math.min(1, 512 / Math.max(p.guideRgba.width, p.guideRgba.height));
      w = Math.max(32, Math.round(p.guideRgba.width * sc));
      h = Math.max(32, Math.round(p.guideRgba.height * sc));
    } else {
      w = 320;
      h = 240;
    }
    const extFullBin = rasterizePolyToMask(extAcHullLead, w, h);
    const extFullBox = normBox(ext.aircraftBox) || bboxOfBinaryMask(extFullBin, w, h);
    if (localBox && extFullBox) {
      qc.iou = Number(boxIoU(localBox, extFullBox).toFixed(3));
      if (qc.iou < 0.35) {
        qc.conflict = true;
        qc.corrected = true;
      }
    }
    if (!qc.conflict && countOnes(extFullBin) > 0) {
      const guideGray = buildGuideGray(p.guideRgba, w, h);
      const localData = (localFull && localFull.w === w && localFull.h === h) ? localFull.data : null;
      fullBin = narrowBandSnapMask(extFullBin, w, h, guideGray, localData);
      qc.externalLead = true;
      qc.hasPixelMask = true;
      qc.corrected = true;
    } else if (localFull) {
      fullBin = new Uint8Array(localFull.data);
    } else {
      fullBin = extFullBin;
    }
  } else {
    w = localFull.w;
    h = localFull.h;
    fullBin = new Uint8Array(localFull.data);
    if (ext && ext.aircraftBox && localBox) {
      qc.iou = Number(boxIoU(localBox, ext.aircraftBox).toFixed(3));
      if (qc.iou < 0.35) {
        qc.conflict = true;
        qc.corrected = true;
      }
    }
  }
  const fullArea = countOnes(fullBin);
  const fullBox = bboxOfBinaryMask(fullBin, w, h) || localBox;
  const fullContour = chaikinSmoothClosed(traceOuterContour(fullBin, w, h, 0.0035, 160), 0.22);

  // Helper: subtract an excludePart box from coreBin only if it does not carve away >35%
  // of the fuselage barrel (guards against side-view overlapping wing/engine boxes).
  const safeClearPart = (target, part, baseArea) => {
    const snap = new Uint8Array(target);
    clearBoxInMask(target, w, h, part);
    const removed = baseArea - countOnes(target);
    if (baseArea > 0 && removed / baseArea > 0.35) {
      target.set(snap);
      return false;
    }
    return true;
  };

  // 2) Core fuselage barrel mask (local core or clipped external core prior)
  let coreBin = null;
  const hasSameSizeCore = localCore && localCore.w === w && localCore.h === h;
  const hasSameSizeExtCore = extCoreMask && extCoreMask.w === w && extCoreMask.h === h;
  const extCoreHull = (ext && !qc.conflict) ? normPoly(ext.coreHull) : [];
  const extCoreBox = (ext && !qc.conflict) ? normBox(ext.coreBox) : null;
  let usedExternalCore = false;

  if (extCoreHull.length >= 6 && !qc.conflict) {
    // Primary core fuselage strategy: snap slightly shrunk coreHull vertices outward <= 2.5%
    // onto `fullBin`, compute `snappedHull ∩ fullBin`, AND guard against low-contrast SAM bites
    // (e.g. dark olive fuselage against dark trees) where `fullBin` chews > 12% out of `extCoreHull`.
    const rawExtCoreBin = rasterizePolyToMask(extCoreHull, w, h);
    const rawExtArea = countOnes(rawExtCoreBin);
    let bittenArea = 0;
    for (let i = 0; i < rawExtCoreBin.length; i++) {
      if (rawExtCoreBin[i] && !fullBin[i]) bittenArea++;
    }
    const hullBiteRatio = rawExtArea > 0 ? bittenArea / rawExtArea : 0;
    qc.hullBiteRatio = Number(hullBiteRatio.toFixed(3));

    const snapRes = snapCoreHullToFullEdge(extCoreHull, fullBin, w, h, ext && ext.coreNegPoints, 0.025);
    coreBin = rasterizePolyToMask(snapRes.poly, w, h);
    for (let i = 0; i < coreBin.length; i++) if (!fullBin[i]) coreBin[i] = 0;

    if (hullBiteRatio > 0.12 && hullBiteRatio < 0.45 && rawExtArea > 20) {
      // Heal ONLY concave craters bitten out of the fuselage barrel by SAM on low-contrast backgrounds
      // (pixels inside 1px-eroded extCoreBin that are bracketed horizontally OR vertically by `fullBin`
      // and away from coreNegPoints — never fills open-sky triangles drawn outside the aircraft).
      const safeInterior = erodeBinaryMask1px(rawExtCoreBin, w, h);
      const rowMinX = new Int32Array(h).fill(w);
      const rowMaxX = new Int32Array(h).fill(-1);
      const colMinY = new Int32Array(w).fill(h);
      const colMaxY = new Int32Array(w).fill(-1);
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          if (!fullBin[row + x]) continue;
          if (x < rowMinX[y]) rowMinX[y] = x;
          if (x > rowMaxX[y]) rowMaxX[y] = x;
          if (y < colMinY[x]) colMinY[x] = y;
          if (y > colMaxY[x]) colMaxY[x] = y;
        }
      }
      const negs = (ext && Array.isArray(ext.coreNegPoints)) ? ext.coreNegPoints : [];
      let healedPx = 0;
      for (let y = 0; y < h; y++) {
        const ny = (y + 0.5) / h;
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const i = row + x;
          if (!safeInterior[i] || coreBin[i]) continue;
          const hBracket = x > rowMinX[y] && x < rowMaxX[y];
          const vBracket = y > colMinY[x] && y < colMaxY[x];
          if (!hBracket && !vBracket) continue;
          const nx = (x + 0.5) / w;
          const nearNeg = negs.some((np) => Array.isArray(np) && np.length >= 2 && Math.hypot(np[0] - nx, np[1] - ny) < 0.03);
          if (!nearNeg) {
            coreBin[i] = 1;
            healedPx++;
          }
        }
      }
      if (healedPx > 0) qc.coreBiteHealed = true;
    }

    const baseCoreArea = countOnes(coreBin);
    for (const part of excludeParts) safeClearPart(coreBin, part, baseCoreArea);
    qc.corrected = true;
    qc.coreSource = 'core_hull_clip';
    if (snapRes.snappedCount > 0) {
      qc.coreSnapped = true;
      qc.coreSnapCount = snapRes.snappedCount;
    }
    if (hasSameSizeExtCore) qc.coreHullRescue = true;
    usedExternalCore = true;
  } else if (hasSameSizeExtCore && !qc.conflict) {
    // Fallback when external AI omitted a rich >=6-pt coreHull: use Dual-Decoder SAM core mask
    // clipped strictly against fullBin and exact coreBox (padY=0!).
    coreBin = new Uint8Array(extCoreMask.data);
    for (let i = 0; i < coreBin.length; i++) if (!fullBin[i]) coreBin[i] = 0;
    if (extCoreBox || extCoreHull.length >= 3) {
      let clipBox = null;
      if (extCoreBox) {
        const padX = Math.min(0.015, Math.max(0.005, extCoreBox.w * 0.01));
        const px0 = clamp01(extCoreBox.x - padX);
        const py0 = clamp01(extCoreBox.y); // NO vertical expansion: prevents winglet/engine leaks!
        const px1 = clamp01(extCoreBox.x + extCoreBox.w + padX);
        const py1 = clamp01(extCoreBox.y + extCoreBox.h);
        clipBox = { x: px0, y: py0, w: px1 - px0, h: py1 - py0 };
      }
      const beforeClip = countOnes(coreBin);
      const softHull = extCoreHull.length >= 3 ? relaxCoreHullOutward(extCoreHull, ext && ext.coreNegPoints, 0.012) : [];
      const clipped = keepBoxOrPolyInMask(coreBin, w, h, clipBox, softHull);
      // Only adopt hull/box clip if it retains a sensible fuselage area
      if (beforeClip > 0 && countOnes(clipped) / beforeClip >= 0.25) {
        coreBin = clipped;
      } else if (clipBox) {
        const boxOnly = keepBoxOrPolyInMask(coreBin, w, h, clipBox, []);
        if (countOnes(boxOnly) > 0) coreBin = boxOnly;
      }
    }
    const baseCoreArea = countOnes(coreBin);
    for (const part of excludeParts) safeClearPart(coreBin, part, baseCoreArea);
    qc.corrected = true;
    qc.samCoreUsed = true;
    usedExternalCore = true;
  } else if (extCoreHull.length >= 3 || extCoreBox) {
    // Hard-clip external core prior strictly against intact pixel-accurate full aircraft mask
    coreBin = keepBoxOrPolyInMask(fullBin, w, h, extCoreBox, extCoreHull);
    const baseCoreArea = countOnes(coreBin);
    for (const part of excludeParts) safeClearPart(coreBin, part, baseCoreArea);
    qc.corrected = true;
    usedExternalCore = true;
  } else if (hasSameSizeCore) {
    coreBin = new Uint8Array(localCore.data);
    // Clip to fullBin and remove any non-destructive peripheral wing/tail/engine/gear exclusions
    for (let i = 0; i < coreBin.length; i++) if (!fullBin[i]) coreBin[i] = 0;
    if (!qc.conflict && excludeParts.length) {
      const baseCoreArea = countOnes(coreBin);
      for (const part of excludeParts) safeClearPart(coreBin, part, baseCoreArea);
      qc.corrected = true;
      usedExternalCore = true;
    }
  }

  // 3) Sanity check + over-cut telemetry: core area ratio & cut-region geometry vs full mask
  if (coreBin && fullArea > 0) {
    const ratio = countOnes(coreBin) / fullArea;
    qc.coreRatio = Number(ratio.toFixed(3));
    if (ratio < 0.15 || ratio > 0.95) {
      qc.coreFallback = true;
      qc.corrected = true;
      usedExternalCore = false;
      if (hasSameSizeCore) {
        coreBin = new Uint8Array(localCore.data);
        for (let i = 0; i < coreBin.length; i++) if (!fullBin[i]) coreBin[i] = 0;
        qc.coreRatio = Number((countOnes(coreBin) / fullArea).toFixed(3));
      } else {
        coreBin = null;
      }
    }
    if (coreBin) {
      const oc = computeCoreOvercutMetrics(fullBin, coreBin, w, h);
      qc.cutRatio = oc.cutRatio;
      qc.haloRatio = oc.haloRatio;
      qc.noseGap = oc.noseGap;
      qc.tailGap = oc.tailGap;
    }
  }

  const coreContour = coreBin ? chaikinSmoothClosed(traceOuterContour(coreBin, w, h, 0.005, 100), 0.22) : [];
  const maskPts = coreBin ? extremePointsFromMask(coreBin, w, h, true, true) : null;
  const contourPts = maskPts || extremePointsFromContour(coreContour);
  qc.usedExternalCore = !!(usedExternalCore && contourPts);
  // In hybrid mode when external core prior passed sanity checks, prefer refined coreContour extremes;
  // otherwise keep high-precision local Pose points (or fall back to contour extremes).
  const finalPoints = (qc.usedExternalCore ? contourPts : (localPts || contourPts)) || extremePointsFromMask(fullBin, w, h) || extremePointsFromContour(fullContour);

  const fullPts = extremePointsFromMask(fullBin, w, h) || extremePointsFromContour(fullContour);
  return {
    full: {
      box: fullBox,
      contour: fullContour,
      mask: encodeBitMask(fullBin, w, h),
      points: fullPts
    },
    core: {
      contour: coreContour.length >= 3 ? coreContour : (localPts ? boxToPoly(bboxFromPts(localPts)) : []),
      mask: coreBin ? encodeBitMask(coreBin, w, h) : null,
      points: finalPoints
    },
    excludeBoxes,
    qc
  };
}

function bboxFromPts(pts) {
  const arr = [pts.top, pts.bottom, pts.left, pts.right].filter(Boolean);
  if (arr.length < 2) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of arr) {
    x0 = Math.min(x0, clamp01(p.x));
    y0 = Math.min(y0, clamp01(p.y));
    x1 = Math.max(x1, clamp01(p.x));
    y1 = Math.max(y1, clamp01(p.y));
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

module.exports = {
  encodeBitMask,
  decodeBitMask,
  rasterizeBitMaskToFloat,
  traceOuterContour,
  extremePointsFromContour,
  boxIoU,
  refineContours,
  rasterizePolyToMask,
  narrowBandSnapMask,
  snapCoreHullToFullEdge,
  computeCoreOvercutMetrics
};
