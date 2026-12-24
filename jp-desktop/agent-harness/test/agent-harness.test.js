'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runVerifierLoop, runCoarseSegment, runPromptSegment, runExternalDust, createSubjectService, contourRefiner, samVerify } = require('../index');

test('verifier-loop: hard-caps rounds <= 3 and repairs failed spots via candidate rotation', async () => {
  const plan = {
    spots: [
      {
        id: 'sp_1',
        enabled: true,
        target: { feather: 0.5 },
        source: { cx: 0.1, cy: 0.1, score: 0.7, candidates: [{ cx: 0.1, cy: 0.1, score: 0.7 }, { cx: 0.2, cy: 0.2, score: 0.92 }] },
        verify: { passed: false }
      },
      {
        id: 'sp_2',
        enabled: true,
        target: { feather: 0.6 },
        source: { cx: 0.4, cy: 0.4, score: 0.9, candidates: [] },
        verify: { passed: true }
      }
    ]
  };
  const res = await runVerifierLoop(plan, { maxRounds: 99, mode: 'math_only' });
  assert.ok(res.roundsRun <= 3);
  assert.equal(res.passedCount, 2);
  assert.equal(res.failedCount, 0);
  assert.equal(plan.spots[0].source.cx, 0.2);
});

test('agent-harness: coarse segment and external dust normalize outputs safely', async () => {
  const fakeRouter = {
    invokeForCapability: async (cap) => {
      if (cap === 'subject') {
        return { ok: true, json: { aircraftBox: { x: 0.2, y: 0.4, w: 0.6, h: 0.2 }, excludeBoxes: [] } };
      }
      return { ok: true, json: { tiles: [{ tileId: 'T1', spots: [{ cx: 0.5, cy: 0.2, r: 0.02, score: 0.91, kind: 'foreign_speck' }] }] } };
    }
  };
  const img = { data: new Uint8ClampedArray(64 * 64 * 4).fill(200), width: 64, height: 64 };
  const segRes = await runCoarseSegment(fakeRouter, img, {});
  assert.equal(segRes.ok, true);
  assert.equal(segRes.aircraftBox.w, 0.6);

  const dustRes = await runExternalDust(fakeRouter, { strategy: 'full', deliveryMode: 'multi_image', inputView: 'dual_orig_eq', tiling: {} }, img, img, null, {});
  assert.equal(dustRes.ok, true);
  assert.equal(dustRes.spots.length, 1);
  assert.equal(dustRes.spots[0].kind, 'foreign_speck');
});

test('subject-service: unified result, hybrid union + rescue, external fallback, and LRU cache', async () => {
  let localCalls = 0;
  let extCalls = 0;
  const fakeRouter = (mode) => ({ getConfig: () => ({ capabilities: { subject: { mode, providerId: 'p1' } } }) });
  const img = { imageKey: 'abc123', pngBuffer: Buffer.from([1, 2, 3]) };

  // 1) Hybrid unions full aircraftBox + preserves local points + carries excludeBoxes + caches
  const svcHybrid = createSubjectService({
    getAiRouter: () => fakeRouter('hybrid'),
    runLocal: async () => {
      localCalls++;
      return {
        ok: true,
        engine: 'onnx-rmbg+pose-refiner',
        top: { x: 0.5, y: 0.4 },
        bottom: { x: 0.5, y: 0.6 },
        left: { x: 0.2, y: 0.5 },
        right: { x: 0.8, y: 0.5 },
        aircraftBox: { x: 0.18, y: 0.30, w: 0.64, h: 0.32 }
      };
    },
    runExternal: async () => {
      extCalls++;
      return {
        ok: true,
        aircraftBox: { x: 0.15, y: 0.28, w: 0.70, h: 0.36 },
        excludeBoxes: [{ x: 0, y: 0.8, w: 1, h: 0.2, label: 'ground' }]
      };
    }
  });
  const r1 = await svcHybrid.detectSubject(img);
  assert.equal(r1.ok, true);
  assert.equal(r1.engine, 'hybrid');
  assert.equal(r1.points.top.y, 0.4); // local pose preserved
  assert.equal(r1.aircraftBox.x, 0.15); // union includes wider external box
  assert.equal(r1.excludeBoxes.length, 1);
  assert.ok(r1.extRaw && r1.extRaw.aircraftBox.x === 0.15);
  const r1Cached = await svcHybrid.detectSubject(img);
  assert.equal(r1Cached.cached, true);
  assert.equal(localCalls, 1);
  assert.equal(extCalls, 1);

  // 2) External failure falls back cleanly to local
  const svcExtFallback = createSubjectService({
    getAiRouter: () => fakeRouter('external'),
    runLocal: async () => ({
      ok: true,
      engine: 'onnx-local',
      top: { x: 0.5, y: 0.4 }, bottom: { x: 0.5, y: 0.6 },
      left: { x: 0.25, y: 0.5 }, right: { x: 0.75, y: 0.5 }
    }),
    runExternal: async () => ({ ok: false, error: 'timeout' })
  });
  const r2 = await svcExtFallback.detectSubject({ imageKey: 'xyz789', pngBuffer: Buffer.from([4]) });
  assert.equal(r2.ok, true);
  assert.equal(r2.engine, 'local');
  assert.equal(r2.source, 'onnx-local:fallback');
  assert.equal(r2.extUsed, false);
  assert.equal(r2.extError, 'timeout');
  assert.ok(r2.aircraftBox);

  // 3) Hybrid rescues missed local detection using refinePointsOnBox
  const svcRescue = createSubjectService({
    getAiRouter: () => fakeRouter('hybrid'),
    runLocal: async () => ({ ok: false, error: 'no foreground subject' }),
    runExternal: async () => ({ ok: true, aircraftBox: { x: 0.2, y: 0.3, w: 0.5, h: 0.3 }, excludeBoxes: [] }),
    refinePointsOnBox: async () => ({
      top: { x: 0.45, y: 0.35 }, bottom: { x: 0.45, y: 0.55 },
      left: { x: 0.22, y: 0.45 }, right: { x: 0.68, y: 0.45 }
    })
  });
  const r3 = await svcRescue.detectSubject({ imageKey: 'rescue1', pngBuffer: Buffer.from([5]) });
  assert.equal(r3.ok, true);
  assert.equal(r3.engine, 'hybrid');
  assert.equal(r3.source, 'external-box+local-pose');
  assert.equal(r3.points.top.y, 0.35);   // top/bottom from core/pose
  assert.equal(r3.points.bottom.y, 0.55);
  assert.equal(r3.points.left.x, 0.2);    // left/right from full contour/box in online AI mode
  assert.equal(r3.points.right.x, 0.7);
});

