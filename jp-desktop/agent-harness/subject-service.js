'use strict';

/**
 * agent-harness · subject-service.js
 *
 * Single source of truth for subject (aircraft) detection across the app:
 *   - Produces ONE unified cached result:
 *       { ok, engine, source, top, bottom, left, right, points, aircraftBox, excludeBoxes }
 *   - Downstream consumers take what they need and process it themselves:
 *       • Centering / Preflight: reads fuselage barrel 4 points (top/bottom/left/right)
 *       • Dust Protection (LR):  reads full aircraftBox + excludeBoxes and applies safety margin
 *
 * Modes (from 02 · AI引擎 -> capabilities.subject):
 *   - local    : Local ONNX / Apple Vision detector only
 *   - hybrid   : Local + external coarse box (union aircraftBox; external rescues missed local)
 *   - external : External VLM box first (falls back to local on failure)
 */

const crypto = require('crypto');
const { runCoarseSegment } = require('./coarse-segment');
const { runPromptSegment } = require('./prompt-segment');
const { refineContours } = require('./contour-refiner');
const { shouldTriggerSamVerify, renderVerifyOverlay, runSamVerify, mergeVerifyPrompts, evaluateVerifyAccept, evaluateCoreVerifyAccept } = require('./sam-verify');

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
  if (w <= 0.01 || h <= 0.01) return null;
  const out = { x, y, w, h };
  if (b.label) out.label = String(b.label).slice(0, 24);
  return out;
}

function boxFromPoints(pts) {
  if (!pts) return null;
  const list = [pts.top, pts.bottom, pts.left, pts.right].filter(
    (p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))
  );
  if (list.length < 2) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of list) {
    const px = clamp01(p.x);
    const py = clamp01(p.y);
    if (px < x0) x0 = px;
    if (px > x1) x1 = px;
    if (py < y0) y0 = py;
    if (py > y1) y1 = py;
  }
  const padX = Math.max(0.01, (x1 - x0) * 0.04);
  const padY = Math.max(0.01, (y1 - y0) * 0.06);
  const nx0 = clamp01(x0 - padX);
  const ny0 = clamp01(y0 - padY);
  const nx1 = clamp01(x1 + padX);
  const ny1 = clamp01(y1 + padY);
  return normBox({ x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 });
}

function pointsFromBox(box) {
  const b = normBox(box);
  if (!b) return null;
  const mx = b.x + b.w / 2;
  const my = b.y + b.h / 2;
  return {
    top: { x: Number(mx.toFixed(5)), y: Number(b.y.toFixed(5)) },
    bottom: { x: Number(mx.toFixed(5)), y: Number((b.y + b.h).toFixed(5)) },
    left: { x: Number(b.x.toFixed(5)), y: Number(my.toFixed(5)) },
    right: { x: Number((b.x + b.w).toFixed(5)), y: Number(my.toFixed(5)) }
  };
}

