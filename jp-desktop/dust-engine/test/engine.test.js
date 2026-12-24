'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const C = require('../contracts');
const seg = require('../segmenter');
const det = require('../detector');
const edge = require('../edge-shape');
const planner = require('../source-planner');
const engine = require('../index');

/* ---------- synthetic image helpers ---------- */

function makeSkyImage(w, h, opts) {
  const o = opts || {};
  const data = new Uint8ClampedArray(w * h * 4);
  const groundY = o.groundY == null ? h - 1 : o.groundY;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      if (y >= groundY) {
        data[p] = 110; data[p + 1] = 108; data[p + 2] = 104;
      } else {
        const t = y / Math.max(1, h - 1);
        data[p] = Math.round(150 + t * 25 + (o.noise ? (Math.random() - 0.5) * o.noise : 0));
        data[p + 1] = Math.round(185 + t * 20);
        data[p + 2] = Math.round(230 + t * 10);
      }
      data[p + 3] = 255;
    }
  }
  return { data: data, width: w, height: h };
}

function addDarkSpot(img, cx, cy, r, amp) {
  const { data, width: w, height: h } = img;
  for (let y = Math.max(0, cy - r * 3); y < Math.min(h, cy + r * 3); y++) {
    for (let x = Math.max(0, cx - r * 3); x < Math.min(w, cx + r * 3); x++) {
      const d2 = ((x - cx) * (x - cx) + (y - cy) * (y - cy)) / (r * r);
      const f = Math.exp(-d2 * 1.5) * (amp || 0.18);
      const p = (y * w + x) * 4;
      data[p] = Math.max(0, data[p] * (1 - f));
      data[p + 1] = Math.max(0, data[p + 1] * (1 - f));
      data[p + 2] = Math.max(0, data[p + 2] * (1 - f));
    }
  }
}

function rectMask(w, h, x0, y0, x1, y1) {
  const m = new Uint8Array(w * h);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * w + x] = 1;
  return m;
}

/* ---------- contracts ---------- */

test('contracts: plan round-trip validates and rejects malformed spots', () => {
  C.resetSpotIds();
  const plan = C.makePlan({
    image: { width: 1024, height: 683 },
    spots: [{
      origin: 'auto', zone: 'clear', edgeCase: 'pure_sky', confidence: 0.9,
      target: { shape: 'ellipse', cx: 0.3, cy: 0.2, radius: 0.01, feather: 0.7, opacity: 1 },
      source: { cx: 0.36, cy: 0.2, score: 0.9, candidates: [{ cx: 0.36, cy: 0.2, score: 0.9 }] },
      verify: { eqResidualDelta: 0.004, edgeRingArtifact: 0.003, passed: true }
    }]
  });
  assert.strictEqual(plan.schemaVersion, '1.0');
  assert.deepStrictEqual(C.validatePlan(plan), { ok: true, errors: [] });
  assert.match(plan.spots[0].id, /^sp_\d{3}$/);

  const bad = C.makePlan({ image: { width: 1024, height: 683 }, spots: [{ target: { shape: 'paint', dabs: [] }, source: {} }] });
  const res = C.validatePlan(bad);
  assert.strictEqual(res.ok, false);
  assert.ok(res.errors.some(function (e) { return /dabs empty/.test(e); }));
});

test('contracts: circular import safety – makeSpot normalises paint dabs', () => {
  const sp = C.makeSpot({
    origin: 'manual', zone: 'cloud', edgeCase: 'aircraft_boundary',
    target: { shape: 'paint', feather: 0.55, dabs: [{ x: 0.5, y: 0.4, r: 0.003 }, { x: 0.51, y: 0.401, r: 0.0025 }] },
    source: { cx: 0.5, cy: 0.3, score: 0.8 }
  });
  assert.strictEqual(sp.target.shape, 'paint');
  assert.strictEqual(sp.target.dabs.length, 2);
  assert.strictEqual(sp.target.pinX, 0.5);
});