test('contour-refiner: bit-mask roundtrip, dual contours, excludeParts carving, IoU & core-ratio sanity checks', () => {
  const W = 80, H = 60;
  // Build synthetic aircraft mask: horizontal fuselage (x=12..68, y=26..36) + tall vertical tail (x=14..22, y=10..26)
  const full = new Uint8Array(W * H);
  const core = new Uint8Array(W * H);
  for (let y = 26; y <= 36; y++) {
    for (let x = 12; x <= 68; x++) {
      full[y * W + x] = 1;
      core[y * W + x] = 1;
    }
  }
  for (let y = 10; y < 26; y++) {
    for (let x = 14; x <= 22; x++) full[y * W + x] = 1;
  }
  const fullMask = contourRefiner.encodeBitMask(full, W, H);
  const coreMask = contourRefiner.encodeBitMask(core, W, H);
  const decoded = contourRefiner.decodeBitMask(fullMask);
  assert.equal(decoded.w, W);
  assert.equal(decoded.h, H);
  assert.equal(decoded.data[12 * W + 16], 1);
  assert.equal(decoded.data[5 * W + 5], 0);

  // Rasterize to float mask for segmenter.subjectAlpha
  const fMask = contourRefiner.rasterizeBitMaskToFloat(fullMask, 160, 120);
  assert.equal(fMask.length, 160 * 120);
  assert.equal(fMask[24 * 160 + 32], 1);
  assert.equal(fMask[4 * 160 + 4], 0);

  // 1) Hybrid with matching aircraftBox + external coreBox (intentionally oversized into sky!) + tail excludePart
  //    AND intentionally wrong localPoints (right edge stuck on tailplane tip 0.95) -> must adopt refined coreContour extremes!
  const res = contourRefiner.refineContours({
    localMask: fullMask,
    localCoreMask: coreMask,
    localPoints: {
      top: { x: 0.5, y: 0.16 }, bottom: { x: 0.5, y: 0.62 },
      left: { x: 0.10, y: 0.50 }, right: { x: 0.95, y: 0.50 }
    },
    external: {
      ok: true,
      aircraftBox: { x: 0.14, y: 0.16, w: 0.72, h: 0.46 },
      coreBox: { x: 0.05, y: 0.40, w: 0.90, h: 0.25 }, // intentionally spills past fuselage into sky
      excludeParts: [{ x: 0.15, y: 0.15, w: 0.14, h: 0.28, part: 'tail' }],
      excludeBoxes: [{ x: 0, y: 0.9, w: 1, h: 0.1, label: 'ground' }]
    }
  });
  assert.equal(res.qc.conflict, false);
  assert.equal(res.qc.corrected, true);
  assert.equal(res.qc.usedExternalCore, true);
  assert.equal(res.qc.hasPixelMask, true);
  assert.ok(res.full.contour.length >= 4);
  assert.ok(res.core.contour.length >= 4);
  assert.ok(res.core.points.left.x >= 0.14); // clipped strictly to fullMask (not 0.10)!
  assert.ok(res.core.points.right.x <= 0.88); // refined (not stale 0.95)!
  assert.ok(res.core.points.top.y >= 0.40); // tail excluded from core!
  assert.equal(res.excludeBoxes.length, 1);

  // 2) IoU conflict (< 0.35) ignores bogus external box & exclusions
  const conflict = contourRefiner.refineContours({
    localMask: fullMask,
    localCoreMask: coreMask,
    external: {
      ok: true,
      aircraftBox: { x: 0.0, y: 0.0, w: 0.1, h: 0.1 },
      excludeBoxes: [{ x: 0, y: 0, w: 1, h: 1, label: 'bad' }]
    }
  });
  assert.equal(conflict.qc.conflict, true);
  assert.ok(conflict.full.contour.length >= 4);

  // 3) Core ratio sanity fallback (< 0.15) reverts to local coreMask
  const badRatio = contourRefiner.refineContours({
    localMask: fullMask,
    localCoreMask: coreMask,
    external: {
      ok: true,
      aircraftBox: { x: 0.14, y: 0.16, w: 0.72, h: 0.46 },
      coreBox: { x: 0.40, y: 0.45, w: 0.03, h: 0.05 } // way too tiny!
    }
  });
  assert.equal(badRatio.qc.coreFallback, true);
  assert.ok(badRatio.qc.coreRatio > 0.15);

  // 4) Parked aircraft in front of terminal building + ground: excludeBoxes must NEVER erase fullMask/core!
  const parked = contourRefiner.refineContours({
    localMask: fullMask,
    localCoreMask: coreMask,
    external: {
      ok: true,
      aircraftBox: { x: 0.14, y: 0.16, w: 0.72, h: 0.46 },
      coreBox: { x: 0.15, y: 0.43, w: 0.70, h: 0.19 },
      excludeParts: [{ x: 0.15, y: 0.43, w: 0.60, h: 0.19, part: 'wing' }], // overlapping >35% must be ignored
      excludeBoxes: [
        { x: 0.0, y: 0.17, w: 0.78, h: 0.32, label: 'building' },
        { x: 0.0, y: 0.49, w: 1.0, h: 0.51, label: 'ground' }
      ]
    }
  });
  assert.equal(parked.qc.conflict, false);
  assert.equal(parked.qc.usedExternalCore, true);
  assert.ok(parked.core.points.left.x < 0.25); // nose NOT erased by building behind it!
  assert.ok(parked.core.points.right.x > 0.75);
  assert.equal(parked.excludeBoxes.length, 2); // still preserved for dust module!

  // 5) Stray speck above main fuselage must never hijack traceOuterContour
  const noisy = new Uint8Array(W * H);
  for (let y = 26; y <= 36; y++) for (let x = 12; x <= 68; x++) noisy[y * W + x] = 1;
  noisy[20 * W + 40] = 1; noisy[20 * W + 41] = 1; // 2-px stray speck above fuselage
  const traced = contourRefiner.traceOuterContour(noisy, W, H);
  const extPts = contourRefiner.extremePointsFromContour(traced);
  assert.ok(extPts.right.x - extPts.left.x > 0.6);
});