function unionBoxes(a, b) {
  const ba = normBox(a);
  const bb = normBox(b);
  if (!ba) return bb;
  if (!bb) return ba;
  const x0 = Math.min(ba.x, bb.x);
  const y0 = Math.min(ba.y, bb.y);
  const x1 = Math.max(ba.x + ba.w, bb.x + bb.w);
  const y1 = Math.max(ba.y + ba.h, bb.y + bb.h);
  return normBox({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
}

function hashImageKey(input) {
  const h = crypto.createHash('sha256');
  if (input.imageKey) {
    h.update(String(input.imageKey));
  } else if (input.orig && input.orig.data) {
    h.update(String(input.orig.width) + 'x' + String(input.orig.height) + ':');
    h.update(input.orig.data.subarray(0, Math.min(input.orig.data.length, 65536)));
    if (input.orig.data.length > 65536) {
      h.update(input.orig.data.subarray(input.orig.data.length - 16384));
    }
  } else if (input.dataUrl) {
    const s = String(input.dataUrl);
    h.update(String(s.length) + ':' + s.slice(0, 8192) + s.slice(-4096));
  } else if (input.pngBuffer) {
    h.update(input.pngBuffer.subarray(0, Math.min(input.pngBuffer.length, 65536)));
  } else {
    return '';
  }
  return h.digest('hex').slice(0, 24);
}

function formatResult(opts) {
  const refined = refineContours({
    localMask: opts.localMask || null,
    localCoreMask: opts.localCoreMask || null,
    externalCoreMask: opts.externalCoreMask || null,
    localPoints: opts.points || null,
    localBox: opts.aircraftBox || null,
    external: opts.external || null,
    externalLead: !!opts.externalLead,
    guideRgba: opts.guideRgba || null
  });
  const useRefinedPts = !!(refined.qc && refined.qc.usedExternalCore && refined.core && refined.core.points);
  const corePts = useRefinedPts
    ? refined.core.points
    : (opts.points || (refined.core && refined.core.points) || null);
  const box = (refined.full && refined.full.box) || normBox(opts.aircraftBox) || boxFromPoints(corePts);
  const fullPts = (refined.full && refined.full.points) || pointsFromBox(box);
  // In online AI modes (extUsed=true): top/bottom follow core fuselage barrel,
  // while left/right follow the FULL aircraft outer contour.
  let finalPts = (opts.extUsed && corePts && fullPts)
    ? { top: corePts.top, bottom: corePts.bottom, left: fullPts.left, right: fullPts.right }
    : (corePts || fullPts);
  const qcOut = refined.qc ? Object.assign({}, refined.qc) : {};
  const extCp = opts.external && opts.external.centerPoints &&
    opts.external.centerPoints.top && opts.external.centerPoints.bottom &&
    opts.external.centerPoints.left && opts.external.centerPoints.right
    ? opts.external.centerPoints : null;
  if (extCp && opts.engine === 'external') {
    // Mode 4 (external direct): trust AI's explicit 4 centering points directly
    finalPts = { top: extCp.top, bottom: extCp.bottom, left: extCp.left, right: extCp.right };
    qcOut.centerSource = 'external_direct';
  } else if (extCp && opts.extUsed && finalPts) {
    // Directional Plan A fusion for hybrid / sam_hybrid:
    //   - left/right (full outer contour): ONLY allow outward expansion (> 2%), never shrink a crisp pixel tip inward.
    //   - top/bottom (core fuselage barrel): allow > 2% rescue ONLY within the core vertical envelope
    //     (never let a vertical tail fin, winglet, engine, or landing gear pull top/bottom off the barrel).
    const TOL = 0.02;
    const overrides = [];
    const fused = { top: finalPts.top, bottom: finalPts.bottom, left: finalPts.left, right: finalPts.right };
    const coreEnv = (() => {
      if (refined.core && Array.isArray(refined.core.contour) && refined.core.contour.length >= 3) {
        let cy0 = 1, cy1 = 0;
        for (const p of refined.core.contour) {
          if (p[1] < cy0) cy0 = p[1];
          if (p[1] > cy1) cy1 = p[1];
        }
        if (cy1 > cy0) return { y0: cy0, y1: cy1 };
      }
      const cb = opts.external && normBox(opts.external.coreBox);
      return cb ? { y0: cb.y, y1: cb.y + cb.h } : null;
    })();
    const topOk = !coreEnv || (extCp.top.y >= coreEnv.y0 - 0.025 && extCp.top.y <= (coreEnv.y0 + coreEnv.y1) * 0.55);
    const botOk = !coreEnv || (extCp.bottom.y <= coreEnv.y1 + 0.025 && extCp.bottom.y >= (coreEnv.y0 + coreEnv.y1) * 0.45);
    if (Math.abs(finalPts.top.y - extCp.top.y) > TOL && topOk) { fused.top = extCp.top; overrides.push('top'); }
    if (Math.abs(finalPts.bottom.y - extCp.bottom.y) > TOL && botOk) { fused.bottom = extCp.bottom; overrides.push('bottom'); }
    if (extCp.left.x < finalPts.left.x - TOL) { fused.left = extCp.left; overrides.push('left'); }
    if (extCp.right.x > finalPts.right.x + TOL) { fused.right = extCp.right; overrides.push('right'); }
    finalPts = fused;
    qcOut.centerSource = overrides.length ? 'fused_override' : 'contour_verified';
    if (overrides.length) qcOut.centerOverrides = overrides;
  }

  // Box-cropped local `jp-pose` fusion for `hybrid` and `sam_hybrid` (NEVER `external`):
  // External AI locks the main aircraft crop (eliminating apron multi-aircraft confusion),
  // while local `jp-pose` anchors top/bottom fuselage barrel skin with aviation-trained stability.
  const bp = opts.boxPose;
  if (bp && bp.ok !== false && bp.top && bp.bottom && bp.left && bp.right &&
      opts.engine !== 'external' && finalPts) {
    const poseConf = bp.conf != null && Number.isFinite(Number(bp.conf)) ? Number(bp.conf) : 0.60;
    if (poseConf >= 0.40 && bp.top.y < bp.bottom.y - 0.02 && bp.left.x < bp.right.x - 0.04) {
      const coreEnv = (() => {
        if (refined.core && Array.isArray(refined.core.contour) && refined.core.contour.length >= 3) {
          let cy0 = 1, cy1 = 0;
          for (const p of refined.core.contour) {
            if (p[1] < cy0) cy0 = p[1];
            if (p[1] > cy1) cy1 = p[1];
          }
          if (cy1 > cy0) return { y0: cy0, y1: cy1 };
        }
        const cb = opts.external && normBox(opts.external.coreBox);
        return cb ? { y0: cb.y, y1: cb.y + cb.h } : null;
      })();
      const maxVertDrift = qcOut.coreBiteHealed ? 0.06 : 0.045;
      const poseAxes = [];
      const fusedPose = { top: finalPts.top, bottom: finalPts.bottom, left: finalPts.left, right: finalPts.right };
      const topInCore = !coreEnv || (bp.top.y >= coreEnv.y0 - 0.045 && bp.top.y <= coreEnv.y1 - 0.01);
      const botInCore = !coreEnv || (bp.bottom.y <= coreEnv.y1 + 0.045 && bp.bottom.y >= coreEnv.y0 + 0.01);
      if (topInCore && Math.abs(bp.top.y - finalPts.top.y) <= maxVertDrift) {
        fusedPose.top = bp.top;
        poseAxes.push('top');
      }
      if (botInCore && Math.abs(bp.bottom.y - finalPts.bottom.y) <= maxVertDrift) {
        fusedPose.bottom = bp.bottom;
        poseAxes.push('bottom');
      }
      // Outward-only rescue for left/right when box-cropped pose catches a tip missed by mask
      const acEnv = (opts.external && normBox(opts.external.aircraftBox)) || box;
      if (bp.left.x < finalPts.left.x - 0.02 && (!acEnv || bp.left.x >= acEnv.x - 0.02)) {
        fusedPose.left = bp.left;
        poseAxes.push('left');
      }
      if (bp.right.x > finalPts.right.x + 0.02 && (!acEnv || bp.right.x <= acEnv.x + acEnv.w + 0.02)) {
        fusedPose.right = bp.right;
        poseAxes.push('right');
      }
      if (poseAxes.length) {
        finalPts = fusedPose;
        qcOut.poseBoxUsed = true;
        qcOut.poseBoxConf = Number(poseConf.toFixed(2));
        qcOut.poseAxes = poseAxes;
      }
    }
  }
  if (opts.external && opts.external.gridUsed) qcOut.gridUsed = true;
  if (!finalPts && !box) {
    return { ok: false, error: opts.error || 'no_subject_detected', engine: opts.engine || 'local' };
  }
  return {
    ok: true,
    engine: opts.engine || 'local',
    source: opts.source || opts.engine || 'local',
    requestedMode: opts.requestedMode || opts.engine || 'local',
    providerId: opts.providerId || '',
    providerName: opts.providerName || '',
    extUsed: !!opts.extUsed,
    extError: opts.extError ? String(opts.extError).slice(0, 180) : '',
    top: finalPts.top,
    bottom: finalPts.bottom,
    left: finalPts.left,
    right: finalPts.right,
    points: finalPts,
    aircraftBox: box,
    full: {
      box,
      contour: (refined.full && refined.full.contour) || [],
      mask: (refined.full && refined.full.mask) || null
    },
    core: {
      contour: (refined.core && refined.core.contour) || [],
      mask: (refined.core && refined.core.mask) || null,
      points: finalPts
    },
    excludeBoxes: (refined.excludeBoxes && refined.excludeBoxes.length)
      ? refined.excludeBoxes
      : (Array.isArray(opts.excludeBoxes) ? opts.excludeBoxes.map(normBox).filter(Boolean) : []),
    extRaw: (opts.external && opts.external.ok) ? {
      mode: opts.external.mode || 'polygon',
      aircraftBox: opts.external.aircraftBox || null,
      aircraftHull: Array.isArray(opts.external.aircraftHull) ? opts.external.aircraftHull : [],
      coreBox: opts.external.coreBox || null,
      coreHull: Array.isArray(opts.external.coreHull) ? opts.external.coreHull : [],
      centerPoints: opts.external.centerPoints || null,
      posPoints: Array.isArray(opts.external.posPoints) ? opts.external.posPoints : [],
      negPoints: Array.isArray(opts.external.negPoints) ? opts.external.negPoints : [],
      corePosPoints: Array.isArray(opts.external.corePosPoints) ? opts.external.corePosPoints : [],
      coreNegPoints: Array.isArray(opts.external.coreNegPoints) ? opts.external.coreNegPoints : [],
      excludeParts: Array.isArray(opts.external.excludeParts) ? opts.external.excludeParts : [],
      excludeBoxes: Array.isArray(opts.external.excludeBoxes) ? opts.external.excludeBoxes : []
    } : null,
    qc: Object.keys(qcOut).length ? qcOut : (refined.qc || null)
  };
}

function createSubjectService(deps) {
  const d = deps || {};
  const cache = new Map();
  const MAX_CACHE = Math.max(2, Number(d.maxCache) || 8);

  function getCached(key) {
    if (!key || !cache.has(key)) return null;
    const val = cache.get(key);
    // Refresh LRU order
    cache.delete(key);
    cache.set(key, val);
    return val;
  }

  function setCached(key, val) {
    if (!key || !val || !val.ok) return;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, val);
    while (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  function clearCache() {
    cache.clear();
  }

  async function detectSubject(input, opts) {
    const inp = input || {};
    const o = opts || {};
    const aiRouter = typeof d.getAiRouter === 'function' ? d.getAiRouter() : d.aiRouter;
    const aiCfg = aiRouter && typeof aiRouter.getConfig === 'function' ? aiRouter.getConfig() : null;
    const subjCfg = (aiCfg && aiCfg.capabilities && aiCfg.capabilities.subject) || { mode: 'local', providerId: '' };
    const mode = o.mode || subjCfg.mode || 'local';
    const providerId = o.providerId != null ? o.providerId : (subjCfg.providerId || '');
    let resolvedProvName = '';
    if (mode !== 'local' && aiRouter) {
      if (typeof aiRouter.resolveCapabilityBackend === 'function') {
        try {
          const rb = aiRouter.resolveCapabilityBackend('subject');
          if (rb && rb.provider) resolvedProvName = rb.provider.name || rb.provider.id || '';
        } catch {}
      }
      if (!resolvedProvName && aiCfg && Array.isArray(aiCfg.providers) && providerId) {
        const hit = aiCfg.providers.find((p) => p.id === providerId);
        if (hit) resolvedProvName = hit.name || hit.id || '';
      }
    }
    const metaCommon = { requestedMode: mode, providerId, providerName: resolvedProvName };

    const imgKey = hashImageKey(inp);
    const cacheKey = imgKey ? `${imgKey}|${mode}|${providerId}` : '';
    if (!o.skipCache && cacheKey) {
      const hit = getCached(cacheKey);
      if (hit) return Object.assign({}, hit, { cached: true });
    }

    const callLocal = async () => {
      if (typeof d.runLocal !== 'function') return { ok: false, error: 'local_detector_unavailable' };
      try {
        return await d.runLocal(inp);
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    };

    const callExternal = async (runnerFn) => {
      if (!aiRouter) return { ok: false, error: 'ai_router_unavailable' };
      const runner = runnerFn || d.runExternal || runCoarseSegment;
      try {
        const segOpts = {
          splitKey: imgKey || undefined,
          pngBuffer: inp.pngBuffer || undefined,
          mime: inp.mime || undefined,
          gridRgba: getOverlayRgba() || undefined
        };
        return await runner(aiRouter, inp.orig || null, segOpts);
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    };

    const callPoseOnBox = async (box) => {
      if (typeof d.refinePointsOnBox !== 'function' || !box) return null;
      const nb = normBox(box);
      if (!nb) return null;
      try {
        const rp = await d.refinePointsOnBox(inp, nb);
        if (rp && rp.ok !== false && rp.top && rp.bottom && rp.left && rp.right) return rp;
      } catch {}
      return null;
    };

    const callSam = async (promptRes) => {
      if (typeof d.runSam !== 'function') return { ok: false, error: 'sam_unavailable' };
      try {
        return await d.runSam(inp, promptRes);
      } catch (err) {
        return { ok: false, error: (err && err.message) || String(err) };
      }
    };

    const getOverlayRgba = () => {
      if (inp.orig && inp.orig.data && inp.orig.width && inp.orig.height) return inp.orig;
      if (typeof d.decodeRgbaForOverlay === 'function') {
        try { return d.decodeRgbaForOverlay(inp) || null; } catch { return null; }
      }
      return null;
    };

    /**
     * Shared second-round visual self-correction helper (max 1 round) for BOTH:
     *   - Mode 3 (`sam_hybrid`): refines SAM 2.1 prompt with miss/extra points
     *   - Mode 2 (`hybrid`): borrows local SAM 2.1 to repair missed/leaked regions
     */
    const maybeRunSecondRoundVerify = async (verifyOpts) => {
      const vo = verifyOpts || {};
      const baseRes = vo.baseResult;
      if (!baseRes || !baseRes.ok) return baseRes;
      if (typeof d.runSam !== 'function' && typeof d.runVerify !== 'function') return baseRes;
      if (o.disableVerify || d.enableVerify === false) return baseRes;
      const gate = shouldTriggerSamVerify({
        samIou: vo.samIou,
        extBox: vo.extBox,
        actualBox: baseRes.aircraftBox,
        excludeBoxes: baseRes.excludeBoxes,
        qc: baseRes.qc
      });
      if (!gate.trigger) return baseRes;

      const rgba = getOverlayRgba();
      const fullMaskObj = vo.firstFullMask || (baseRes.full && baseRes.full.mask) || null;
      const coreMaskObj = vo.firstCoreMask || (baseRes.core && baseRes.core.mask) || null;
      if (!rgba || !fullMaskObj) return baseRes;

      const overlayPng = renderVerifyOverlay(rgba, fullMaskObj, coreMaskObj, 1024);
      if (!overlayPng) return baseRes;

      let vRes;
      if (typeof d.runVerify === 'function') {
        try {
          vRes = await d.runVerify(aiRouter, overlayPng, { reasons: gate.reasons }, { splitKey: imgKey || undefined });
        } catch (err) {
          vRes = { ok: false, error: (err && err.message) || String(err) };
        }
      } else {
        vRes = await runSamVerify(aiRouter, overlayPng, { reasons: gate.reasons }, { splitKey: imgKey || undefined });
      }

      const qcBase = Object.assign({}, baseRes.qc || {}, {
        verifyTriggered: true,
        verifyReasons: gate.reasons,
        verifyAccepted: false,
        verifyCoreFixed: false,
        verifyOk: false,
        verifyAddedPos: 0,
        verifyAddedNeg: 0
      });

      if (!vRes || !vRes.ok) {
        qcBase.verifyError = (vRes && vRes.error) ? String(vRes.error).slice(0, 80) : 'verify_failed';
        return Object.assign({}, baseRes, { qc: qcBase });
      }
      if (vRes.verifiedOk) {
        qcBase.verifyOk = true;
        return Object.assign({}, baseRes, { qc: qcBase });
      }

      const hasFixedCoreHull = Array.isArray(vRes.fixedCoreHull) && vRes.fixedCoreHull.length >= 6;
      const hasFullFixes = (Array.isArray(vRes.missParts) && vRes.missParts.length > 0) ||
        (Array.isArray(vRes.extraParts) && vRes.extraParts.length > 0);

      // Fast path: full aircraft mask is already accurate and VLM returned a repaired `fixedCoreHull`.
      // Skip re-running SAM 2.1 (preserves crisp full outline & avoids extra inference latency).
      if (hasFixedCoreHull && !hasFullFixes) {
        const patchedExt = Object.assign({}, vo.basePrompt, {
          ok: true,
          mode: vo.extMode || 'sam_prompt',
          coreHull: vRes.fixedCoreHull
        });
        const coreUpgraded = formatResult(Object.assign({}, metaCommon, {
          engine: vo.targetEngine || baseRes.engine,
          source: (vo.sourceBase || baseRes.source) + '+coreverify2',
          extUsed: true,
          points: vo.localPts || null,
          boxPose: vo.boxPose || null,
          aircraftBox: baseRes.aircraftBox,
          localMask: fullMaskObj,
          localCoreMask: vo.localCoreMask || null,
          externalCoreMask: null,
          external: patchedExt,
          excludeBoxes: baseRes.excludeBoxes || []
        }));
        if (!coreUpgraded.ok || !coreUpgraded.core || !coreUpgraded.core.mask) {
          qcBase.verifyRejectReason = 'core_format_failed';
          return Object.assign({}, baseRes, { qc: qcBase });
        }
        const coreCheck = evaluateCoreVerifyAccept({
          firstCoreMask: coreMaskObj,
          secondCoreMask: coreUpgraded.core.mask,
          fullMask: fullMaskObj,
          firstQc: baseRes.qc,
          secondQc: coreUpgraded.qc,
          coreNegPoints: vo.basePrompt && vo.basePrompt.coreNegPoints
        });
        if (!coreCheck.accept) {
          qcBase.verifyRejectReason = coreCheck.reason;
          return Object.assign({}, baseRes, { qc: qcBase });
        }
        coreUpgraded.qc = Object.assign({}, coreUpgraded.qc || {}, {
          samUsed: !!(baseRes.qc && baseRes.qc.samUsed),
          samIou: baseRes.qc && baseRes.qc.samIou != null ? baseRes.qc.samIou : (vo.samIou != null ? Number(Number(vo.samIou).toFixed(3)) : null),
          verifyTriggered: true,
          verifyReasons: gate.reasons,
          verifyAccepted: true,
          verifyCoreFixed: true,
          verifyOk: false,
          verifyAddedPos: 0,
          verifyAddedNeg: 0
        });
        return coreUpgraded;
      }

      if (typeof d.runSam !== 'function') {
        qcBase.verifyError = 'sam_unavailable';
        return Object.assign({}, baseRes, { qc: qcBase });
      }

      const merged = mergeVerifyPrompts(vo.basePrompt, vRes, vo.extBox || baseRes.aircraftBox, (vo.basePrompt && vo.basePrompt.coreBox) || null);
      if (hasFixedCoreHull) merged.prompt.coreHull = vRes.fixedCoreHull;
      if (merged.totalAdded <= 0 && !hasFixedCoreHull && !vo.forceSamOnBridge) {
        qcBase.verifyOk = true;
        return Object.assign({}, baseRes, { qc: qcBase });
      }
      qcBase.verifyAddedPos = merged.addedPos + merged.addedCorePos;
      qcBase.verifyAddedNeg = merged.addedNeg + merged.addedCoreNeg;

      const samCallPrompt = (merged.prompt && Array.isArray(merged.prompt.coreHull) && merged.prompt.coreHull.length >= 6)
        ? Object.assign({}, merged.prompt, { coreBox: null, corePosPoints: [], coreNegPoints: [] })
        : merged.prompt;
      const sam2 = await callSam(samCallPrompt);
      if (!sam2 || !sam2.ok || !sam2.fullMask) {
        qcBase.verifyError = (sam2 && sam2.error) ? ('SAM2: ' + sam2.error) : 'sam2_failed';
        return Object.assign({}, baseRes, { qc: qcBase });
      }

      const check = evaluateVerifyAccept({
        firstMask: fullMaskObj,
        secondMask: sam2.fullMask,
        firstIou: vo.samIou,
        secondIou: sam2.score
      });
      if (!check.accept) {
        qcBase.verifyRejectReason = check.reason;
        return Object.assign({}, baseRes, { qc: qcBase });
      }

      const sam2CoreOk = !!sam2.coreMask;
      let finalMergedExt = Object.assign({}, merged.prompt, { ok: true, mode: vo.extMode || 'sam_prompt' });
      let upgraded = formatResult(Object.assign({}, metaCommon, {
        engine: vo.targetEngine || baseRes.engine,
        source: (vo.sourceBase || baseRes.source) + '+verify2',
        extUsed: true,
        points: vo.localPts || null,
        boxPose: vo.boxPose || null,
        aircraftBox: normBox(sam2.aircraftBox) || baseRes.aircraftBox,
        localMask: sam2.fullMask,
        localCoreMask: vo.localCoreMask || null,
        externalCoreMask: sam2CoreOk ? sam2.coreMask : vo.firstCoreMask || null,
        external: finalMergedExt,
        excludeBoxes: baseRes.excludeBoxes || []
      }));
      let acceptedCoreFix = false;
      if (upgraded.ok && hasFixedCoreHull) {
        const coreCheck = evaluateCoreVerifyAccept({
          firstCoreMask: coreMaskObj,
          secondCoreMask: upgraded.core && upgraded.core.mask,
          fullMask: sam2.fullMask,
          firstQc: baseRes.qc,
          secondQc: upgraded.qc,
          coreNegPoints: vo.basePrompt && vo.basePrompt.coreNegPoints
        });
        if (coreCheck.accept) {
          acceptedCoreFix = true;
        } else if (vo.basePrompt && Array.isArray(vo.basePrompt.coreHull) && vo.basePrompt.coreHull.length >= 6) {
          // Keep full-mask SAM2 repair, revert only the rejected fixedCoreHull back to round-1 coreHull
          finalMergedExt = Object.assign({}, finalMergedExt, { coreHull: vo.basePrompt.coreHull });
          upgraded = formatResult(Object.assign({}, metaCommon, {
            engine: vo.targetEngine || baseRes.engine,
            source: (vo.sourceBase || baseRes.source) + '+verify2',
            extUsed: true,
            points: vo.localPts || null,
            boxPose: vo.boxPose || null,
            aircraftBox: normBox(sam2.aircraftBox) || baseRes.aircraftBox,
            localMask: sam2.fullMask,
            localCoreMask: vo.localCoreMask || null,
            externalCoreMask: sam2CoreOk ? sam2.coreMask : vo.firstCoreMask || null,
            external: finalMergedExt,
            excludeBoxes: baseRes.excludeBoxes || []
          }));
        }
      }
      if (!upgraded.ok) {
        qcBase.verifyRejectReason = 'format_failed';
        return Object.assign({}, baseRes, { qc: qcBase });
      }
      upgraded.qc = Object.assign({}, upgraded.qc || {}, {
        samUsed: true,
        samCoreUsed: !!(sam2CoreOk && upgraded.qc && upgraded.qc.samCoreUsed && !upgraded.qc.coreFallback),
        samIou: sam2.score != null ? Number(Number(sam2.score).toFixed(3)) : (vo.samIou != null ? Number(Number(vo.samIou).toFixed(3)) : null),
        samCoreIou: sam2CoreOk && sam2.coreScore != null ? Number(Number(sam2.coreScore).toFixed(3)) : null,
        verifyTriggered: true,
        verifyReasons: gate.reasons,
        verifyAccepted: true,
        verifyCoreFixed: acceptedCoreFix,
        verifyOk: false,
        verifyAddedPos: qcBase.verifyAddedPos,
        verifyAddedNeg: qcBase.verifyAddedNeg
      });
      return upgraded;
    };

    const normalizeLocal = (lRes) => {
      if (!lRes || !lRes.ok) return null;
      const pts = (lRes.top && lRes.bottom && lRes.left && lRes.right)
        ? { top: lRes.top, bottom: lRes.bottom, left: lRes.left, right: lRes.right }
        : (lRes.points || null);
      const box = normBox(lRes.aircraftBox || lRes.box) || boxFromPoints(pts);
      return {
        pts,
        box,
        fullMask: lRes.fullMask || null,
        coreMask: lRes.coreMask || null,
        source: lRes.engine || 'local'
      };
    };

    let result;

    if (mode === 'external') {
      const ext = await callExternal();
      if (ext && ext.ok && ext.aircraftBox) {
        result = formatResult(Object.assign({}, metaCommon, {
          engine: 'external',
          source: 'external-vlm',
          extUsed: true,
          aircraftBox: ext.aircraftBox,
          external: ext,
          excludeBoxes: ext.excludeBoxes || []
        }));
      } else {
        const extErr = (ext && !ext.ok && ext.error) ? ext.error : 'no_aircraft_box';
        // Fallback cleanly to local detector
        const loc = normalizeLocal(await callLocal());
        if (loc) {
          result = formatResult(Object.assign({}, metaCommon, {
            engine: 'local',
            source: loc.source + ':fallback',
            extUsed: false,
            extError: extErr,
            points: loc.pts,
            aircraftBox: loc.box,
            localMask: loc.fullMask,
            localCoreMask: loc.coreMask,
            excludeBoxes: []
          }));
        } else {
          result = Object.assign({}, metaCommon, { ok: false, error: extErr, extError: extErr, engine: 'external' });
        }
      }
    } else if (mode === 'sam_hybrid') {
      // Prompt-to-Mask mode ("AI 定位+SAM 抠边"): run local + external semantic prompter in parallel
      const [locRaw, ext] = await Promise.all([
        callLocal(),
        callExternal(d.runPromptExternal || runPromptSegment)
      ]);
      const loc = normalizeLocal(locRaw);
      if (ext && ext.ok && ext.aircraftBox) {
        // Seed SAM 2.1 round-1 with explicit centerPoints.left/right extremes AND interior fuselage spine
        // points from coreHull (prevents SAM from biting dark fuselages against dark trees/mountains),
        // while staying strictly inside CoreML's 18-pt cap.
        const useHullClipCore = Array.isArray(ext.coreHull) && ext.coreHull.length >= 6;
        let samPromptIn = ext;
        if ((ext.centerPoints && ext.centerPoints.left && ext.centerPoints.right) || useHullClipCore) {
          const patch = {};
          const curPos = Array.isArray(ext.posPoints) ? ext.posPoints.slice() : [];
          let curNeg = Array.isArray(ext.negPoints) ? ext.negPoints.slice() : [];
          if (useHullClipCore) {
            // Strip any stray negPoints that accidentally landed right inside coreHull
            const pointInCore = (px, py) => {
              let inside = false;
              const poly = ext.coreHull;
              for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
                const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
                if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-9) + xi)) inside = !inside;
              }
              return inside;
            };
            curNeg = curNeg.filter((np) => !Array.isArray(np) || np.length < 2 || !pointInCore(np[0], np[1]));
            patch.negPoints = curNeg;
          }
          const cap = Math.max(curPos.length, 18 - curNeg.length);
          if (ext.centerPoints && ext.centerPoints.left && ext.centerPoints.right) {
            for (const cpPt of [ext.centerPoints.left, ext.centerPoints.right]) {
              if (curPos.length >= cap) break;
              if (!curPos.some((q) => Math.hypot(q[0] - cpPt.x, q[1] - cpPt.y) < 0.02)) {
                curPos.push([cpPt.x, cpPt.y]);
              }
            }
          }
          if (useHullClipCore && curPos.length < cap) {
            // Sample 3 interior upper-spine anchors at 30% / 50% / 70% along coreHull horizontal span
            let hx0 = 1, hx1 = 0;
            for (const p of ext.coreHull) { if (p[0] < hx0) hx0 = p[0]; if (p[0] > hx1) hx1 = p[0]; }
            for (const frac of [0.30, 0.50, 0.70]) {
              if (curPos.length >= cap) break;
              const sx = hx0 + (hx1 - hx0) * frac;
              const ys = [];
              const poly = ext.coreHull;
              for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
                const x1 = poly[j][0], y1 = poly[j][1], x2 = poly[i][0], y2 = poly[i][1];
                if ((x1 <= sx && x2 >= sx) || (x2 <= sx && x1 >= sx)) {
                  const dx = x2 - x1;
                  if (Math.abs(dx) > 1e-6) ys.push(y1 + ((sx - x1) / dx) * (y2 - y1));
                }
              }
              if (ys.length >= 2) {
                ys.sort((a, b) => a - b);
                // Place at 32% down from upper crown toward belly (safely inside upper fuselage skin)
                const sy = ys[0] + (ys[ys.length - 1] - ys[0]) * 0.32;
                if (!curPos.some((q) => Math.hypot(q[0] - sx, q[1] - sy) < 0.04)) {
                  curPos.push([Number(clamp01(sx).toFixed(5)), Number(clamp01(sy).toFixed(5))]);
                }
              }
            }
          }
          patch.posPoints = curPos;
          if (useHullClipCore) {
            patch.coreBox = null;
            patch.corePosPoints = [];
            patch.coreNegPoints = [];
          }
          samPromptIn = Object.assign({}, ext, patch);
        }
        // Run SAM 2.1 and box-cropped local `jp-pose` IN PARALLEL (zero added latency!)
        const [samRes, boxPose] = await Promise.all([
          callSam(samPromptIn),
          callPoseOnBox(ext.aircraftBox)
        ]);
        const samOk = !!(samRes && samRes.ok && samRes.fullMask);
        const samCoreOk = !!(samOk && samRes.coreMask);
        const effectiveFullMask = samOk ? samRes.fullMask : (loc ? loc.fullMask : null);
        const effectiveBox = samOk
          ? (normBox(samRes.aircraftBox) || ext.aircraftBox)
          : (loc ? unionBoxes(loc.box, ext.aircraftBox) : ext.aircraftBox);
        const srcTag = samOk
          ? ((loc ? loc.source + '+' : '') + (samCoreOk ? 'ext-prompt+sam-dual' : 'ext-prompt+sam'))
          : ((loc ? loc.source : 'local') + '+ext-prompt:sam-fallback');
        result = formatResult(Object.assign({}, metaCommon, {
          engine: 'sam_hybrid',
          source: srcTag,
          extUsed: true,
          extError: samOk ? '' : (samRes && samRes.error ? ('SAM: ' + samRes.error) : ''),
          points: loc ? loc.pts : null,
          boxPose,
          aircraftBox: effectiveBox,
          localMask: effectiveFullMask,
          localCoreMask: loc ? loc.coreMask : null,
          externalCoreMask: samCoreOk ? samRes.coreMask : null,
          external: Object.assign({}, ext, { mode: 'sam_prompt' }),
          excludeBoxes: ext.excludeBoxes || []
        }));
        if (result.ok && result.qc) {
          result.qc.samUsed = samOk;
          result.qc.samCoreUsed = !!(samCoreOk && result.qc.samCoreUsed && !result.qc.coreFallback);
          if (samOk && samRes.score != null) result.qc.samIou = Number(Number(samRes.score).toFixed(3));
          if (samCoreOk && samRes.coreScore != null) result.qc.samCoreIou = Number(Number(samRes.coreScore).toFixed(3));
        }
        if (result.ok && samOk) {
          result = await maybeRunSecondRoundVerify({
            baseResult: result,
            basePrompt: ext,
            extBox: ext.aircraftBox,
            samIou: samRes.score != null ? Number(samRes.score) : null,
            firstFullMask: samRes.fullMask,
            firstCoreMask: (result.core && result.core.mask) || (samCoreOk ? samRes.coreMask : null),
            localPts: loc ? loc.pts : null,
            boxPose,
            localCoreMask: loc ? loc.coreMask : null,
            targetEngine: 'sam_hybrid',
            sourceBase: srcTag,
            extMode: 'sam_prompt'
          });
        }
      } else if (loc) {
        const extErr = (ext && !ext.ok && ext.error) ? ext.error : (ext && ext.ok && !ext.aircraftBox ? 'no_aircraft_box' : 'external_failed');
        result = formatResult(Object.assign({}, metaCommon, {
          engine: 'local',
          source: loc.source + ':ext-fallback',
          extUsed: false,
          extError: extErr,
          points: loc.pts,
          aircraftBox: loc.box,
          localMask: loc.fullMask,
          localCoreMask: loc.coreMask,
          excludeBoxes: []
        }));
      } else {
        const extErr = (ext && ext.error) || '';
        result = Object.assign({}, metaCommon, { ok: false, error: (locRaw && locRaw.error) || extErr || 'no_subject_detected', extError: extErr, engine: 'sam_hybrid' });
      }
    } else if (mode === 'hybrid') {
      const [locRaw, ext] = await Promise.all([callLocal(), callExternal()]);
      const loc = normalizeLocal(locRaw);
      if (loc && ext && ext.ok && ext.aircraftBox) {
        const extHasRichHull = Array.isArray(ext.aircraftHull) && ext.aircraftHull.length >= 6;
        const boxPose = await callPoseOnBox(ext.aircraftBox);
        result = formatResult(Object.assign({}, metaCommon, {
          engine: 'hybrid',
          source: loc.source + (extHasRichHull ? '+external-lead' : '+external-vlm'),
          extUsed: true,
          points: loc.pts,
          boxPose,
          aircraftBox: unionBoxes(loc.box, ext.aircraftBox),
          localMask: loc.fullMask,
          localCoreMask: loc.coreMask,
          external: ext,
          externalLead: extHasRichHull,
          guideRgba: extHasRichHull ? getOverlayRgba() : null,
          excludeBoxes: ext.excludeBoxes || []
        }));
        if (result.ok && (loc.fullMask || (result.full && result.full.mask))) {
          const hullArr = Array.isArray(ext.aircraftHull) ? ext.aircraftHull : [];
          const bridgePos = [];
          if (loc.pts) {
            bridgePos.push([Number(((loc.pts.left.x + loc.pts.right.x) / 2).toFixed(5)), Number(((loc.pts.top.y + loc.pts.bottom.y) / 2).toFixed(5))]);
          }
          // Seed SAM2 with extreme vertices from external aircraftHull so thin tailplanes/winglets/wheels are captured
          if (hullArr.length >= 3) {
            let hL = hullArr[0], hR = hullArr[0], hT = hullArr[0], hB = hullArr[0];
            for (const p of hullArr) {
              if (!Array.isArray(p) || p.length < 2) continue;
              if (p[0] < hL[0]) hL = p;
              if (p[0] > hR[0]) hR = p;
              if (p[1] < hT[1]) hT = p;
              if (p[1] > hB[1]) hB = p;
            }
            const cx = bridgePos.length ? bridgePos[0][0] : (hL[0] + hR[0]) / 2;
            const cy = bridgePos.length ? bridgePos[0][1] : (hT[1] + hB[1]) / 2;
            for (const ep of [hL, hR, hT, hB]) {
              const px = Number((ep[0] * 0.985 + cx * 0.015).toFixed(5));
              const py = Number((ep[1] * 0.985 + cy * 0.015).toFixed(5));
              if (!bridgePos.some((q) => Math.hypot(q[0] - px, q[1] - py) < 0.02)) {
                bridgePos.push([px, py]);
              }
            }
          }
          const bridgePrompt = {
            aircraftBox: ext.aircraftBox || loc.box,
            aircraftHull: hullArr,
            coreBox: ext.coreBox || null,
            coreHull: Array.isArray(ext.coreHull) ? ext.coreHull : [],
            posPoints: bridgePos,
            negPoints: [],
            corePosPoints: loc.pts ? [[Number(((loc.pts.left.x + loc.pts.right.x) / 2).toFixed(5)), Number(((loc.pts.top.y + loc.pts.bottom.y) / 2).toFixed(5))]] : [],
            coreNegPoints: [],
            excludeBoxes: ext.excludeBoxes || []
          };
          result = await maybeRunSecondRoundVerify({
            baseResult: result,
            basePrompt: bridgePrompt,
            extBox: ext.aircraftBox,
            samIou: null,
            firstFullMask: (result.full && result.full.mask) || loc.fullMask,
            firstCoreMask: (result.core && result.core.mask) || loc.coreMask,
            localPts: loc.pts,
            boxPose,
            localCoreMask: loc.coreMask,
            targetEngine: 'hybrid',
            sourceBase: loc.source + (extHasRichHull ? '+external-lead' : '+external-vlm'),
            extMode: 'sam_prompt',
            forceSamOnBridge: true
          });
        }
      } else if (loc) {
        const extErr = (ext && !ext.ok && ext.error) ? ext.error : (ext && ext.ok && !ext.aircraftBox ? 'no_aircraft_box' : 'external_failed');
        result = formatResult(Object.assign({}, metaCommon, {
          engine: 'local',
          source: loc.source + ':ext-fallback',
          extUsed: false,
          extError: extErr,
          points: loc.pts,
          aircraftBox: loc.box,
          localMask: loc.fullMask,
          localCoreMask: loc.coreMask,
          excludeBoxes: []
        }));
      } else if (ext && ext.ok && ext.aircraftBox) {
        // External rescued a missed local detection!
        let refinedPts = null;
        if (typeof d.refinePointsOnBox === 'function') {
          try {
            const rp = await d.refinePointsOnBox(inp, ext.aircraftBox);
            if (rp && rp.top && rp.bottom && rp.left && rp.right) refinedPts = rp;
          } catch {}
        }
        result = formatResult(Object.assign({}, metaCommon, {
          engine: refinedPts ? 'hybrid' : 'external',
          source: refinedPts ? 'external-box+local-pose' : 'external-vlm',
          extUsed: true,
          points: refinedPts,
          aircraftBox: ext.aircraftBox,
          external: ext,
          excludeBoxes: ext.excludeBoxes || []
        }));
      } else {
        const extErr = (ext && ext.error) || '';
        result = Object.assign({}, metaCommon, { ok: false, error: (locRaw && locRaw.error) || extErr || 'no_subject_detected', extError: extErr, engine: 'hybrid' });
      }
    } else {
      // mode === 'local'
      const locRaw = await callLocal();
      const loc = normalizeLocal(locRaw);
      if (loc) {
        result = formatResult(Object.assign({}, metaCommon, {
          engine: 'local',
          source: loc.source,
          extUsed: false,
          points: loc.pts,
          aircraftBox: loc.box,
          localMask: loc.fullMask,
          localCoreMask: loc.coreMask,
          excludeBoxes: []
        }));
      } else {
        result = Object.assign({}, metaCommon, { ok: false, error: (locRaw && locRaw.error) || 'no_subject_detected', engine: 'local' });
      }
    }

    if (result.ok && !result.extError && cacheKey) setCached(cacheKey, result);
    return result;
  }

  return { detectSubject, clearCache, hashImageKey, boxFromPoints, pointsFromBox, unionBoxes };
}

module.exports = {
  createSubjectService,
  hashImageKey,
  normBox,
  boxFromPoints,
  pointsFromBox,
  unionBoxes
};
