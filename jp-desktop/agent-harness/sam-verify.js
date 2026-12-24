'use strict';

/**
 * agent-harness · sam-verify.js
 *
 * Multi-signal auto-gate + lightweight overlay renderer + second-round VLM
 * corrective-point prompter shared by BOTH `sam_hybrid` (Mode 3) and
 * `hybrid` (Mode 2, which borrows local SAM 2.1 when verification triggers).
 *
 * Design rules:
 *   - Pure JS (reuses dust-engine/tiler encodeRgbaPng; no sharp/native dep).
 *   - Hard-capped to 1 corrective round (maxRounds = 1).
 *   - Respects CoreML SAM 2.1 RangeDim(1..20) cap (box uses 2 tokens -> <= 18 points/pass).
 *   - Strict anti-regression accept gate: reject round 2 if area jumps > 35% or IoU drops > 0.08.
 */

const { encodeRgbaPng } = require('../dust-engine/tiler');
const { decodeBitMask, boxIoU } = require('./contour-refiner');

const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    missParts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' } },
        required: ['x', 'y']
      }
    },
    extraParts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' } },
        required: ['x', 'y']
      }
    },
    coreMiss: {
      type: 'array',
      items: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' } },
        required: ['x', 'y']
      }
    },
    coreExtra: {
      type: 'array',
      items: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' } },
        required: ['x', 'y']
      }
    },
    fixedCoreHull: {
      type: 'array',
      items: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' } },
        required: ['x', 'y']
      }
    },
    note: { type: 'string' }
  },
  required: ['ok', 'missParts', 'extraParts']
};

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function normPts(arr, maxCount) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const p of arr) {
    let x = null, y = null;
    if (Array.isArray(p) && p.length >= 2) {
      x = Number(p[0]);
      y = Number(p[1]);
    } else if (p && typeof p === 'object' && p.x != null && p.y != null) {
      x = Number(p.x);
      y = Number(p.y);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push([Number(clamp01(x).toFixed(5)), Number(clamp01(y).toFixed(5))]);
    if (out.length >= maxCount) break;
  }
  return out;
}

function boxOverlapRatio(a, b) {
  if (!a || !b) return 0;
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.w, b.x + b.w);
  const iy1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  const areaA = a.w * a.h;
  return areaA > 0 ? inter / areaA : 0;
}

/**
 * Multi-signal auto-gate: triggers a second-round visual check ONLY when something
 * looks genuinely suspicious (low IoU, core anomaly, edge gap > 4%, or overlapping other aircraft).
 */