/* ---------- segmenter ---------- */

test('segmenter: sky mask excludes ground and dilated subject becomes forbidden', () => {
  const w = 160, h = 120;
  const img = makeSkyImage(w, h, { groundY: 104 });
  const alpha = new Float32Array(w * h);
  for (let y = 40; y < 60; y++) for (let x = 60; x < 100; x++) alpha[y * w + x] = 1;
  const s = seg.segment({ image: img, subjectAlpha: alpha, safetyMarginPx: 3 });
  assert.strictEqual(s.forbidden[10 * w + 10], 0, 'top-left sky is allowed');
  assert.strictEqual(s.forbidden[110 * w + 10], 1, 'ground is forbidden');
  assert.strictEqual(s.forbidden[50 * w + 80], 1, 'subject is forbidden');
  assert.strictEqual(s.forbidden[50 * w + 57], 1, '3px margin around subject forbidden');
  assert.strictEqual(s.forbidden[50 * w + 52], 0, 'far from subject allowed');
  assert.strictEqual(s.skyMask[20 * w + 20], 1);
  assert.strictEqual(s.skyMask[110 * w + 20], 0);
});

test('segmenter: EDT is exact for simple geometry', () => {
  const w = 10, h = 10;
  const bin = new Uint8Array(w * h);
  bin[5 * w + 5] = 1;
  const d = seg.distanceToFeature(bin, w, h);
  assert.strictEqual(d[5 * w + 5], 0);
  assert.ok(Math.abs(d[5 * w + 8] - 3) < 1e-4);
  assert.ok(Math.abs(d[2 * w + 1] - 5) < 1e-4);
});

/* ---------- detector ---------- */

test('detector: finds synthetic sky dips, ignores forbidden area and reports edgeCase', () => {
  const w = 320, h = 220;
  const orig = makeSkyImage(w, h, { groundY: 200 });
  addDarkSpot(orig, 80, 80, 5, 0.35);
  addDarkSpot(orig, 220, 60, 6, 0.40);
  addDarkSpot(orig, 150, 150, 5, 0.35); // on the aircraft mask below
  const eq = engine.equalizeImage(orig);
  const forbidden = rectMask(w, h, 130, 140, 175, 165);
  const skyMask = new Uint8Array(w * h).fill(1);
  for (let x = 0; x < w; x++) for (let y = 200; y < h; y++) skyMask[y * w + x] = 0;
  const spots = det.detect({
    orig: orig, eq: eq, skyMask: skyMask, forbidden: forbidden, cloudProb: new Float32Array(w * h)
  }, { threshold: 4 });
  assert.ok(spots.length >= 2, 'expected at least two detections, got ' + spots.length);
  const near = function (x, y) { return spots.find(function (s) { return Math.hypot(s.x - x, s.y - y) < 14; }); };
  assert.ok(near(80, 80), 'spot at (80,80) detected');
  assert.ok(near(220, 60), 'spot at (220,60) detected');
  assert.ok(!spots.some(function (s) { return s.x >= 130 && s.x <= 175 && s.y >= 140 && s.y <= 165; }), 'no spot on forbidden mask');
  assert.ok(spots.every(function (s) { return s.confidence > 0 && s.confidence <= 1 && s.r > 0; }));
});

test('detector: boundary spot is classified as aircraft_boundary', () => {
  const w = 200, h = 160;
  const img = makeSkyImage(w, h, { groundY: 999 });
  const forbidden = rectMask(w, h, 0, 90, w - 1, h - 1);
  addDarkSpot(img, 100, 86, 5, 0.4); // disk crosses y=90
  const eq = engine.equalizeImage(img);
  const skyMask = new Uint8Array(w * h).fill(1);
  const spots = det.detect({ orig: img, eq: eq, skyMask: skyMask, forbidden: forbidden, cloudProb: new Float32Array(w * h) }, { threshold: 4 });
  const hit = spots.find(function (s) { return Math.hypot(s.x - 100, s.y - 86) < 12; });
  assert.ok(hit, 'boundary spot detected');
  assert.strictEqual(hit.edgeCase, 'aircraft_boundary');
});