test('sam_hybrid: single-call dual-decoder MobileSAM (full + core) + fallback', async () => {
  const W = 64, H = 48;
  const samBin = new Uint8Array(W * H);
  const coreBin = new Uint8Array(W * H);
  for (let y = 14; y <= 34; y++) for (let x = 8; x <= 56; x++) samBin[y * W + x] = 1;
  for (let y = 20; y <= 28; y++) for (let x = 8; x <= 56; x++) coreBin[y * W + x] = 1;
  const samMask = contourRefiner.encodeBitMask(samBin, W, H);
  const samCoreMask = contourRefiner.encodeBitMask(coreBin, W, H);

  let aiCalls = 0;
  const fakeRouter = {
    getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
    invokeForCapability: async () => {
      aiCalls++;
      return {
        ok: true,
        json: {
          aircraftBox: { x: 0.1, y: 0.25, w: 0.8, h: 0.5 },
          coreBox: { x: 0.12, y: 0.38, w: 0.76, h: 0.24 },
          posPoints: [{ x: 0.5, y: 0.5 }, { x: 0.3, y: 0.48 }],
          negPoints: [{ x: 0.5, y: 0.1 }],
          corePosPoints: [{ x: 0.3, y: 0.5 }, { x: 0.6, y: 0.5 }],
          coreNegPoints: [{ x: 0.8, y: 0.3 }, { x: 0.35, y: 0.7 }],
          excludeBoxes: [{ x: 0, y: 0.8, w: 1, h: 0.2, label: 'ground' }]
        }
      };
    }
  };

  // runPromptSegment parses both full & core prompt points cleanly in 1 call
  const img = { data: new Uint8ClampedArray(32 * 32 * 4).fill(180), width: 32, height: 32 };
  const pr = await runPromptSegment(fakeRouter, img, {});
  assert.equal(pr.ok, true);
  assert.equal(pr.mode, 'sam_prompt');
  assert.equal(pr.posPoints.length, 2);
  assert.equal(pr.negPoints.length, 1);
  assert.equal(pr.corePosPoints.length, 2);
  assert.equal(pr.coreNegPoints.length, 2);
  assert.equal(aiCalls, 1);

  // Full sam_hybrid flow uses BOTH fullMask and coreMask from a single AI call
  aiCalls = 0;
  let samCalledWith = null;
  const svc = createSubjectService({
    getAiRouter: () => fakeRouter,
    runLocal: async () => ({
      ok: true,
      engine: 'apple-vision',
      top: { x: 0.5, y: 0.35 }, bottom: { x: 0.5, y: 0.65 },
      left: { x: 0.15, y: 0.5 }, right: { x: 0.85, y: 0.5 }
    }),
    runSam: async (_inp, pRes) => {
      samCalledWith = pRes;
      return {
        ok: true,
        engine: 'coreml-mobile-sam',
        score: 0.96,
        coreScore: 0.89,
        aircraftBox: { x: 0.125, y: 0.29, w: 0.76, h: 0.44 },
        fullMask: samMask,
        coreMask: samCoreMask
      };
    }
  });
  const res = await svc.detectSubject({ imageKey: 'sam1', pngBuffer: Buffer.from([9, 9]) });
  assert.equal(aiCalls, 1); // strictly single external return!
  assert.equal(res.ok, true);
  assert.equal(res.engine, 'sam_hybrid');
  assert.equal(res.qc.samUsed, true);
  assert.equal(res.qc.samCoreUsed, true);
  assert.equal(res.qc.samIou, 0.96);
  assert.equal(res.qc.samCoreIou, 0.89);
  assert.ok(samCalledWith && samCalledWith.corePosPoints.length === 2 && samCalledWith.coreNegPoints.length === 2);
  assert.equal(res.extRaw.mode, 'sam_prompt');
  assert.equal(res.extRaw.corePosPoints.length, 2);
  assert.equal(res.extRaw.coreNegPoints.length, 2);
  assert.ok(res.full.contour.length >= 4);
  assert.ok(res.core.contour.length >= 4);
  assert.ok(res.core.points.bottom.y - res.core.points.top.y < 0.25); // tighter than full height!

  // Graceful fallback when SAM fails
  const svcNoSam = createSubjectService({
    getAiRouter: () => fakeRouter,
    runLocal: async () => ({
      ok: true, engine: 'apple-vision',
      top: { x: 0.5, y: 0.35 }, bottom: { x: 0.5, y: 0.65 },
      left: { x: 0.15, y: 0.5 }, right: { x: 0.85, y: 0.5 },
      fullMask: samMask
    }),
    runSam: async () => ({ ok: false, error: 'model missing' })
  });
  const fb = await svcNoSam.detectSubject({ imageKey: 'sam2', pngBuffer: Buffer.from([8]) });
  assert.equal(fb.ok, true);
  assert.equal(fb.engine, 'sam_hybrid');
  assert.equal(fb.qc.samUsed, false);
  assert.match(fb.extError, /model missing/);

  // Despike + padY=0: narrow winglet spike above coreBox & engine bump below coreBox must NOT hijack top/bottom
  const W2 = 100, H2 = 80;
  const fBin = new Uint8Array(W2 * H2);
  const cBin = new Uint8Array(W2 * H2);
  for (let y = 32; y <= 46; y++) for (let x = 10; x <= 90; x++) { fBin[y * W2 + x] = 1; cBin[y * W2 + x] = 1; }
  // Narrow 2px winglet peeking above fuselage crown (y=20..31)
  for (let y = 20; y < 32; y++) { fBin[y * W2 + 40] = 1; fBin[y * W2 + 41] = 1; cBin[y * W2 + 40] = 1; cBin[y * W2 + 41] = 1; }
  // Wide engine bump hanging below fuselage belly (y=47..56)
  for (let y = 47; y <= 56; y++) for (let x = 26; x <= 42; x++) { fBin[y * W2 + x] = 1; cBin[y * W2 + x] = 1; }
  const rf = contourRefiner.refineContours({
    localMask: contourRefiner.encodeBitMask(fBin, W2, H2),
    externalCoreMask: contourRefiner.encodeBitMask(cBin, W2, H2),
    external: {
      ok: true,
      aircraftBox: { x: 0.1, y: 0.25, w: 0.8, h: 0.45 },
      coreBox: { x: 0.1, y: 0.40, w: 0.8, h: 0.1875 }, // exact y=32..47 (0.40..0.5875)
      excludeBoxes: []
    }
  });
  assert.ok(rf.core.points.top.y >= 0.39, 'top should stay on crown, got ' + rf.core.points.top.y);
  assert.ok(rf.core.points.bottom.y <= 0.60, 'bottom should cut above engine, got ' + rf.core.points.bottom.y);

  // Split fuselage (e.g. Ethiopian 777 engine/wing cuts coreMask into front + rear halves):
  // BOTH halves must be kept so `right` still reaches the APU tailcone!
  const W3 = 120, H3 = 60;
  const f3 = new Uint8Array(W3 * H3);
  const c3 = new Uint8Array(W3 * H3);
  for (let y = 20; y <= 34; y++) {
    for (let x = 6; x <= 112; x++) f3[y * W3 + x] = 1;
    for (let x = 6; x <= 58; x++) c3[y * W3 + x] = 1;   // front half (larger)
    for (let x = 68; x <= 112; x++) c3[y * W3 + x] = 1; // rear half (smaller, detached behind engine!)
  }
  const splitRes = contourRefiner.refineContours({
    localMask: contourRefiner.encodeBitMask(f3, W3, H3),
    externalCoreMask: contourRefiner.encodeBitMask(c3, W3, H3),
    external: {
      ok: true,
      aircraftBox: { x: 0.04, y: 0.30, w: 0.90, h: 0.30 },
      coreBox: { x: 0.04, y: 0.32, w: 0.90, h: 0.28 },
      excludeBoxes: []
    }
  });
  assert.ok(splitRes.core.points.left.x < 0.08, 'front nose must be kept');
  assert.ok(splitRes.core.points.right.x > 0.90, 'rear tailcone must NOT be dropped when engine splits coreMask, got ' + splitRes.core.points.right.x);
});

test('online AI centering rule: top/bottom from core fuselage, left/right from full contour', async () => {
  const W = 120, H = 80;
  const fBin = new Uint8Array(W * H);
  const cBin = new Uint8Array(W * H);
  // Full aircraft spans x=6..114 (left nose / right stabilizer tip), y=12..68 (tail tip / gear)
  for (let y = 30; y <= 46; y++) {
    for (let x = 6; x <= 114; x++) fBin[y * W + x] = 1;
    // Core fuselage barrel spans x=18..90, y=30..46
    for (let x = 18; x <= 90; x++) cBin[y * W + x] = 1;
  }
  for (let y = 12; y < 30; y++) for (let x = 84; x <= 96; x++) fBin[y * W + x] = 1; // tall tail fin
  for (let y = 47; y <= 68; y++) for (let x = 44; x <= 54; x++) fBin[y * W + x] = 1; // landing gear

  const fullMask = contourRefiner.encodeBitMask(fBin, W, H);
  const coreMask = contourRefiner.encodeBitMask(cBin, W, H);
  const fakeRouter = {
    getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
    invokeForCapability: async () => ({
      ok: true,
      json: {
        aircraftBox: { x: 0.05, y: 0.15, w: 0.90, h: 0.70 },
        coreBox: { x: 0.15, y: 0.37, w: 0.60, h: 0.22 },
        posPoints: [{ x: 0.5, y: 0.48 }],
        negPoints: [],
        corePosPoints: [{ x: 0.5, y: 0.48 }],
        coreNegPoints: [],
        excludeBoxes: []
      }
    })
  };
  const svc = createSubjectService({
    getAiRouter: () => fakeRouter,
    runLocal: async () => ({
      ok: true, engine: 'apple-vision',
      top: { x: 0.5, y: 0.38 }, bottom: { x: 0.5, y: 0.58 },
      left: { x: 0.15, y: 0.48 }, right: { x: 0.75, y: 0.48 }
    }),
    runSam: async () => ({
      ok: true, engine: 'coreml-sam2.1-small', score: 0.95, coreScore: 0.91,
      aircraftBox: { x: 0.05, y: 0.15, w: 0.90, h: 0.70 },
      fullMask, coreMask
    })
  });
  const res = await svc.detectSubject({ imageKey: 'lr_full_tb_core', pngBuffer: Buffer.from([1, 2]) });
  assert.equal(res.ok, true);
  assert.equal(res.extUsed, true);
  // top/bottom strictly from CORE fuselage (~0.375 .. ~0.5875), NOT tail (0.15) or gear (0.85)
  assert.ok(res.top.y >= 0.35 && res.top.y <= 0.41, 'top should follow core crown, got ' + res.top.y);
  assert.ok(res.bottom.y >= 0.55 && res.bottom.y <= 0.62, 'bottom should follow core belly, got ' + res.bottom.y);
  // left/right strictly from FULL contour (~0.05 .. ~0.95), NOT tighter core (0.15 .. 0.75)
  assert.ok(res.left.x <= 0.07, 'left should follow full contour extreme, got ' + res.left.x);
  assert.ok(res.right.x >= 0.93, 'right should follow full contour extreme, got ' + res.right.x);
  // Local mode must remain untouched (all 4 points from local/core)
  const localSvc = createSubjectService({
    getAiRouter: () => ({ getConfig: () => ({ capabilities: { subject: { mode: 'local', providerId: '' } } }) }),
    runLocal: async () => ({
      ok: true, engine: 'apple-vision',
      top: { x: 0.5, y: 0.38 }, bottom: { x: 0.5, y: 0.58 },
      left: { x: 0.15, y: 0.48 }, right: { x: 0.75, y: 0.48 },
      fullMask, coreMask
    })
  });
  const locRes = await localSvc.detectSubject({ imageKey: 'lr_local', pngBuffer: Buffer.from([3, 4]) });
  assert.equal(locRes.extUsed, false);
  assert.equal(locRes.left.x, 0.15);
  assert.equal(locRes.right.x, 0.75);
});