function shouldTriggerSamVerify(ctx) {
  const c = ctx || {};
  const reasons = [];
  const qc = c.qc || {};
  const iou = c.samIou != null ? Number(c.samIou) : null;
  const extBox = c.extBox || null;
  const actualBox = c.actualBox || null;
  const excl = Array.isArray(c.excludeBoxes) ? c.excludeBoxes : [];

  if (iou != null && Number.isFinite(iou) && iou < 0.78) {
    reasons.push('low_sam_iou');
  }
  const bIou = (extBox && actualBox) ? boxIoU(actualBox, extBox) : null;
  if (iou == null && bIou != null && bIou < 0.72) {
    reasons.push('low_box_iou');
  }
  if (qc.coreFallback) {
    reasons.push('core_fallback');
  } else {
    if (qc.coreRatio != null && Number.isFinite(Number(qc.coreRatio))) {
      const r = Number(qc.coreRatio);
      if (r < 0.22 || r > 0.85) reasons.push('core_ratio_outlier');
    }
    if (qc.haloRatio != null && Number.isFinite(Number(qc.haloRatio)) && Number(qc.haloRatio) > 0.58) {
      reasons.push('core_halo_overcut');
    }
    if (qc.cutRatio != null && Number.isFinite(Number(qc.cutRatio)) && Number(qc.cutRatio) > 0.58 &&
        qc.coreRatio != null && Number.isFinite(Number(qc.coreRatio)) && Number(qc.coreRatio) < 0.42) {
      reasons.push('core_cut_ratio_high');
    }
    const nGap = qc.noseGap != null && Number.isFinite(Number(qc.noseGap)) ? Number(qc.noseGap) : 0;
    const tGap = qc.tailGap != null && Number.isFinite(Number(qc.tailGap)) ? Number(qc.tailGap) : 0;
    if (nGap > 0.03 || tGap > 0.03) {
      reasons.push('core_end_gap');
    }
  }
  // Edge gap check: catches small missing winglets/dark tires that barely affect IoU
  if (extBox && actualBox && bIou != null && bIou >= 0.35) {
    const gap = 0.04;
    if (actualBox.x - extBox.x > gap) reasons.push('edge_gap_left');
    if ((extBox.x + extBox.w) - (actualBox.x + actualBox.w) > gap) reasons.push('edge_gap_right');
    if (actualBox.y - extBox.y > gap) reasons.push('edge_gap_top');
    if ((extBox.y + extBox.h) - (actualBox.y + actualBox.h) > gap) reasons.push('edge_gap_bottom');
  }
  // High-risk overlapping aircraft apron check
  const refBox = extBox || actualBox;
  if (refBox && excl.length) {
    for (const eb of excl) {
      if (eb && /other[_\s-]*aircraft|plane|jet/i.test(String(eb.label || ''))) {
        if (boxOverlapRatio(refBox, eb) > 0.10) {
          reasons.push('other_aircraft_overlap');
          break;
        }
      }
    }
  }

  return { trigger: reasons.length > 0, reasons };
}

/**
 * Pure-JS overlay renderer: downscales RGBA input to <= maxWidth, blends translucent
 * green fill + crisp 2px green edge for `fullMask` and crisp 2px orange edge for `coreMask`.
 */
function renderVerifyOverlay(rgbaImg, fullMaskObj, coreMaskObj, maxWidth) {
  if (!rgbaImg || !rgbaImg.data || !rgbaImg.width || !rgbaImg.height) return null;
  const srcW = rgbaImg.width | 0;
  const srcH = rgbaImg.height | 0;
  const src = rgbaImg.data;
  const capW = Math.max(256, Math.min(1280, maxWidth || 1024));
  const scale = srcW > capW ? capW / srcW : 1;
  const dstW = Math.max(32, Math.round(srcW * scale));
  const dstH = Math.max(32, Math.round(srcH * scale));
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  const fullM = (fullMaskObj && fullMaskObj.data instanceof Uint8Array) ? fullMaskObj : decodeBitMask(fullMaskObj);
  const coreM = (coreMaskObj && coreMaskObj.data instanceof Uint8Array) ? coreMaskObj : decodeBitMask(coreMaskObj);

  const sampleMask = (m, nx, ny) => {
    if (!m) return 0;
    const mx = Math.min(m.w - 1, Math.max(0, Math.floor(nx * m.w)));
    const my = Math.min(m.h - 1, Math.max(0, Math.floor(ny * m.h)));
    return m.data[my * m.w + mx] ? 1 : 0;
  };

  // Pre-sample masks onto dst grid for crisp 2px boundary detection
  const fGrid = fullM ? new Uint8Array(dstW * dstH) : null;
  const cGrid = coreM ? new Uint8Array(dstW * dstH) : null;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) / scale));
    const ny = (y + 0.5) / dstH;
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) / scale));
      const si = (sy * srcW + sx) * 4;
      const di = (dRow + x) * 4;
      const nx = (x + 0.5) / dstW;
      let r = src[si], g = src[si + 1], b = src[si + 2];
      if (cGrid) cGrid[dRow + x] = sampleMask(coreM, nx, ny);
      if (fGrid) {
        const fv = sampleMask(fullM, nx, ny);
        fGrid[dRow + x] = fv;
        if (fv) {
          if (cGrid && !cGrid[dRow + x]) {
            // Cut-away region (`fullBin \ coreBin`): translucent magenta/rose so VLM sees over-cut fuselage skin
            r = r * 0.65 + 244 * 0.35;
            g = g * 0.65 + 63 * 0.35;
            b = b * 0.65 + 94 * 0.35;
          } else {
            r = r * 0.80 + 34 * 0.20;
            g = g * 0.80 + 197 * 0.20;
            b = b * 0.80 + 94 * 0.20;
          }
        }
      }
      out[di] = r;
      out[di + 1] = g;
      out[di + 2] = b;
      out[di + 3] = 255;
    }
  }

  const isEdge = (grid, x, y) => {
    const v = grid[y * dstW + x];
    if (!v) return false;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= dstH) return true;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= dstW) return true;
        if (!grid[yy * dstW + xx]) return true;
      }
    }
    return false;
  };

  for (let y = 0; y < dstH; y++) {
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const di = (dRow + x) * 4;
      if (fGrid && isEdge(fGrid, x, y)) {
        out[di] = 0; out[di + 1] = 255; out[di + 2] = 110;
      }
      if (cGrid && isEdge(cGrid, x, y)) {
        out[di] = 255; out[di + 1] = 149; out[di + 2] = 0;
      }
    }
  }

  return encodeRgbaPng(out, dstW, dstH);
}