test('detector: sensor priors boost and add missing spots', () => {
  const base = [{ x: 100, y: 100, nx: 0.5, ny: 0.5, r: 5, nr: 0.025, score: 6, confidence: 0.4, level: 'low', zone: 'clear', edgeCase: 'pure_sky' }];
  const out = det.applyPriors(base, [{ nx: 0.5, ny: 0.5, nr: 0.025, weight: 0.8 }, { nx: 0.2, ny: 0.2, nr: 0.01, weight: 0.9 }], 200, 200, { addMissing: true });
  assert.strictEqual(out.length, 2);
  assert.ok(out[0].confidence > 0.4 && out[0].level === 'high' && out[0].prior);
  assert.ok(out[1].fromPrior);
});

test('detector: custom detector registration enables hot-swap', () => {
  det.registerDetector('dust-test-stub', {
    detect: function () { return [{ x: 12, y: 34, r: 4, nx: 0.1, ny: 0.2, nr: 0.01, confidence: 0.9, level: 'high', zone: 'clear', edgeCase: 'pure_sky' }]; }
  });
  const img = makeSkyImage(120, 100, { groundY: 999 });
  const spots = det.detect({ orig: img, eq: img }, {}, 'dust-test-stub');
  assert.strictEqual(spots.length, 1);
  assert.strictEqual(spots[0].x, 12);
  assert.throws(function () { det.getDetector('does-not-exist'); });
});

/* ---------- edge-shape ---------- */

test('edge-shape: crescent dabs never intrude forbidden aircraft pixels', () => {
  const w = 200, h = 120;
  const forbidden = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 140; x < w; x++) forbidden[y * w + x] = 1;
  const spot = { x: 132, y: 60, r: 12 };
  const res = edge.buildDabs({ cx: spot.x, cy: spot.y, r: spot.r, width: w, height: h, forbidden: forbidden, feather: 0.55 });
  assert.ok(res && res.dabs.length >= 3, 'produces a dab chain');
  assert.ok(res.dabs.length <= C.DEFAULTS.maxDabs);
  assert.strictEqual(edge.countIntrusion(res.dabs, forbidden, w, h, 0.55), 0, 'zero intrusion into the aircraft');
  res.dabs.forEach(function (d) {
    assert.ok(d.x + d.r * (1 + 0.35 * 0.55) <= 140.001, 'dab stays outside x=140: ' + JSON.stringify(d));
    assert.ok(d.r > 0);
  });
  assert.ok(res.coverage > 0.5, 'covers most of the safe crescent: ' + res.coverage);
});

test('edge-shape: dab source shift keeps shape on clean sky', () => {
  const w = 200, h = 140;
  const forbidden = new Uint8Array(w * h);
  for (let y = 100; y < h; y++) for (let x = 0; x < w; x++) forbidden[y * w + x] = 1;
  const res = edge.buildDabs({ cx: 100, cy: 94, r: 10, width: w, height: h, forbidden: forbidden, feather: 0.55 });
  assert.ok(res);
  const shift = edge.chooseDabSourceShift(res.dabs, { width: w, height: h, forbidden: forbidden, spots: [], radiusPx: 10 });
  assert.ok(shift, 'found a valid shift');
  assert.ok(edge.dabsShiftValid(res.dabs, shift.dx, shift.dy, { width: w, height: h, forbidden: forbidden, spots: [] }));
  assert.ok(shift.sy < 90, 'source moved up into clean sky');
});

/* ---------- source-planner ---------- */