test('sam-verify: multi-signal auto-gate, prompt merge cap, overlay render, and Mode 2/3 round-2 loop', async () => {
  // 1) Multi-signal auto-gate
  const cleanGate = samVerify.shouldTriggerSamVerify({
    samIou: 0.91,
    extBox: { x: 0.10, y: 0.20, w: 0.80, h: 0.45 },
    actualBox: { x: 0.11, y: 0.21, w: 0.78, h: 0.43 },
    excludeBoxes: [{ x: 0, y: 0.8, w: 1, h: 0.2, label: 'ground' }],
    qc: { coreRatio: 0.50, coreFallback: false }
  });
  assert.equal(cleanGate.trigger, false);

  const edgeGate = samVerify.shouldTriggerSamVerify({
    samIou: 0.90, // high IoU, yet missing left winglet (> 4% gap)!
    extBox: { x: 0.05, y: 0.20, w: 0.85, h: 0.45 },
    actualBox: { x: 0.12, y: 0.20, w: 0.78, h: 0.45 },
    excludeBoxes: [],
    qc: { coreRatio: 0.50 }
  });
  assert.equal(edgeGate.trigger, true);
  assert.ok(edgeGate.reasons.includes('edge_gap_left'));

  const overlapGate = samVerify.shouldTriggerSamVerify({
    samIou: 0.88,
    extBox: { x: 0.10, y: 0.20, w: 0.80, h: 0.45 },
    actualBox: { x: 0.10, y: 0.20, w: 0.80, h: 0.45 },
    excludeBoxes: [{ x: 0.10, y: 0.22, w: 0.40, h: 0.25, label: 'other_aircraft' }],
    qc: { coreRatio: 0.50 }
  });
  assert.equal(overlapGate.trigger, true);
  assert.ok(overlapGate.reasons.includes('other_aircraft_overlap'));

  // 2) mergeVerifyPrompts strictly enforces SAM 2.1 RangeDim(1..20) cap (<= 18 points/pass)
  const manyBase = {
    aircraftBox: { x: 0.1, y: 0.2, w: 0.8, h: 0.5 },
    posPoints: Array.from({ length: 10 }, (_, i) => [0.1 + i * 0.07, 0.5]),
    negPoints: Array.from({ length: 8 }, (_, i) => [0.1 + i * 0.08, 0.1]),
    corePosPoints: [[0.3, 0.5]],
    coreNegPoints: []
  };
  const merged = samVerify.mergeVerifyPrompts(manyBase, {
    missParts: [[0.03, 0.52], [0.96, 0.48]],
    extraParts: [[0.55, 0.30]],
    coreMiss: [],
    coreExtra: []
  });
  assert.ok(merged.prompt.posPoints.length + merged.prompt.negPoints.length <= 18);
  assert.equal(merged.addedPos, 2);
  assert.equal(merged.addedNeg, 1);

  // 3) Mode 3 (`sam_hybrid`): triggers round-2 on left edge gap, accepts repair
  const W = 80, H = 60;
  const f1 = new Uint8Array(W * H), f2 = new Uint8Array(W * H), c1 = new Uint8Array(W * H);
  for (let y = 20; y <= 38; y++) {
    for (let x = 14; x <= 68; x++) f1[y * W + x] = 1; // missing left winglet (x=6..13)
    for (let x = 6; x <= 68; x++) f2[y * W + x] = 1;  // repaired!
    for (let x = 14; x <= 60; x++) c1[y * W + x] = 1;
  }
  const m1 = contourRefiner.encodeBitMask(f1, W, H);
  const m2 = contourRefiner.encodeBitMask(f2, W, H);
  const mc = contourRefiner.encodeBitMask(c1, W, H);
  const rgba = { data: new Uint8ClampedArray(64 * 48 * 4).fill(180), width: 64, height: 48 };
  let samCallN = 0, verifyCallN = 0;
  const fakeRouter3 = {
    getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
    invokeForCapability: async () => ({
      ok: true,
      json: {
        aircraftBox: { x: 0.06, y: 0.32, w: 0.80, h: 0.34 },
        coreBox: { x: 0.16, y: 0.34, w: 0.60, h: 0.30 },
        posPoints: [{ x: 0.5, y: 0.48 }],
        negPoints: [],
        corePosPoints: [{ x: 0.45, y: 0.48 }],
        coreNegPoints: [],
        excludeBoxes: []
      }
    })
  };
  const svc3 = createSubjectService({
    getAiRouter: () => fakeRouter3,
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.35 }, bottom: { x: 0.5, y: 0.62 }, left: { x: 0.18, y: 0.48 }, right: { x: 0.85, y: 0.48 } }),
    runSam: async () => {
      samCallN++;
      return samCallN === 1
        ? { ok: true, engine: 'coreml-sam2.1-small', score: 0.90, coreScore: 0.90, aircraftBox: { x: 0.175, y: 0.33, w: 0.68, h: 0.32 }, fullMask: m1, coreMask: mc }
        : { ok: true, engine: 'coreml-sam2.1-small', score: 0.94, coreScore: 0.91, aircraftBox: { x: 0.075, y: 0.33, w: 0.78, h: 0.32 }, fullMask: m2, coreMask: mc };
    },
    runVerify: async (_router, overlayPng, ctx) => {
      verifyCallN++;
      assert.ok(Buffer.isBuffer(overlayPng) && overlayPng.length > 64);
      assert.ok(ctx.reasons.includes('edge_gap_left'));
      return { ok: true, verifiedOk: false, missParts: [[0.09, 0.48]], extraParts: [], coreMiss: [], coreExtra: [] };
    }
  });
  const r3 = await svc3.detectSubject({ imageKey: 'v3_ok', orig: rgba });
  assert.equal(verifyCallN, 1);
  assert.equal(samCallN, 2);
  assert.equal(r3.qc.verifyTriggered, true);
  assert.equal(r3.qc.verifyAccepted, true);
  assert.equal(r3.qc.verifyAddedPos, 1);
  assert.ok(r3.left.x < 0.10, 'repaired left winglet should be included, got ' + r3.left.x);

  // 4) Anti-regression gate rejects wild area jump (>35%)
  let samBadN = 0;
  const huge = new Uint8Array(W * H).fill(1);
  const mHuge = contourRefiner.encodeBitMask(huge, W, H);
  const svcBad = createSubjectService({
    getAiRouter: () => fakeRouter3,
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.35 }, bottom: { x: 0.5, y: 0.62 }, left: { x: 0.18, y: 0.48 }, right: { x: 0.85, y: 0.48 } }),
    runSam: async () => {
      samBadN++;
      return samBadN === 1
        ? { ok: true, engine: 'coreml-sam2.1-small', score: 0.90, coreScore: 0.90, aircraftBox: { x: 0.175, y: 0.33, w: 0.68, h: 0.32 }, fullMask: m1, coreMask: mc }
        : { ok: true, engine: 'coreml-sam2.1-small', score: 0.91, coreScore: 0.90, aircraftBox: { x: 0, y: 0, w: 1, h: 1 }, fullMask: mHuge, coreMask: mc };
    },
    runVerify: async () => ({ ok: true, verifiedOk: false, missParts: [[0.09, 0.48]], extraParts: [], coreMiss: [], coreExtra: [] })
  });
  const rBad = await svcBad.detectSubject({ imageKey: 'v3_bad', orig: rgba });
  assert.equal(rBad.qc.verifyTriggered, true);
  assert.equal(rBad.qc.verifyAccepted, false);
  assert.equal(rBad.qc.verifyRejectReason, 'area_jump');
  assert.ok(rBad.left.x >= 0.16, 'must keep round-1 result when round-2 jumps wildly');

  // 5) Mode 2 (`hybrid`) borrows local SAM 2.1 when round-2 triggers & preserves aircraftHull
  let sam2Calls = 0;
  const svcHybrid2 = createSubjectService({
    getAiRouter: () => ({ getConfig: () => ({ capabilities: { subject: { mode: 'hybrid', providerId: 'p1' } } }) }),
    runLocal: async () => ({
      ok: true, engine: 'apple-vision',
      top: { x: 0.5, y: 0.33 }, bottom: { x: 0.5, y: 0.63 },
      left: { x: 0.18, y: 0.48 }, right: { x: 0.85, y: 0.48 },
      aircraftBox: { x: 0.175, y: 0.33, w: 0.68, h: 0.32 },
      fullMask: m1, coreMask: mc
    }),
    runExternal: async () => ({
      ok: true,
      aircraftBox: { x: 0.06, y: 0.32, w: 0.80, h: 0.34 },
      aircraftHull: [[0.06, 0.48], [0.5, 0.32], [0.86, 0.48], [0.5, 0.66]],
      excludeBoxes: []
    }),
    runSam: async () => {
      sam2Calls++;
      return { ok: true, engine: 'coreml-sam2.1-small', score: 0.93, coreScore: 0.90, aircraftBox: { x: 0.075, y: 0.33, w: 0.78, h: 0.32 }, fullMask: m2, coreMask: mc };
    },
    runVerify: async () => ({ ok: true, verifiedOk: false, missParts: [[0.08, 0.48]], extraParts: [], coreMiss: [], coreExtra: [] })
  });
  const rH2 = await svcHybrid2.detectSubject({ imageKey: 'h2_verify', orig: rgba });
  assert.equal(rH2.engine, 'hybrid');
  assert.equal(sam2Calls, 1);
  assert.equal(rH2.qc.verifyTriggered, true);
  assert.equal(rH2.qc.verifyAccepted, true);
  assert.ok(rH2.left.x < 0.10, 'hybrid borrowed SAM2 should recover left winglet');
  assert.equal(rH2.extRaw.aircraftHull.length, 4);

  // 6) coreHullRescue: when SAM coreMask bites a big notch out of the fuselage barrel
  //    (e.g. pitched C909 crossing wing/engine), contour-refiner restores clean `coreHull ∩ fullBin`
  const fFull = new Uint8Array(W * H);
  const cBitten = new Uint8Array(W * H);
  for (let y = 18; y <= 40; y++) {
    for (let x = 10; x <= 70; x++) fFull[y * W + x] = 1;
    for (let x = 10; x <= 42; x++) cBitten[y * W + x] = 1; // bitten right half missing!
  }
  for (let y = 4; y < 18; y++) for (let x = 56; x <= 68; x++) fFull[y * W + x] = 1; // vertical tail
  for (let y = 41; y <= 54; y++) for (let x = 30; x <= 44; x++) fFull[y * W + x] = 1; // landing gear
  const rescueCore = contourRefiner.refineContours({
    localMask: contourRefiner.encodeBitMask(fFull, W, H),
    externalCoreMask: contourRefiner.encodeBitMask(cBitten, W, H),
    external: {
      ok: true,
      aircraftBox: { x: 0.10, y: 0.25, w: 0.80, h: 0.45 },
      coreBox: { x: 0.12, y: 0.30, w: 0.76, h: 0.38 },
      coreHull: [[0.125, 0.30], [0.50, 0.30], [0.875, 0.30], [0.875, 0.68], [0.50, 0.68], [0.125, 0.68]],
      excludeBoxes: []
    }
  });
  assert.equal(rescueCore.qc.coreSource, 'core_hull_clip');
  assert.equal(rescueCore.qc.coreHullRescue, true);
  assert.ok(rescueCore.core.points.right.x > 0.82, 'rescued core must reach rear tailcone, got ' + rescueCore.core.points.right.x);

  // 7) External-lead Mode 2 (`externalLead=true`): local mask misses the right horizontal stabilizer tip
  //    AND bites the core — external polygon MUST LEAD and keep the full tip + clean barrel after narrow-band GF!
  const W4 = 120, H4 = 80;
  const localTrunc = new Uint8Array(W4 * H4);
  for (let y = 26; y <= 50; y++) for (let x = 14; x <= 90; x++) localTrunc[y * W4 + x] = 1; // misses right tip 91..108!
  const guide = { data: new Uint8ClampedArray(W4 * H4 * 4), width: W4, height: H4 };
  for (let y = 0; y < H4; y++) {
    for (let x = 0; x < W4; x++) {
      const i = (y * W4 + x) * 4;
      const inAc = (y >= 26 && y <= 50 && x >= 14 && x <= 108);
      const val = inAc ? 240 : 60; // sharp aircraft vs sky luminance contrast
      guide.data[i] = val; guide.data[i + 1] = val; guide.data[i + 2] = val; guide.data[i + 3] = 255;
    }
  }
  const leadRes = contourRefiner.refineContours({
    localMask: contourRefiner.encodeBitMask(localTrunc, W4, H4),
    externalLead: true,
    guideRgba: guide,
    external: {
      ok: true,
      aircraftBox: { x: 0.11, y: 0.31, w: 0.80, h: 0.33 },
      aircraftHull: [
        [0.115, 0.32], [0.50, 0.32], [0.90, 0.32],
        [0.90, 0.63], [0.50, 0.63], [0.115, 0.63]
      ],
      coreBox: { x: 0.12, y: 0.36, w: 0.66, h: 0.22 },
      coreHull: [
        [0.12, 0.36], [0.45, 0.36], [0.78, 0.36],
        [0.78, 0.58], [0.45, 0.58], [0.12, 0.58]
      ],
      excludeBoxes: []
    }
  });
  assert.equal(leadRes.qc.externalLead, true);
  assert.ok(leadRes.full.points.right.x > 0.88, 'external-lead MUST keep right stabilizer tip dropped by local mask, got ' + leadRes.full.points.right.x);
  assert.ok(leadRes.core.points.right.x > 0.75, 'external-lead core must follow clean external coreHull');
});