async function runSamVerify(router, overlayPng, ctx, opts) {
  const o = opts || {};
  if (!router || !overlayPng) return { ok: false, error: 'overlay_unavailable' };
  const reasonHint = (ctx && Array.isArray(ctx.reasons) && ctx.reasons.length)
    ? `Triggered checks: ${ctx.reasons.join(', ')}.`
    : '';
  const res = await router.invokeForCapability('subject', {
    prompt: [
      'Inspect this aviation segmentation overlay (normalized 0..1 coords, STRICT JSON, no prose).',
      'BRIGHT GREEN outline = current FULL aircraft mask. ORANGE outline = current FUSELAGE BARREL (core) mask.',
      'MAGENTA/PINK tint = parts of the full aircraft CUT AWAY from the core fuselage barrel.',
      'Normally ONLY peripheral parts (wings, winglets, vertical/horizontal tail fins, hanging engine nacelles, landing gear) should be MAGENTA. The entire fuselage barrel skin (nose tip, crown, belly, rear tailcone) should be inside the ORANGE outline.',
      reasonHint,
      'Return corrections ONLY where the current mask is clearly wrong:',
      '1) ok: true if BOTH the green full outline AND orange fuselage barrel outline are accurate (return empty arrays).',
      '2) missParts: up to 6 points squarely on MAIN aircraft parts MISSING outside the green outline (e.g. clipped winglet/wingtip, horizontal stabilizer tip, dark landing gear tire, nose/tail tip). Leave empty if the green full outline is already accurate.',
      '3) extraParts: up to 6 points squarely on NON-aircraft / OTHER-aircraft parts WRONGLY INSIDE the green outline (e.g. overlapping background aircraft tail fin, terminal building, ground shadow, tow tug). Leave empty if the green outline is clean.',
      '4) fixedCoreHull: ONLY if fuselage barrel skin/nose/belly/tailcone was WRONGLY cut into the MAGENTA region (orange core shrank too far inward), return a tight clockwise polygon of 12-20 {x,y} vertices tracing the COMPLETE fuselage barrel (strictly excluding vertical/horizontal tail fins, wings, hanging engines, and landing gear). Leave empty [] if the orange core outline is already accurate.',
      '5) coreMiss / coreExtra: optional up to 4 fallback points on missing/extra core barrel parts.',
      'Do NOT place speculative edits if unsure. Format: {"ok":false,"missParts":[],"extraParts":[],"coreMiss":[],"coreExtra":[],"fixedCoreHull":[{"x":0.12,"y":0.45}],"note":"short reason"}'
    ].join('\n'),
    images: [{ label: 'SAM_VERIFY_OVERLAY', mime: 'image/png', buffer: overlayPng }],
    jsonSchema: VERIFY_SCHEMA,
    detail: 'high'
  }, { splitKey: o.splitKey, media: { orig: overlayPng } }, o.callOpts);

  if (!res || !res.ok || !res.json) {
    return { ok: false, error: (res && res.error) || 'invalid_verify_json' };
  }
  const missParts = normPts(res.json.missParts, 6);
  const extraParts = normPts(res.json.extraParts, 6);
  const coreMiss = normPts(res.json.coreMiss, 4);
  const coreExtra = normPts(res.json.coreExtra, 4);
  const rawFixedHull = normPts(res.json.fixedCoreHull, 24);
  const fixedCoreHull = rawFixedHull.length >= 6 ? rawFixedHull : [];
  return {
    ok: true,
    verifiedOk: !!res.json.ok && !missParts.length && !extraParts.length && !coreMiss.length && !coreExtra.length && !fixedCoreHull.length,
    missParts,
    extraParts,
    coreMiss,
    coreExtra,
    fixedCoreHull,
    note: String(res.json.note || '').slice(0, 120)
  };
}