test('source-planner: harmonic heal removes the dark dip', () => {
  const w = 200, h = 160;
  const orig = makeSkyImage(w, h, { groundY: 999 });
  addDarkSpot(orig, 100, 80, 6, 0.45);
  const prep = planner.prepare(orig);
  const roi = { x0: 60, y0: 40, w: 80, h: 80 };
  const mask = new Uint8Array(roi.w * roi.h);
  for (let y = 0; y < roi.h; y++) for (let x = 0; x < roi.w; x++) {
    if (Math.hypot(roi.x0 + x - 100, roi.y0 + y - 80) <= 8) mask[y * roi.w + x] = 1;
  }
  const sim = planner.simulateHeal({ prep: prep, roi: roi, mask: mask, dx: 30, dy: 0, feather: 0.7, diskArea: Math.PI * 64 });
  const meanIn = function (rgb) {
    let s = 0, c = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i]) { s += 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2]; c++; }
    return s / c;
  };
  const before = meanIn(sim.original), after = meanIn(sim.rgb);
  // reference sky ring mean around the spot (same luma formula)
  const lumaAt = function (rgb, i) { return 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2]; };
  let ring = 0, rc = 0;
  for (let y = 0; y < roi.h; y++) for (let x = 0; x < roi.w; x++) {
    const d = Math.hypot(roi.x0 + x - 100, roi.y0 + y - 80);
    if (d > 11 && d < 16) { ring += lumaAt(sim.original, y * roi.w + x); rc++; }
  }
  const sky = ring / rc;
  assert.ok(sky - before > 0.02, 'dip exists before heal');
  assert.ok(Math.abs(sky - after) < Math.abs(sky - before) * 0.45, 'heal brings target luminance close to sky');
});

test('source-planner: source candidates stay away from spot and forbidden', () => {
  const w = 240, h = 200;
  const orig = makeSkyImage(w, h, { groundY: 999 });
  const prep = planner.prepare(orig);
  const forbidden = rectMask(w, h, 0, 150, w - 1, h - 1);
  const cands = planner.findSourceCandidates(prep, { x: 120, y: 80, r: 8 }, { forbidden: forbidden, spots: [], topK: 3 });
  assert.ok(cands.length >= 1 && cands.length <= 3);
  cands.forEach(function (c) {
    assert.ok(Math.hypot(c.x - 120, c.y - 80) >= 8 * 2.2 - 1, 'candidate outside min ring');
    assert.ok(c.y + 8 < 150, 'candidate kept clear of forbidden ground');
  });
  for (let i = 1; i < cands.length; i++) assert.ok(cands[i].score >= cands[i - 1].score, 'sorted by J');
});

test('source-planner: planSpot yields verified ellipse for sky spot', () => {
  const w = 300, h = 220;
  const orig = makeSkyImage(w, h, { groundY: 205 });
  addDarkSpot(orig, 120, 90, 6, 0.4);
  const prep = planner.prepare(orig);
  const segRes = seg.segment({ image: orig });
  const spot = planner.planSpot({
    prep: prep,
    detection: { x: 120, y: 90, r: 6, confidence: 0.9, edgeCase: 'pure_sky', zone: 'clear' },
    seg: segRes,
    allDetections: []
  });
  assert.ok(spot);
  assert.strictEqual(spot.target.shape, 'ellipse');
  assert.ok(Math.abs(spot.target.cx - 120 / w) < 1e-6);
  assert.ok(spot.target.radius > 0);
  assert.ok(Math.abs(spot.source.cx * w - 120) >= 6 * 2.2 - 1);
  assert.ok(spot.source.candidates.length >= 1);
  assert.ok(spot.source.candidates.length <= 3);
  assert.ok(spot.verify.eqResidualDelta >= 0 && spot.verify.edgeRingArtifact >= 0);
  assert.strictEqual(typeof spot.verify.passed, 'boolean');
});