test('centerPoints Plan A: ±2% fusion in hybrid/sam_hybrid, direct adopt in external, round-1 SAM seeding', async () => {
  const W = 100, H = 80;
  const fBin = new Uint8Array(W * H), cBin = new Uint8Array(W * H);
  // full contour spans x=12..82 (0.12..0.82), core spans y=30..48 (0.375..0.60)
  for (let y = 30; y <= 48; y++) for (let x = 12; x <= 82; x++) { fBin[y * W + x] = 1; cBin[y * W + x] = 1; }
  for (let y = 12; y < 30; y++) for (let x = 68; x <= 78; x++) fBin[y * W + x] = 1;
  const fm = contourRefiner.encodeBitMask(fBin, W, H);
  const cm = contourRefiner.encodeBitMask(cBin, W, H);

  // 1) sam_hybrid: right drifts >2% (AI=0.90 vs contour=0.825 -> override right!), top/bottom/left within ±2% (keep contour!)
  let seededPos = null;
  const svcSam = createSubjectService({
    getAiRouter: () => ({
      getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
      invokeForCapability: async () => ({
        ok: true,
        json: {
          aircraftBox: { x: 0.11, y: 0.15, w: 0.80, h: 0.47 },
          coreBox: { x: 0.12, y: 0.37, w: 0.70, h: 0.24 },
          posPoints: [{ x: 0.5, y: 0.48 }],
          negPoints: [],
          corePosPoints: [{ x: 0.5, y: 0.48 }],
          coreNegPoints: [],
          centerPoints: {
            top: { x: 0.45, y: 0.38 },     // within 2% of ~0.381 -> keep contour
            bottom: { x: 0.45, y: 0.60 },  // within 2% of ~0.606 -> keep contour
            left: { x: 0.13, y: 0.48 },    // within 2% of ~0.125 -> keep contour
            right: { x: 0.90, y: 0.48 }    // > 2% from ~0.825 -> override to AI 0.90!
          },
          excludeBoxes: []
        }
      })
    }),
    enableVerify: false,
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.38 }, bottom: { x: 0.5, y: 0.60 }, left: { x: 0.125, y: 0.48 }, right: { x: 0.825, y: 0.48 } }),
    runSam: async (_inp, p) => {
      seededPos = p.posPoints;
      return { ok: true, engine: 'coreml-sam2.1-small', score: 0.94, coreScore: 0.92, aircraftBox: { x: 0.12, y: 0.15, w: 0.71, h: 0.46 }, fullMask: fm, coreMask: cm };
    }
  });
  const rs = await svcSam.detectSubject({ imageKey: 'cp_sam', pngBuffer: Buffer.from([1, 2, 3]) });
  assert.equal(rs.qc.centerSource, 'fused_override');
  assert.deepEqual(rs.qc.centerOverrides, ['right']);
  assert.equal(rs.right.x, 0.9);
  assert.ok(rs.left.x < 0.13, 'left should keep contour extreme within 2%');
  assert.ok(seededPos.some((q) => Math.abs(q[0] - 0.90) < 0.001), 'SAM round-1 should be seeded with centerPoints.right');

  // 2) external Mode 4: directly adopts AI centerPoints
  const svcExt = createSubjectService({
    getAiRouter: () => ({
      getConfig: () => ({ capabilities: { subject: { mode: 'external', providerId: 'p1' } } })
    }),
    runExternal: async () => ({
      ok: true,
      aircraftBox: { x: 0.10, y: 0.20, w: 0.80, h: 0.50 },
      centerPoints: {
        top: { x: 0.40, y: 0.36 }, bottom: { x: 0.60, y: 0.58 },
        left: { x: 0.09, y: 0.45 }, right: { x: 0.91, y: 0.44 }
      },
      excludeBoxes: []
    })
  });
  const re = await svcExt.detectSubject({ imageKey: 'cp_ext', pngBuffer: Buffer.from([4, 5]) });
  assert.equal(re.qc.centerSource, 'external_direct');
  assert.equal(re.top.y, 0.36);
  assert.equal(re.right.x, 0.91);

  // 3) Directional guard: AI centerPoints must NEVER shrink left/right inward or pull top/bottom onto tail fin
  const svcGuard = createSubjectService({
    getAiRouter: () => ({
      getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
      invokeForCapability: async () => ({
        ok: true,
        json: {
          aircraftBox: { x: 0.11, y: 0.15, w: 0.72, h: 0.47 },
          coreBox: { x: 0.12, y: 0.37, w: 0.70, h: 0.24 },
          posPoints: [{ x: 0.5, y: 0.48 }],
          negPoints: [],
          corePosPoints: [{ x: 0.5, y: 0.48 }],
          coreNegPoints: [],
          centerPoints: {
            top: { x: 0.73, y: 0.16 },     // jumped up onto vertical tail fin -> MUST be ignored!
            bottom: { x: 0.45, y: 0.80 },  // jumped down onto ground -> MUST be ignored!
            left: { x: 0.25, y: 0.48 },    // pulled inward from 0.125 -> MUST be ignored!
            right: { x: 0.70, y: 0.48 }    // pulled inward from 0.825 -> MUST be ignored!
          },
          excludeBoxes: []
        }
      })
    }),
    enableVerify: false,
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.38 }, bottom: { x: 0.5, y: 0.60 }, left: { x: 0.125, y: 0.48 }, right: { x: 0.825, y: 0.48 } }),
    runSam: async () => ({ ok: true, engine: 'coreml-sam2.1-small', score: 0.94, coreScore: 0.92, aircraftBox: { x: 0.12, y: 0.15, w: 0.71, h: 0.46 }, fullMask: fm, coreMask: cm })
  });
  const rg = await svcGuard.detectSubject({ imageKey: 'cp_guard', pngBuffer: Buffer.from([7, 8]) });
  assert.equal(rg.qc.centerSource, 'contour_verified');
  assert.ok(rg.left.x < 0.14, 'left must not shrink inward, got ' + rg.left.x);
  assert.ok(rg.right.x > 0.80, 'right must not shrink inward, got ' + rg.right.x);
  assert.ok(rg.top.y > 0.35, 'top must not jump onto tail fin, got ' + rg.top.y);
  assert.ok(rg.bottom.y < 0.63, 'bottom must not jump onto ground, got ' + rg.bottom.y);
});