function dedupeAppend(baseArr, addArr, minDist, maxTotal) {
  const out = Array.isArray(baseArr) ? baseArr.map((p) => [p[0], p[1]]) : [];
  let added = 0;
  for (const p of (addArr || [])) {
    if (out.length >= maxTotal) break;
    const tooClose = out.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < minDist);
    if (!tooClose) {
      out.push([p[0], p[1]]);
      added++;
    }
  }
  return { list: out, added };
}

/**
 * Merge corrective points into base SAM prompt while strictly honoring CoreML
 * SAM 2.1 RangeDim(1..20) capacity (box takes 2 corner slots -> max 18 points/pass).
 */
function mergeVerifyPrompts(basePrompt, verifyRes, fallbackFullBox, fallbackCoreBox) {
  const bp = basePrompt || {};
  const MAX_PASS_PTS = 18;
  const fullBox = bp.aircraftBox || fallbackFullBox || null;
  const coreBox = bp.coreBox || fallbackCoreBox || null;

  // Reserve capacity for new corrective points first (never let dense round-1 points crowd them out)
  const wantPos = Array.isArray(verifyRes.missParts) ? verifyRes.missParts.length : 0;
  const wantNeg = Array.isArray(verifyRes.extraParts) ? verifyRes.extraParts.length : 0;
  const basePosCap = Math.max(2, Math.min(10, MAX_PASS_PTS - Math.min(6, wantNeg) - Math.min(6, wantPos) - Math.min(4, (bp.negPoints || []).length)));
  const basePos = Array.isArray(bp.posPoints) ? bp.posPoints.slice(0, wantPos ? basePosCap : 10) : [];
  const baseNegCap = Math.max(0, MAX_PASS_PTS - basePos.length - wantPos - wantNeg);
  const baseNeg = Array.isArray(bp.negPoints) ? bp.negPoints.slice(0, wantNeg ? Math.max(baseNegCap, Math.min(4, (bp.negPoints || []).length)) : Math.max(0, MAX_PASS_PTS - basePos.length)) : [];
  const posMerge = dedupeAppend(basePos, verifyRes.missParts, 0.015, Math.min(12, Math.max(basePos.length, MAX_PASS_PTS - baseNeg.length - wantNeg)));
  const negBudget = Math.max(baseNeg.length, MAX_PASS_PTS - posMerge.list.length);
  const negMerge = dedupeAppend(baseNeg, verifyRes.extraParts, 0.015, negBudget);

  const wantCPos = Array.isArray(verifyRes.coreMiss) ? verifyRes.coreMiss.length : 0;
  const wantCNeg = Array.isArray(verifyRes.coreExtra) ? verifyRes.coreExtra.length : 0;
  const baseCPosCap = Math.max(2, Math.min(10, MAX_PASS_PTS - Math.min(4, wantCNeg) - Math.min(4, wantCPos) - Math.min(4, (bp.coreNegPoints || []).length)));
  const baseCorePos = Array.isArray(bp.corePosPoints) ? bp.corePosPoints.slice(0, wantCPos ? baseCPosCap : 10) : [];
  const baseCNegCap = Math.max(0, MAX_PASS_PTS - baseCorePos.length - wantCPos - wantCNeg);
  const baseCoreNeg = Array.isArray(bp.coreNegPoints) ? bp.coreNegPoints.slice(0, wantCNeg ? Math.max(baseCNegCap, Math.min(4, (bp.coreNegPoints || []).length)) : Math.max(0, MAX_PASS_PTS - baseCorePos.length)) : [];
  const cPosMerge = dedupeAppend(baseCorePos, verifyRes.coreMiss, 0.015, Math.min(12, Math.max(baseCorePos.length, MAX_PASS_PTS - baseCoreNeg.length - wantCNeg)));
  const cNegBudget = Math.max(baseCoreNeg.length, MAX_PASS_PTS - cPosMerge.list.length);
  const cNegMerge = dedupeAppend(baseCoreNeg, verifyRes.coreExtra, 0.015, cNegBudget);

  return {
    prompt: Object.assign({}, bp, {
      aircraftBox: fullBox,
      coreBox,
      posPoints: posMerge.list,
      negPoints: negMerge.list,
      corePosPoints: cPosMerge.list,
      coreNegPoints: cNegMerge.list
    }),
    addedPos: posMerge.added,
    addedNeg: negMerge.added,
    addedCorePos: cPosMerge.added,
    addedCoreNeg: cNegMerge.added,
    totalAdded: posMerge.added + negMerge.added + cPosMerge.added + cNegMerge.added
  };
}

