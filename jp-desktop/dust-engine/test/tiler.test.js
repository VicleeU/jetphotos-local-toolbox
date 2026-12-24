'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tiler = require('../tiler');

function makeRgba(w, h, r, g, b) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b; d[i * 4 + 3] = 255;
  }
  return { data: d, width: w, height: h };
}

test('tiler: planTiles covers all 5 strategies and skips non-sky in sky_adaptive', () => {
  const w = 600, h = 400;
  const sky = new Uint8Array(w * h);
  for (let y = 0; y < 240; y++) sky.fill(1, y * w, (y + 1) * w);

  assert.equal(tiler.planTiles({ width: w, height: h }, { strategy: 'full' }).length, 1);
  assert.equal(tiler.planTiles({ width: w, height: h }, { strategy: 'grid', gridRows: 2, gridCols: 3 }).length, 6);
  assert.ok(tiler.planTiles({ width: w, height: h }, { strategy: 'sliding', windowPx: 300, overlapPct: 20 }).length >= 4);

  const adaptive = tiler.planTiles({ width: w, height: h }, { strategy: 'sky_adaptive', gridRows: 3, gridCols: 3, skyMask: sky, minSkyRatio: 0.15 });
  assert.equal(adaptive.length, 9);
  assert.ok(adaptive.some((t) => t.skipped), 'bottom ground row should be skipped');

  const focus = tiler.planTiles({ width: w, height: h }, { strategy: 'focus_crop', focusCropPx: 160, weakSpots: [{ nx: 0.2, ny: 0.2, score: 0.9 }, { nx: 0.8, ny: 0.2, score: 0.8 }] });
  assert.equal(focus.length, 2);
});

test('tiler: buildDeliveryBatches supports multi_image dual pair and contact_sheet <=4 dual split', () => {
  const orig = makeRgba(200, 120, 80, 120, 180);
  const eq = makeRgba(200, 120, 120, 140, 160);
  const tiles = tiler.planTiles({ width: 200, height: 120 }, { strategy: 'grid', gridRows: 2, gridCols: 2, overlapPct: 10 });

  const multi = tiler.buildDeliveryBatches(orig, eq, tiles, { deliveryMode: 'multi_image', inputView: 'dual_orig_eq' });
  assert.equal(multi.batches.length, 1);
  assert.equal(multi.batches[0].images.length, 4);
  assert.deepEqual([...multi.batches[0].images[0].buffer.subarray(0, 4)], [137, 80, 78, 71]);

  const sheet = tiler.buildDeliveryBatches(orig, eq, tiles, { deliveryMode: 'contact_sheet', inputView: 'dual_orig_eq', contactSheetMaxTiles: 4 });
  assert.equal(sheet.batches.length, 1);
  assert.equal(sheet.batches[0].images.length, 2); // Separate ORIG + EQ sheets
});

test('tiler: mergeTileDetections deduplicates overlap, filters forbidden & oversized specks', () => {
  const w = 1000, h = 600;
  const forbidden = new Uint8Array(w * h);
  forbidden[500 * w + 500] = 1;

  const merged = tiler.mergeTileDetections([
    { rect: { x: 0, y: 0, w: 400, h: 400 }, spots: [
      { cx: 0.5, cy: 0.5, r: 0.02, score: 0.9, kind: 'dust' },         // (200, 200)
      { cx: 0.25, cy: 0.25, r: 0.015, score: 0.85, kind: 'foreign_speck' }, // (100, 100)
      { cx: 0.75, cy: 0.25, r: 0.15, score: 0.95, kind: 'foreign_speck' }   // too large -> dropped!
    ]},
    { rect: { x: 180, y: 0, w: 400, h: 400 }, spots: [
      { cx: 0.052, cy: 0.5, r: 0.02, score: 0.82, kind: 'dust' },       // near (200, 200) -> merged!
      { cx: 0.8, cy: 0.5, r: 0.02, score: 0.9, kind: 'dust' }
    ]},
    { rect: { x: 400, y: 400, w: 200, h: 200 }, spots: [
      { cx: 0.5, cy: 0.5, r: 0.02, score: 0.99, kind: 'dust' }          // (500, 500) forbidden -> dropped!
    ]}
  ], { width: w, height: h, forbidden, mergeMethod: 'nms_distance', maxSpeckShortEdgePct: 2.5 });

  assert.equal(merged.length, 3);
  assert.ok(merged.some((s) => s.kind === 'foreign_speck'));
});