test('source-planner: planSpot emits Mask/Paint dabs for aircraft-boundary spot', () => {
  const w = 260, h = 200;
  const orig = makeSkyImage(w, h, { groundY: 999 });
  const prep = planner.prepare(orig);
  const forbidden = rectMask(w, h, 130, 0, 259, 199);
  const segRes = { width: w, height: h, forbidden: forbidden };
  const spot = planner.planSpot({
    prep: prep,
    detection: { x: 124, y: 90, r: 10, confidence: 0.9, edgeCase: 'aircraft_boundary', zone: 'clear' },
    seg: segRes,
    allDetections: []
  });
  assert.ok(spot, 'edge spot planned');
  assert.strictEqual(spot.target.shape, 'paint');
  assert.ok(spot.target.dabs.length >= 2);
  assert.strictEqual(spot.verify.passed, true, 'zero intrusion + QC pass');
  assert.ok(spot.source.cx * w < 130, 'source lies in the sky side');
});

/* ---------- end-to-end analyze + CLI ---------- */

test('engine.analyze: produces a valid plan on a synthetic image', () => {
  const w = 360, h = 240;
  const orig = makeSkyImage(w, h, { groundY: 220 });
  addDarkSpot(orig, 70, 80, 6, 0.4);
  addDarkSpot(orig, 250, 100, 6, 0.4);
  const eq = engine.equalizeImage(orig);
  const res = engine.analyze({
    orig: orig,
    eq: eq,
    detectorOptions: { threshold: 4 },
    options: { qc: { maxResidual: 0.05, maxEdge: 0.05 } }
  });
  assert.ok(res.plan.spots.length >= 2, 'planned spots: ' + res.plan.spots.length);
  assert.deepStrictEqual(C.validatePlan(res.plan).ok, true);
  assert.ok(res.plan.spots.every(function (s) { return s.target.shape === 'ellipse' || s.target.shape === 'paint'; }));
});

