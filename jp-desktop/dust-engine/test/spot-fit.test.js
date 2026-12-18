'use strict';

const test = require('node:test');
const assert = require('node:assert');

const planner = require('../source-planner');
const spotFit = require('../spot-fit');
const { DEFAULTS } = require('../contracts');

function makeSky(w, h, opts) {
  const o = opts || {};
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // smooth sky gradient (brighter toward the bottom, like a real horizon)
      const t = y / Math.max(1, h - 1);
      const v = 150 + Math.round(t * 40);
      const p = (y * w + x) * 4;
      data[p] = v - 10; data[p + 1] = v + 12; data[p + 2] = v + 28; data[p + 3] = 255;
    }
  }
  if (o.spot) {
    const s = o.spot;
    for (let y = Math.max(0, s.cy - s.r * 4); y < Math.min(h, s.cy + s.r * 4); y++) {
      for (let x = Math.max(0, s.cx - s.r * 4); x < Math.min(w, s.cx + s.r * 4); x++) {
        const d2 = ((x - s.cx) * (x - s.cx) + (y - s.cy) * (y - s.cy)) / (s.r * s.r);
        const f = Math.exp(-d2 * 1.4) * (s.amp || 0.3);
        const p = (y * w + x) * 4;
        data[p] = Math.max(0, data[p] * (1 - f));
        data[p + 1] = Math.max(0, data[p + 1] * (1 - f));
        data[p + 2] = Math.max(0, data[p + 2] * (1 - f));
      }
    }
  }
  return { width: w, height: h, data: data };
}

test('spot-fit: smooth sky gradient alone does not inflate the measured dust extent', () => {
  const img = makeSky(240, 180);
  const prep = planner.prepare(img);
  const ext = spotFit.measureDustExtent(prep, 120, 90, 8);
  assert.ok(ext.contrast < 0.008, 'gradient must not read as dust: ' + ext.contrast);
  const fit = spotFit.fitSpotRadius(prep, { x: 120, y: 90, r: 8 });
  assert.strictEqual(fit.rMeas, 8, 'no-blob case falls back to the model radius');
  assert.ok(Math.abs(fit.rEff - (8 * DEFAULTS.extentMargin + DEFAULTS.paddingPx)) < 1e-6);
});

test('spot-fit: measures a dark blob beyond the model radius and solves full coverage', () => {
  const img = makeSky(260, 200, { spot: { cx: 130, cy: 100, r: 9, amp: 0.35 } });
  const prep = planner.prepare(img);
  const fit = spotFit.fitSpotRadius(prep, { x: 130, y: 100, r: 6 });
  assert.ok(fit.contrast > 0.05, 'blob contrast detected: ' + fit.contrast);
  assert.ok(fit.rMeas > 6, 'measured extent exceeds the under-estimated model radius: ' + fit.rMeas);
  assert.ok(fit.rMeas < 6 * 2.6, 'measured extent is bounded: ' + fit.rMeas);
  // opaque core (1 - feather) * R must cover rEff with the safety margin
  assert.ok(Math.abs((1 - fit.feather) * fit.radiusPx - DEFAULTS.coreCoverMargin * fit.rEff) < 1e-6);
  assert.ok(fit.corePx >= fit.rEff, 'core covers the effective dust radius');
  assert.ok(fit.feather <= DEFAULTS.featherMax + 1e-9 && fit.feather >= DEFAULTS.featherMin - 1e-9);
  assert.ok(fit.radiusPx / fit.rEff >= DEFAULTS.radiusGrow - 1e-6);
});

test('spot-fit: solveCover respects custom grow / margins', () => {
  const c1 = spotFit.solveCover(10, { radiusGrow: 1.8 });
  assert.ok(Math.abs(c1.radiusPx - 18) < 1e-9);
  assert.ok(Math.abs(c1.feather - (1 - DEFAULTS.coreCoverMargin / 1.8)) < 1e-9);
  const c2 = spotFit.solveCover(10, { radiusGrow: 1.25, coreCoverMargin: 1.05 });
  assert.ok(Math.abs(c2.feather - DEFAULTS.featherMin) < 1e-9, 'featherMin clamps when grow is small');
  assert.ok(c2.corePx >= 10.5 - 1e-9, 'core still covers coreCoverMargin * rEff even at grow=1.25');
  const c3 = spotFit.solveCover(10, { radiusGrow: 1.55, featherMin: 0.4 });
  assert.ok(Math.abs(c3.feather - 0.4) < 1e-9, 'featherMin clamps');
});