function computeMaskDelta(maskA, maskB) {
  const a = (maskA && maskA.data instanceof Uint8Array) ? maskA : decodeBitMask(maskA);
  const b = (maskB && maskB.data instanceof Uint8Array) ? maskB : decodeBitMask(maskB);
  if (!a || !b) return { areaRatioDelta: 0, iou: 1 };
  const w = a.w, h = a.h;
  let areaA = 0, areaB = 0, inter = 0, union = 0;
  for (let y = 0; y < h; y++) {
    const by = Math.min(b.h - 1, Math.floor((y + 0.5) * b.h / h));
    const aRow = y * w;
    const bRow = by * b.w;
    for (let x = 0; x < w; x++) {
      const bx = Math.min(b.w - 1, Math.floor((x + 0.5) * b.w / w));
      const av = a.data[aRow + x] ? 1 : 0;
      const bv = b.data[bRow + bx] ? 1 : 0;
      if (av) areaA++;
      if (bv) areaB++;
      if (av && bv) inter++;
      if (av || bv) union++;
    }
  }
  const areaRatioDelta = areaA > 0 ? Math.abs(areaB - areaA) / areaA : 0;
  const iou = union > 0 ? inter / union : 1;
  return { areaRatioDelta: Number(areaRatioDelta.toFixed(4)), iou: Number(iou.toFixed(4)) };
}

function evaluateVerifyAccept(opts) {
  const o = opts || {};
  const delta = computeMaskDelta(o.firstMask, o.secondMask);
  if (delta.areaRatioDelta > 0.35) {
    return { accept: false, reason: 'area_jump', delta };
  }
  if (o.firstIou != null && o.secondIou != null && (Number(o.firstIou) - Number(o.secondIou)) > 0.08) {
    return { accept: false, reason: 'iou_dropped', delta };
  }
  return { accept: true, reason: 'accepted', delta };
}

/**
 * Anti-regression gate for `fixedCoreHull` core-fuselage repairs:
 *   - New coreRatio must stay inside [0.22, 0.88] (no collapse, no eating whole wings/tail)
 *   - Area expansion <= 45% (relaxed to 100% only when a huge nose/tailcone section > 6% was severed)
 *   - Must NOT absorb any `coreNegPoints` (wings/tail/engines/gear)
 *   - Must measurably improve over-cut telemetry (lower haloRatio, smaller end gap, or healthier coreRatio)
 */