test('cli: --raw input writes a valid plan file', () => {
  const w = 200, h = 140;
  const img = makeSkyImage(w, h, { groundY: 130 });
  addDarkSpot(img, 60, 50, 5, 0.4);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dust-cli-'));
  const rawPath = path.join(dir, 'img.rgba');
  fs.writeFileSync(rawPath, Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength));
  const outPath = path.join(dir, 'plan.json');
  const cli = path.join(__dirname, '..', 'cli.js');
  const stdout = execFileSync(process.execPath, [cli, '--raw', rawPath, '--width', String(w), '--height', String(h), '--out', outPath, '--threshold', '4'], { encoding: 'utf8' });
  const summary = JSON.parse(stdout.trim().split('\n').pop());
  assert.strictEqual(summary.ok, true);
  assert.ok(summary.spots >= 1);
  const plan = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.deepStrictEqual(C.validatePlan(plan).ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------- dust-hole filling must ignore large enclosed subjects ---------- */

test('segmenter: fillSkyHoles fills dust-sized holes but never a fully enclosed aircraft', () => {
  const w = 200, h = 120;
  const connected = new Uint8Array(w * h).fill(1);
  // small 6x6 dust hole
  for (let y = 30; y < 36; y++) for (let x = 40; x < 46; x++) connected[y * w + x] = 0;
  // large 90x40 enclosed "aircraft" blob
  for (let y = 40; y < 80; y++) for (let x = 60; x < 150; x++) connected[y * w + x] = 0;
  const filled = seg.fillSkyHoles(connected, w, h);
  assert.strictEqual(filled[33 * w + 43], 1, 'dust-sized hole is filled back into sky');
  assert.strictEqual(filled[60 * w + 100], 0, 'large enclosed subject stays non-sky');
  assert.strictEqual(filled[45 * w + 65], 0, 'large blob corner stays non-sky');
});

test('segmenter: aircraft fully surrounded by sky is forbidden, sky stays allowed', () => {
  const w = 240, h = 160;
  const img = makeSkyImage(w, h, { groundY: 999 });
  // draw a bright neutral "fuselage" fully inside the frame (not touching borders)
  for (let y = 60; y < 100; y++) {
    for (let x = 70; x < 170; x++) {
      const p = (y * w + x) * 4;
      img.data[p] = 210; img.data[p + 1] = 210; img.data[p + 2] = 210;
    }
  }
  const s = seg.segment({ image: img, safetyMarginPx: 3 });
  assert.strictEqual(s.skyMask[10 * w + 10], 1, 'top corner is sky');
  assert.strictEqual(s.skyMask[80 * w + 120], 0, 'fuselage is NOT sky');
  assert.strictEqual(s.forbidden[80 * w + 120], 1, 'fuselage is forbidden');
  assert.strictEqual(s.forbidden[80 * w + 68], 1, 'safety margin left of fuselage forbidden');
  assert.strictEqual(s.forbidden[80 * w + 64], 0, 'far left of fuselage is allowed');
  assert.strictEqual(s.forbidden[20 * w + 20], 0, 'far sky is allowed');
});

/* ---------- detections from the shared dust model ---------- */

test('engine.fromModelSpots: maps model coordinates, drops forbidden hits, flags boundary spots', () => {
  const w = 1000, h = 500;
  const forbidden = rectMask(w, h, 600, 0, w - 1, h - 1); // right half is subject/non-sky
  const raw = [
    { nx: 0.2, ny: 0.2, nr: 0.01, score: 0.99, zone: 'clear' },   // plain sky
    { nx: 0.7, ny: 0.5, nr: 0.01, score: 0.99, zone: 'clear' },   // centred on forbidden -> drop
    { nx: 0.59, ny: 0.5, nr: 0.01, score: 0.95, zone: 'clear' },  // 10 px from forbidden, r=10 -> boundary
    { nx: 0.3, ny: 0.3, nr: 0.01, score: 0.3, zone: 'clear' }     // below minScore -> drop
  ];
  const all = engine.fromModelSpots(raw, w, h, { forbidden: forbidden, allowBoundary: true });
  assert.strictEqual(all.length, 2);
  const plain = all.find(function (d) { return Math.abs(d.x - 200) < 1; });
  assert.ok(plain, 'plain sky spot mapped to preview pixels');
  assert.strictEqual(plain.y, 100);
  assert.strictEqual(Math.round(plain.r), 10);
  assert.strictEqual(plain.edgeCase, 'pure_sky');
  assert.strictEqual(plain.confidence, 0.99);
  assert.strictEqual(plain.zone, 'clear');
  const edge = all.find(function (d) { return Math.abs(d.x - 590) < 1; });
  assert.ok(edge, 'boundary spot kept');
  assert.strictEqual(edge.edgeCase, 'aircraft_boundary');
  assert.strictEqual(edge.zone, 'clear', 'zone passes through from the model');
  const cloud = engine.fromModelSpots([{ nx: 0.2, ny: 0.8, nr: 0.01, score: 0.9, zone: 'cloud' }], w, h, { forbidden: forbidden });
  assert.strictEqual(cloud[0].zone, 'cloud');
  const noEdge = engine.fromModelSpots(raw, w, h, { forbidden: forbidden, allowBoundary: false });
  assert.strictEqual(noEdge.length, 1, 'boundary spot dropped when boundary detection is off');
});

test('engine.analyze: host-supplied detections bypass the built-in detector and set engine id', () => {
  const w = 360, h = 240;
  const orig = makeSkyImage(w, h, { groundY: 220 });
  addDarkSpot(orig, 70, 80, 6, 0.4);
  addDarkSpot(orig, 250, 100, 6, 0.4);
  const dets = [
    { x: 70, y: 80, r: 8, nx: 70 / w, ny: 80 / h, nr: 8 / w, score: 0.95, confidence: 0.95, level: 'high', zone: 'clear', edgeCase: 'pure_sky' }
  ];
  const res = engine.analyze({
    orig: orig,
    detections: dets,
    engine: { detector: 'dust-model-test' },
    options: { qc: { maxResidual: 0.05, maxEdge: 0.05 } }
  });
  assert.strictEqual(res.plan.engine.detector, 'dust-model-test');
  assert.strictEqual(res.plan.spots.length, 1);
  assert.ok(Math.abs(res.plan.spots[0].target.cx * w - 70) < 1);
  assert.ok(Math.abs(res.plan.spots[0].target.cy * h - 80) < 1);

  const empty = engine.analyze({ orig: orig, detections: [], options: { qc: { maxResidual: 0.05, maxEdge: 0.05 } } });
  assert.strictEqual(empty.plan.spots.length, 0, 'empty detection list means clean sky, no heuristic fallback');
});

/* ---------- pure-JS model input preprocessing (no sharp) ---------- */

test('model-input: builds 1024-wide orig/eq inputs and valid RGBA PNGs', () => {
  const w = 400, h = 240;
  const img = makeSkyImage(w, h, { groundY: 999 });
  addDarkSpot(img, 120, 70, 6, 0.2);
  const mi = engine.modelInput;
  const out = mi.buildModelInputs(img, 1024);
  assert.strictEqual(out.width, 400, 'never upscales beyond source width');
  assert.strictEqual(out.height, 240);
  assert.strictEqual(out.origRgba.length, w * h * 4);
  assert.strictEqual(out.eqRgba.length, w * h * 4);
  for (const png of [out.origPng, out.eqPng]) {
    assert.deepStrictEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.strictEqual(png.readUInt32BE(16), w, 'IHDR width');
    assert.strictEqual(png.readUInt32BE(20), h, 'IHDR height');
    assert.strictEqual(png[24], 8, 'bit depth 8');
    assert.strictEqual(png[25], 6, 'RGBA colour type');
  }
  // equalised channels should be spread across the full range (mean near 127.5)
  let sum = 0;
  for (let i = 0; i < w * h; i++) sum += out.eqRgba[i * 4 + 2];
  const mean = sum / (w * h);
  assert.ok(mean > 100 && mean < 155, 'equalised blue mean near mid-grey, got ' + mean.toFixed(1));

  const small = mi.buildModelInputs(img, 200);
  assert.strictEqual(small.width, 200);
  assert.strictEqual(small.height, 120);
  assert.strictEqual(small.origRgba.length, 200 * 120 * 4);
  assert.strictEqual(small.origPng.readUInt32BE(16), 200);
});

test('model-input: 2026-12 fit box (1024×768, no upscale) + chunk 6732 CDF (subtract n[0])', () => {
  const mi = engine.modelInput;
  assert.deepStrictEqual(mi.fitSize(1920, 1080), { w: 1024, h: 576 });
  assert.deepStrictEqual(mi.fitSize(1600, 900), { w: 1024, h: 576 });
  assert.deepStrictEqual(mi.fitSize(1600, 1065), { w: 1024, h: 682 });
  assert.deepStrictEqual(mi.fitSize(1600, 1200), { w: 1024, h: 768 });
  assert.deepStrictEqual(mi.fitSize(1280, 1920), { w: 512, h: 768 });
  assert.deepStrictEqual(mi.fitSize(800, 600), { w: 800, h: 600 });
  assert.deepStrictEqual(mi.fitSize(400, 240, 200), { w: 200, h: 120 });
  const flat = { w: 2, h: 1, r: new Uint8Array([10, 10]), g: new Uint8Array([0, 255]), b: new Uint8Array([5, 6]) };
  const e = mi.equalize8(flat);
  assert.deepStrictEqual(Array.from(e.r), [255, 255]);
  assert.deepStrictEqual(Array.from(e.g), [0, 255]);
  assert.deepStrictEqual(Array.from(e.b), [128, 255]);
  const allZero = { w: 2, h: 1, r: new Uint8Array([0, 0]), g: new Uint8Array([0, 0]), b: new Uint8Array([0, 0]) };
  const ez = mi.equalize8(allZero);
  assert.deepStrictEqual(Array.from(ez.r), [0, 0]);
});