test('core over-cut 3-stage pipeline: normal snap, halo/end-gap gate, fixedCoreHull fast-path, and anti-regression', async () => {
  // Build synthetic side-profile jet on 200x120 mask (tapered nose/tailcone capsule + vertical tail + gear):
  //   Fuselage barrel: x=20..176 (0.10..0.88), y=46..74 (0.383..0.617), tapered at nose (x<38) and tailcone (x>158)
  //   Vertical tail:   x=144..172 (0.72..0.86), y=14..45 (0.117..0.375)
  //   Landing gear:    x=88..112 (0.44..0.56), y=75..98 (0.625..0.817)
  const W = 200, H = 120;
  const fullBin = new Uint8Array(W * H);
  for (let y = 46; y <= 74; y++) {
    for (let x = 20; x <= 176; x++) {
      let halfH = 14;
      if (x < 38) halfH = 14 * Math.sqrt(Math.max(0, 1 - Math.pow((38 - x) / 18, 2)));
      else if (x > 158) halfH = 14 * Math.sqrt(Math.max(0, 1 - Math.pow((x - 158) / 18, 2)));
      if (Math.abs(y - 60) <= halfH) fullBin[y * W + x] = 1;
    }
  }
  for (let y = 14; y < 46; y++) for (let x = 144; x <= 172; x++) fullBin[y * W + x] = 1;
  for (let y = 75; y <= 98; y++) for (let x = 88; x <= 112; x++) fullBin[y * W + x] = 1;
  const fullMask = contourRefiner.encodeBitMask(fullBin, W, H);

  // Stage 1: slightly shrunk coreHull (~1.2% inside crown/belly/nose) snaps tightly onto fullBin skin,
  // while vertex at tail root (0.79, 0.39) does NOT bleed up into the vertical tail!
  const slightlyShrunkHull = [
    [0.112, 0.50], [0.20, 0.396], [0.55, 0.396], [0.79, 0.392],
    [0.868, 0.50], [0.78, 0.604], [0.50, 0.605], [0.20, 0.604]
  ];
  const snapRes = contourRefiner.refineContours({
    localMask: fullMask,
    external: {
      ok: true,
      aircraftBox: { x: 0.10, y: 0.11, w: 0.79, h: 0.71 },
      coreBox: { x: 0.11, y: 0.39, w: 0.76, h: 0.22 },
      coreHull: slightlyShrunkHull,
      coreNegPoints: [[0.79, 0.25], [0.50, 0.72]],
      excludeBoxes: []
    }
  });
  assert.equal(snapRes.qc.coreSnapped, true);
  assert.ok(snapRes.core.mask && snapRes.core.mask.b64, 'refineContours must export core.mask');
  assert.ok(snapRes.core.points.top.y <= 0.392, 'snapped crown should hug true skin ~0.383, got ' + snapRes.core.points.top.y);
  assert.ok(snapRes.core.points.top.y >= 0.375, 'snapped crown must NOT bleed up into vertical tail, got ' + snapRes.core.points.top.y);
  assert.ok(snapRes.qc.haloRatio < 0.45, 'clean snapped core must have low haloRatio, got ' + snapRes.qc.haloRatio);
  assert.ok(snapRes.qc.noseGap < 0.02 && snapRes.qc.tailGap < 0.02, 'clean core should have near-zero end gaps');

  // Stage 2: severely over-cut core (shrank > 3.5% inward on ALL sides + rear tailcone chopped off)
  const overcutHull = [
    [0.16, 0.50], [0.30, 0.43], [0.50, 0.43], [0.64, 0.43],
    [0.65, 0.50], [0.64, 0.57], [0.40, 0.57], [0.20, 0.57]
  ];
  const overcutRes = contourRefiner.refineContours({
    localMask: fullMask,
    external: {
      ok: true,
      aircraftBox: { x: 0.10, y: 0.11, w: 0.79, h: 0.71 },
      coreBox: { x: 0.16, y: 0.43, w: 0.49, h: 0.14 },
      coreHull: overcutHull,
      coreNegPoints: [[0.79, 0.25], [0.50, 0.72]],
      excludeBoxes: []
    }
  });
  assert.ok(overcutRes.qc.haloRatio > 0.58, 'shrunk core must yield high haloRatio, got ' + overcutRes.qc.haloRatio);
  assert.ok(overcutRes.qc.tailGap > 0.03, 'chopped rear tailcone must yield high tailGap, got ' + overcutRes.qc.tailGap);
  const gate = samVerify.shouldTriggerSamVerify({
    samIou: 0.94,
    extBox: { x: 0.10, y: 0.11, w: 0.79, h: 0.71 },
    actualBox: overcutRes.full.box,
    excludeBoxes: [],
    qc: overcutRes.qc
  });
  assert.equal(gate.trigger, true);
  assert.ok(gate.reasons.includes('core_halo_overcut'));
  assert.ok(gate.reasons.includes('core_end_gap'));

  // Stage 3a: Fast-path core-only VLM repair (`fixedCoreHull` with NO SAM re-run!)
  const rgba = { data: new Uint8ClampedArray(64 * 48 * 4).fill(180), width: 64, height: 48 };
  const repairedHull = [
    [0.10, 0.50], [0.25, 0.385], [0.55, 0.385], [0.78, 0.385],
    [0.88, 0.50], [0.78, 0.615], [0.50, 0.615], [0.25, 0.615]
  ];
  let samCalls = 0, verifyCalls = 0;
  const makeSvc = (verifyReply) => createSubjectService({
    getAiRouter: () => ({
      getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
      invokeForCapability: async () => ({
        ok: true,
        json: {
          aircraftBox: { x: 0.10, y: 0.11, w: 0.79, h: 0.71 },
          coreBox: { x: 0.16, y: 0.43, w: 0.49, h: 0.14 },
          coreHull: overcutHull.map(([x, y]) => ({ x, y })),
          posPoints: [{ x: 0.5, y: 0.5 }],
          negPoints: [],
          corePosPoints: [{ x: 0.4, y: 0.5 }],
          coreNegPoints: [{ x: 0.79, y: 0.25 }, { x: 0.50, y: 0.72 }],
          excludeBoxes: []
        }
      })
    }),
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.40 }, bottom: { x: 0.5, y: 0.60 }, left: { x: 0.11, y: 0.50 }, right: { x: 0.87, y: 0.50 } }),
    runSam: async () => {
      samCalls++;
      return { ok: true, engine: 'coreml-sam2.1-small', score: 0.95, aircraftBox: { x: 0.10, y: 0.11, w: 0.79, h: 0.71 }, fullMask };
    },
    runVerify: async (_router, overlayPng, ctx) => {
      verifyCalls++;
      assert.ok(Buffer.isBuffer(overlayPng) && overlayPng.length > 64);
      assert.ok(ctx.reasons.includes('core_halo_overcut'));
      return verifyReply;
    }
  });

  const svcFix = makeSvc({ ok: true, verifiedOk: false, missParts: [], extraParts: [], coreMiss: [], coreExtra: [], fixedCoreHull: repairedHull });
  const rFix = await svcFix.detectSubject({ imageKey: 'core_fastpath_ok', orig: rgba });
  assert.equal(verifyCalls, 1);
  assert.equal(samCalls, 1, 'core-only fixedCoreHull repair must NOT re-run SAM 2.1!');
  assert.equal(rFix.qc.verifyTriggered, true);
  assert.equal(rFix.qc.verifyAccepted, true);
  assert.equal(rFix.qc.verifyCoreFixed, true);
  assert.ok(rFix.top.y < 0.40, 'repaired core top should reach true crown, got ' + rFix.top.y);
  assert.ok(rFix.bottom.y > 0.60, 'repaired core bottom should reach true belly, got ' + rFix.bottom.y);

  // Stage 3b: Anti-regression gate rejects `fixedCoreHull` that swallows a `coreNegPoints` (vertical tail fin)
  const badHullSwallowingTail = [
    [0.10, 0.50], [0.25, 0.385], [0.72, 0.15], [0.86, 0.15],
    [0.88, 0.50], [0.78, 0.615], [0.50, 0.615], [0.25, 0.615]
  ];
  const svcReject = makeSvc({ ok: true, verifiedOk: false, missParts: [], extraParts: [], coreMiss: [], coreExtra: [], fixedCoreHull: badHullSwallowingTail });
  const rRej = await svcReject.detectSubject({ imageKey: 'core_fastpath_reject', orig: rgba });
  assert.equal(rRej.qc.verifyTriggered, true);
  assert.equal(rRej.qc.verifyAccepted, false);
  assert.equal(rRej.qc.verifyRejectReason, 'core_ate_neg_point');
});

