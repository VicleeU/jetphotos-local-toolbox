'use strict';

/**
 * agent-harness · index.js
 * Orchestrates the lightweight hybrid pipeline:
 *   coarse segment (optional) -> tiling (multi_image / contact_sheet, dual orig+eq)
 *   -> external dust + small-bird detection -> local refine & merge
 *   -> verifier loop (<= 3 rounds, in-memory only) -> Schema v1.0 RepairPlan.
 */

const tiler = require('../dust-engine/tiler');
const { runCoarseSegment } = require('./coarse-segment');
const { runPromptSegment } = require('./prompt-segment');
const { runVerifierLoop } = require('./verifier-loop');
const { createSubjectService } = require('./subject-service');
const contourRefiner = require('./contour-refiner');
const samVerify = require('./sam-verify');

const DUST_DETECT_SCHEMA = {
  type: 'object',
  properties: {
    tiles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          tileId: { type: 'string' },
          spots: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                cx: { type: 'number' },
                cy: { type: 'number' },
                r: { type: 'number' },
                score: { type: 'number' },
                kind: { type: 'string', enum: ['dust', 'foreign_speck'] }
              },
              required: ['cx', 'cy', 'score']
            }
          }
        },
        required: ['tileId', 'spots']
      }
    }
  },
  required: ['tiles']
};

function buildDustPrompt(dustCfg, batch) {
  const targets = (dustCfg && dustCfg.targets) || { dust: true, foreignSpeck: true };
  const want = [];
  if (targets.dust !== false) want.push('soft CMOS sensor dust spots ("dust")');
  if (targets.foreignSpeck !== false) want.push('tiny dark birds/bats/bugs specks in the sky ("foreign_speck")');
  const dualHint = batch.inputView === 'dual_orig_eq'
    ? 'Each image pairs the ORIGINAL sky on the left and the EQUALIZED dust-check view on the right (or matching ORIG and EQ sheets). Use EQ for faint dust blobs and ORIG for sharp tiny birds/specks.'
    : 'Images are equalized dust-check sky crops.';
  const ids = batch.tiles.map((t) => t.id).join(', ');
  return `Detect ONLY in open sky (ignore aircraft body, wings, antennas, clouds edge noise, and ground): ${want.join(' and ')}. ${dualHint} Active tile IDs: ${ids}. Return normalized 0..1 coordinates WITHIN each tile (cx, cy, radius r, score 0..1, kind). JSON format: {"tiles":[{"tileId":"T1","spots":[{"cx":0.5,"cy":0.4,"r":0.02,"score":0.9,"kind":"dust"}]}]}`;
}

async function runExternalDust(router, dustCfg, orig, eq, seg, opts) {
  const o = opts || {};
  const tiles = tiler.planTiles({ width: orig.width, height: orig.height }, {
    strategy: dustCfg.strategy,
    tiling: dustCfg.tiling,
    skyMask: seg && seg.skyMask,
    forbidden: seg && seg.forbidden,
    weakSpots: o.weakSpots || []
  });

  const packed = tiler.buildDeliveryBatches(orig, eq, tiles, {
    deliveryMode: dustCfg.deliveryMode,
    inputView: dustCfg.inputView,
    contactSheetMaxTiles: (dustCfg.tiling && dustCfg.tiling.contactSheetMaxTiles) || 4
  });

  const tileResults = [];
  for (const batch of packed.batches) {
    if (!batch.tiles.length) continue;
    const prompt = buildDustPrompt(dustCfg, batch);
    const res = await router.invokeForCapability('dust', {
      prompt,
      images: batch.images,
      jsonSchema: DUST_DETECT_SCHEMA,
      detail: 'high'
    }, {
      splitKey: o.splitKey,
      pipeline: { inputView: packed.inputView, strategy: dustCfg.strategy, deliveryMode: packed.deliveryMode }
    }, o.callOpts);

    if (!res.ok) return { ok: false, error: res.error || 'external_dust_failed', fallback: true, tiles };
    const returned = (res.json && Array.isArray(res.json.tiles)) ? res.json.tiles : [];
    const byId = new Map(returned.map((it) => [String(it.tileId || ''), it]));
    for (const tile of batch.tiles) {
      const hit = byId.get(tile.id);
      tileResults.push({ tileId: tile.id, rect: tile.rect, spots: (hit && Array.isArray(hit.spots)) ? hit.spots : [] });
    }
  }

  const merged = tiler.mergeTileDetections(tileResults, {
    width: orig.width,
    height: orig.height,
    forbidden: seg && seg.forbidden,
    mergeMethod: (dustCfg.tiling && dustCfg.tiling.mergeMethod) || 'nms_distance',
    mergeRadiusFactor: (dustCfg.tiling && dustCfg.tiling.mergeRadiusFactor) || 1.15,
    maxSpeckShortEdgePct: (dustCfg.targets && dustCfg.targets.maxSpeckShortEdgePct) || 2.5,
    targets: dustCfg.targets
  });

  return { ok: true, spots: merged, tileCount: tiles.length, activeTiles: tiles.filter((t) => !t.skipped).length };
}

module.exports = {
  runCoarseSegment,
  runPromptSegment,
  runExternalDust,
  runVerifierLoop,
  createSubjectService,
  contourRefiner,
  samVerify,
  DUST_DETECT_SCHEMA
};