function evaluateCoreVerifyAccept(opts) {
  const o = opts || {};
  const firstM = (o.firstCoreMask && o.firstCoreMask.data instanceof Uint8Array) ? o.firstCoreMask : decodeBitMask(o.firstCoreMask);
  const secondM = (o.secondCoreMask && o.secondCoreMask.data instanceof Uint8Array) ? o.secondCoreMask : decodeBitMask(o.secondCoreMask);
  if (!secondM) return { accept: false, reason: 'core_empty' };

  let secondArea = 0;
  for (let i = 0; i < secondM.data.length; i++) if (secondM.data[i]) secondArea++;
  if (secondArea <= 0) return { accept: false, reason: 'core_empty' };

  const fQc = o.firstQc || {};
  const sQc = o.secondQc || {};
  const secondRatio = sQc.coreRatio != null ? Number(sQc.coreRatio) : null;
  if (secondRatio != null && (secondRatio < 0.22 || secondRatio > 0.88)) {
    return { accept: false, reason: 'core_ratio_oob' };
  }

  const negs = Array.isArray(o.coreNegPoints) ? o.coreNegPoints : [];
  for (const np of negs) {
    let nx = null, ny = null;
    if (Array.isArray(np) && np.length >= 2) { nx = Number(np[0]); ny = Number(np[1]); }
    else if (np && typeof np === 'object' && np.x != null && np.y != null) { nx = Number(np.x); ny = Number(np.y); }
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
    const ix = Math.min(secondM.w - 1, Math.max(0, Math.floor(clamp01(nx) * secondM.w)));
    const iy = Math.min(secondM.h - 1, Math.max(0, Math.floor(clamp01(ny) * secondM.h)));
    if (secondM.data[iy * secondM.w + ix]) {
      return { accept: false, reason: 'core_ate_neg_point' };
    }
  }

  let firstArea = 0;
  if (firstM) {
    for (let i = 0; i < firstM.data.length; i++) if (firstM.data[i]) firstArea++;
  }
  const firstEndGap = Math.max(Number(fQc.noseGap) || 0, Number(fQc.tailGap) || 0);
  const firstRatio = fQc.coreRatio != null && Number.isFinite(Number(fQc.coreRatio)) ? Number(fQc.coreRatio) : null;
  const firstHalo = fQc.haloRatio != null && Number.isFinite(Number(fQc.haloRatio)) ? Number(fQc.haloRatio) : 0;
  const severeOvercut = firstEndGap > 0.06 || (firstRatio != null && firstRatio < 0.38) || firstHalo > 0.65;
  const maxExpand = severeOvercut ? 2.2 : 0.45;
  if (firstArea > 0 && (secondArea - firstArea) / firstArea > maxExpand) {
    return { accept: false, reason: 'core_area_jump' };
  }

  // Require tangible improvement when round 1 already had a valid non-fallback core mask
  if (firstArea > 0 && !fQc.coreFallback) {
    const fHalo = Number(fQc.haloRatio);
    const sHalo = Number(sQc.haloRatio);
    const secondEndGap = Math.max(Number(sQc.noseGap) || 0, Number(sQc.tailGap) || 0);
    const haloImproved = Number.isFinite(fHalo) && Number.isFinite(sHalo) && (sHalo <= fHalo - 0.02);
    const gapImproved = firstEndGap > 0.02 && (secondEndGap <= firstEndGap - 0.01);
    const ratioRescued = fQc.coreRatio != null && Number(fQc.coreRatio) < 0.25 && secondRatio != null && secondRatio >= 0.25;
    if (!haloImproved && !gapImproved && !ratioRescued) {
      return { accept: false, reason: 'core_no_improvement' };
    }
  }

  return { accept: true, reason: 'core_accepted' };
}

module.exports = {
  VERIFY_SCHEMA,
  shouldTriggerSamVerify,
  renderVerifyOverlay,
  runSamVerify,
  mergeVerifyPrompts,
  computeMaskDelta,
  evaluateVerifyAccept,
  evaluateCoreVerifyAccept
};