test('coord-grid overlay, SAM anti-bite core heal, and box-cropped jp-pose fusion in hybrid/sam_hybrid (pure external untouched)', async () => {
  const { renderCoordGridPng } = require('../grid-overlay');
  const rgba = { data: new Uint8ClampedArray(160 * 100 * 4).fill(140), width: 160, height: 100 };
  const gridPng = renderCoordGridPng(rgba, 640);
  assert.ok(Buffer.isBuffer(gridPng) && gridPng.length > 100);
  assert.equal(gridPng[0], 0x89); // valid PNG magic

  // 1) Anti-bite protection: SAM fullBin chews a huge concave crater into the upper fuselage crown
  //    (Falcon 8X dark olive fuselage against dark trees -> hullBiteRatio > 0.12 -> coreBiteHealed=true)
  const W = 200, H = 120;
  const bittenFull = new Uint8Array(W * H);
  for (let y = 46; y <= 74; y++) {
    for (let x = 20; x <= 176; x++) {
      // Simulate SAM biting out upper fuselage y=46..58 across mid cabin x=65..140
      if (y <= 58 && x >= 65 && x <= 140) continue;
      bittenFull[y * W + x] = 1;
    }
  }
  for (let y = 16; y < 46; y++) for (let x = 148; x <= 170; x++) bittenFull[y * W + x] = 1;
  const fullMask = contourRefiner.encodeBitMask(bittenFull, W, H);
  const cleanCoreHull = [
    [0.10, 0.50], [0.20, 0.385], [0.55, 0.385], [0.80, 0.385],
    [0.88, 0.50], [0.78, 0.615], [0.50, 0.615], [0.20, 0.615]
  ];
  const healed = contourRefiner.refineContours({
    localMask: fullMask,
    external: {
      ok: true,
      aircraftBox: { x: 0.10, y: 0.13, w: 0.78, h: 0.49 },
      coreBox: { x: 0.10, y: 0.385, w: 0.78, h: 0.23 },
      coreHull: cleanCoreHull,
      coreNegPoints: [[0.80, 0.24]],
      excludeBoxes: []
    }
  });
  assert.ok(healed.qc.hullBiteRatio > 0.12, 'expected hullBiteRatio > 0.12, got ' + healed.qc.hullBiteRatio);
  assert.equal(healed.qc.coreBiteHealed, true);
  assert.ok(healed.core.points.top.y < 0.41, 'healed core top must restore bitten fuselage crown, got ' + healed.core.points.top.y);

  // 2) sam_hybrid: seeds upper-spine posPoints, drops inside-core negPoints, and fuses box-cropped jp-pose
  let capturedPrompt = null, poseCalls = 0;
  const svcSamPose = createSubjectService({
    getAiRouter: () => ({
      getConfig: () => ({ capabilities: { subject: { mode: 'sam_hybrid', providerId: 'p1' } } }),
      invokeForCapability: async () => ({
        ok: true,
        json: {
          pose: { heading: 'left', view: 'side' },
          aircraftBox: { x: 0.10, y: 0.13, w: 0.78, h: 0.49 },
          coreBox: { x: 0.10, y: 0.385, w: 0.78, h: 0.23 },
          coreHull: cleanCoreHull.map(([x, y]) => ({ x, y })),
          posPoints: [{ x: 0.12, y: 0.50 }, { x: 0.80, y: 0.20 }],
          negPoints: [{ x: 0.50, y: 0.50 }, { x: 0.40, y: 0.10 }], // (0.50,0.50) is inside coreHull -> must be stripped!
          corePosPoints: [{ x: 0.50, y: 0.50 }],
          coreNegPoints: [{ x: 0.80, y: 0.24 }],
          excludeBoxes: []
        }
      })
    }),
    enableVerify: false,
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.40 }, bottom: { x: 0.5, y: 0.60 }, left: { x: 0.10, y: 0.50 }, right: { x: 0.88, y: 0.50 } }),
    runSam: async (_inp, p) => {
      capturedPrompt = p;
      return { ok: true, engine: 'coreml-sam2.1-small', score: 0.92, aircraftBox: { x: 0.10, y: 0.13, w: 0.78, h: 0.49 }, fullMask };
    },
    refinePointsOnBox: async (_inp, box) => {
      poseCalls++;
      assert.ok(box && box.w > 0.7);
      // top=0.392 (inside coreEnv -> adopted!), bottom=0.610 (inside coreEnv -> adopted!)
      return { ok: true, conf: 0.88, top: { x: 0.48, y: 0.392 }, bottom: { x: 0.48, y: 0.610 }, left: { x: 0.11, y: 0.50 }, right: { x: 0.87, y: 0.50 } };
    }
  });
  const rSam = await svcSamPose.detectSubject({ imageKey: 'pose_sam', orig: rgba });
  assert.equal(poseCalls, 1);
  assert.equal(rSam.qc.poseBoxUsed, true);
  assert.equal(rSam.qc.poseBoxConf, 0.88);
  assert.equal(rSam.top.y, 0.392);
  assert.equal(rSam.bottom.y, 0.61);
  assert.equal(rSam.qc.gridUsed, true);
  assert.ok(capturedPrompt.posPoints.length >= 4, 'must auto-seed upper-spine posPoints from coreHull');
  assert.equal(capturedPrompt.negPoints.some((q) => Math.abs(q[0] - 0.5) < 0.01 && Math.abs(q[1] - 0.5) < 0.01), false, 'stray inside-core negPoint must be stripped');

  // 3) Tail-pulled jp-pose.top (like Falcon 8X y=0.25 vs coreEnv y0=0.385) MUST be rejected by coreEnv guard!
  const svcTailGuard = createSubjectService({
    getAiRouter: () => ({
      getConfig: () => ({ capabilities: { subject: { mode: 'hybrid', providerId: 'p1' } } })
    }),
    enableVerify: false,
    runLocal: async () => ({ ok: true, engine: 'apple-vision', top: { x: 0.5, y: 0.40 }, bottom: { x: 0.5, y: 0.60 }, left: { x: 0.10, y: 0.50 }, right: { x: 0.88, y: 0.50 }, fullMask }),
    runExternal: async () => ({
      ok: true,
      aircraftBox: { x: 0.10, y: 0.13, w: 0.78, h: 0.49 },
      aircraftHull: [[0.10, 0.50], [0.50, 0.38], [0.80, 0.14], [0.88, 0.50], [0.50, 0.62], [0.20, 0.61]],
      coreBox: { x: 0.10, y: 0.385, w: 0.78, h: 0.23 },
      coreHull: cleanCoreHull,
      excludeBoxes: []
    }),
    refinePointsOnBox: async () => ({
      ok: true, conf: 0.84,
      top: { x: 0.75, y: 0.25 },     // pulled up onto vertical tail -> MUST be ignored!
      bottom: { x: 0.50, y: 0.612 }, // clean fuselage belly -> MUST be adopted!
      left: { x: 0.11, y: 0.50 }, right: { x: 0.87, y: 0.50 }
    })
  });
  const rHyb = await svcTailGuard.detectSubject({ imageKey: 'pose_hyb_guard', orig: rgba });
  assert.equal(rHyb.qc.poseBoxUsed, true);
  assert.deepEqual(rHyb.qc.poseAxes, ['bottom']);
  assert.ok(rHyb.top.y > 0.36, 'tail-pulled jp-pose top must be rejected, got ' + rHyb.top.y);
  assert.equal(rHyb.bottom.y, 0.612);

  // 4) Pure external mode NEVER invokes refinePointsOnBox (remains pure external AI)
  let extPoseCalls = 0;
  const svcExtPure = createSubjectService({
    getAiRouter: () => ({ getConfig: () => ({ capabilities: { subject: { mode: 'external', providerId: 'p1' } } }) }),
    runExternal: async () => ({
      ok: true,
      aircraftBox: { x: 0.10, y: 0.20, w: 0.80, h: 0.45 },
      centerPoints: { top: { x: 0.5, y: 0.38 }, bottom: { x: 0.5, y: 0.60 }, left: { x: 0.10, y: 0.45 }, right: { x: 0.90, y: 0.45 } },
      excludeBoxes: []
    }),
    refinePointsOnBox: async () => { extPoseCalls++; return null; }
  });
  const rExt = await svcExtPure.detectSubject({ imageKey: 'pose_ext_pure', orig: rgba });
  assert.equal(extPoseCalls, 0);
  assert.equal(rExt.qc.poseBoxUsed, undefined);
});
