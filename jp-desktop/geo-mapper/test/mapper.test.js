'use strict';

const test = require('node:test');
const assert = require('node:assert');

const A = require('../analytical');
const snap = require('../raw-roi-snap');
const reg = require('../registration');
const mapper = require('../index');

function near(a, b, eps) { return Math.abs(a - b) <= (eps == null ? 1e-6 : eps); }

test('analytical: 3x3 helpers invert and compose', () => {
  const m = [1.2, 0.1, 0.3, -0.05, 0.9, 0.2, 0.001, 0.002, 1];
  const inv = A.invert3x3(m);
  const id = A.mul3(m, inv);
  const I = A.IDENTITY3;
  for (let i = 0; i < 9; i++) assert.ok(near(id[i], I[i], 1e-9), 'entry ' + i);
  const p = A.apply3(m, 0.37, 0.61);
  const q = A.apply3(inv, p.x, p.y);
  assert.ok(near(q.x, 0.37, 1e-9) && near(q.y, 0.61, 1e-9));
});

test('analytical: identity develop settings map a point onto itself', () => {
  const r = A.viewToRawNorm({ x: 0.3, y: 0.7 }, {});
  assert.ok(near(r.x, 0.3) && near(r.y, 0.7));
});

test('analytical: crop rect maps view corners back to raw crop bounds', () => {
  const develop = { CropLeft: 0.1, CropTop: 0.2, CropRight: 0.7, CropBottom: 0.8 };
  const tl = A.viewToRawNorm({ x: 0, y: 0 }, develop);
  const br = A.viewToRawNorm({ x: 1, y: 1 }, develop);
  assert.ok(near(tl.x, 0.1) && near(tl.y, 0.2), JSON.stringify(tl));
  assert.ok(near(br.x, 0.7) && near(br.y, 0.8), JSON.stringify(br));
  const mid = A.viewToRawNorm({ x: 0.5, y: 0.5 }, develop);
  assert.ok(near(mid.x, 0.4) && near(mid.y, 0.5));
});

test('analytical: orientation 6 (rotate 90 CW) round-trips', () => {
  const develop = { Orientation: 6 };
  const v = A.rawToViewNorm({ x: 0, y: 0 }, develop);
  assert.ok(near(v.x, 1) && near(v.y, 0), 'raw top-left -> view top-right: ' + JSON.stringify(v));
  const back = A.viewToRawNorm({ x: 1, y: 0 }, develop);
  assert.ok(near(back.x, 0) && near(back.y, 0));
});

test('analytical: crop angle rotates around view centre', () => {
  const develop = { CropAngle: 90 };
  const c = A.viewToRawNorm({ x: 0.5, y: 0.5 }, develop);
  assert.ok(near(c.x, 0.5, 1e-9) && near(c.y, 0.5, 1e-9));
  const p = A.viewToRawNorm({ x: 0.75, y: 0.5 }, develop);
  // rotating a +x offset by +90deg (counter-clockwise inverse) -> offset goes to +y
  assert.ok(near(p.x, 0.5, 1e-9) && near(p.y, 0.75, 1e-9), JSON.stringify(p));
});

test('analytical: upright 3x3 homography round-trips through inverse', () => {
  const upright = [0.9, 0.02, 0.03, -0.01, 0.85, 0.06, 0.0001, -0.0002, 1];
  const develop = { UprightTransform_0: upright[0], UprightTransform_1: upright[1], UprightTransform_2: upright[2],
    UprightTransform_3: upright[3], UprightTransform_4: upright[4], UprightTransform_5: upright[5],
    UprightTransform_6: upright[6], UprightTransform_7: upright[7], UprightTransform_8: upright[8] };
  const v = { x: 0.42, y: 0.63 };
  const raw = A.viewToRawNorm(v, develop);
  const back = A.rawToViewNorm(raw, develop);
  assert.ok(near(back.x, v.x, 1e-9) && near(back.y, v.y, 1e-9));
});

test('analytical: lcp radial distortion parses and inverts', () => {
  const lcp = A.parseLcpDistortion('<crs:LensProfile><stEvt:softwareAgent x="RadialDistortParam1=-0.08" RadialDistortParam2="0.02" RadialDistortParam3="-0.001"/>');
  assert.ok(near(lcp.k1, -0.08) && near(lcp.k2, 0.02) && near(lcp.k3, -0.001));
  const p = { x: 0.8, y: 0.3 };
  const d = A.distortPoint(p, lcp);
  const u = A.undistortPoint(d, lcp);
  assert.ok(near(u.x, p.x, 1e-6) && near(u.y, p.y, 1e-6), JSON.stringify(u));
  const noLcp = A.viewToRawNorm({ x: 0.8, y: 0.3 }, {});
  const withLcp = A.viewToRawNorm({ x: 0.8, y: 0.3 }, {}, lcp);
  assert.ok(Math.hypot(withLcp.x - noLcp.x, withLcp.y - noLcp.y) > 0.001, 'lcp alters mapping');
});

test('analytical: buildMapping payload carries inverse matrix for LR writer', () => {
  const m = A.buildMapping({ develop: { CropLeft: 0.1, CropTop: 0.1, CropRight: 0.9, CropBottom: 0.9 }, viewWidth: 1024, viewHeight: 683, rawWidth: 6000, rawHeight: 4000 });
  assert.strictEqual(m.protocolVersion, '1');
  assert.strictEqual(m.matrixViewToRaw.length, 9);
  const v = { x: 0.5, y: 0.5 };
  const p = A.apply3(m.matrixViewToRaw, v.x, v.y);
  assert.ok(near(p.x, 0.5, 1e-9) && near(p.y, 0.5, 1e-9));
});

test('raw-roi-snap: refines an offset center to the synthetic dust spot', () => {
  const w = 64, h = 48;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = 180; data[i * 4 + 1] = 195; data[i * 4 + 2] = 210; data[i * 4 + 3] = 255; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const f = Math.exp(-((x - 30) ** 2 + (y - 22) ** 2) / 18) * 0.3;
    const p = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) data[p + c] = Math.round(data[p + c] * (1 - f));
  }
  const res = snap.snapDarkSpot({ roi: { data: data, width: w, height: h }, cx: 32, cy: 20, searchR: 8, highpassR: 5 });
  assert.strictEqual(res.ok, true);
  assert.ok(Math.abs(res.x - 30) <= 1.2 && Math.abs(res.y - 22) <= 1.2, JSON.stringify(res));
  assert.ok(res.strength > 0.01);
  assert.ok(res.r >= 2);

  const nothing = snap.snapDarkSpot({ roi: { data: new Uint8ClampedArray(w * h * 4).fill(200), width: w, height: h }, cx: 20, cy: 20 });
  assert.strictEqual(nothing.ok, false, 'flat image reports no snap');
  assert.strictEqual(nothing.x, 20);
});

test('registration: estimateShift recovers a synthetic translation', () => {
  const w = 64, h = 64;
  const ref = { L: new Float32Array(w * h), width: w, height: h };
  const mov = { L: new Float32Array(w * h), width: w, height: h };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = Math.sin(x * 0.35) * Math.cos(y * 0.27) + 0.5 * Math.sin((x + y) * 0.11);
    ref.L[y * w + x] = v;
    const sx = x - 3, sy = y + 2;
    mov.L[y * w + x] = (sx >= 0 && sx < w && sy >= 0 && sy < h) ? Math.sin(sx * 0.35) * Math.cos(sy * 0.27) + 0.5 * Math.sin((sx + sy) * 0.11) : 0;
  }
  const sh = reg.estimateShift(ref, mov, { maxShift: 8 });
  assert.strictEqual(sh.ok, true);
  assert.strictEqual(sh.dx, 3);
  assert.strictEqual(sh.dy, -2);
  assert.ok(sh.score > 0.9);
});

test('geo-mapper: mapPlanToRaw maps ellipse centers and paint pins', () => {
  const plan = {
    spots: [
      { id: 'sp_001', enabled: true, target: { shape: 'ellipse', cx: 0.5, cy: 0.5 } },
      { id: 'sp_002', enabled: true, target: { shape: 'paint', pinX: 0.25, pinY: 0.75 } },
      { id: 'sp_003', enabled: false, target: { shape: 'ellipse', cx: 0.1, cy: 0.1 } }
    ]
  };
  const out = mapper.mapPlanToRaw(plan, { CropLeft: 0.2, CropTop: 0.2, CropRight: 0.8, CropBottom: 0.8 });
  assert.strictEqual(out.length, 2);
  assert.ok(near(out[0].raw.x, 0.5, 1e-9));
  assert.ok(near(out[1].raw.x, 0.35, 1e-9) && near(out[1].raw.y, 0.65, 1e-9));
});


test('geo-mapper: mapPlanToLr maps crop/rotation view coords into LR develop space', () => {
  // Crop to the central 60% x 80%: view (0,0) -> develop (0.2, 0.1); scale = 1 / 0.6 on both axes.
  const dev = { Orientation: 1, CropLeft: 0.2, CropTop: 0.1, CropRight: 0.8, CropBottom: 0.9 };
  const full = { x: 0.5, y: 0.5 };
  const raw = mapper.viewToLrNorm(full, dev);
  assert.ok(near(raw.x, 0.5, 1e-9) && near(raw.y, 0.5, 1e-9));
  const corner = mapper.viewToLrNorm({ x: 0, y: 0 }, dev);
  assert.ok(near(corner.x, 0.2, 1e-9) && near(corner.y, 0.1, 1e-9));

  const plan = {
    spots: [{
      id: 'sp_001', enabled: true,
      target: { shape: 'ellipse', cx: 0.5, cy: 0.5, radius: 0.01, feather: 0.7, opacity: 1 },
      source: { cx: 0.25, cy: 0.25, radius: 0.01, score: 0.9 }
    }, {
      id: 'sp_002', enabled: true,
      target: { shape: 'paint', dabs: [{ x: 0.5, y: 0.5, r: 0.005 }], feather: 0.55, opacity: 1, pinX: 0.5, pinY: 0.5 },
      source: { cx: 0.5, cy: 0.75 }
    }]
  };
  const out = mapper.mapPlanToLr(plan, dev);
  assert.strictEqual(out.meta.lrMapped, true);
  assert.ok(near(out.spots[0].target.cx, 0.5, 1e-6) && near(out.spots[0].target.cy, 0.5, 1e-6));
  // radius scales by the crop zoom (x: 1/0.6, y: 1/0.8 -> local x scale)
  // view 1 unit spans 0.6 raw units in x, 0.8 in y -> raw radius shrinks by 0.6
  assert.ok(near(out.spots[0].target.radius, 0.01 * 0.6, 1e-6));
  assert.ok(near(out.spots[0].source.cx, 0.35, 1e-6) && near(out.spots[0].source.cy, 0.3, 1e-6));
  assert.ok(near(out.spots[1].target.dabs[0].x, 0.5, 1e-6));
  assert.ok(near(out.spots[1].target.dabs[0].r, 0.005 * 0.6, 1e-6));
  assert.ok(near(out.spots[1].source.cx, 0.5, 1e-6) && near(out.spots[1].source.cy, 0.7, 1e-6));

  // No develop context -> plan returned untouched
  assert.strictEqual(mapper.mapPlanToLr(plan, null), plan);
});

test('geo-mapper: parseOrientation maps LrC enumeration strings to EXIF codes', () => {
  assert.strictEqual(mapper.parseOrientation('AB'), 1);
  assert.strictEqual(mapper.parseOrientation('BA'), 2);
  assert.strictEqual(mapper.parseOrientation('CD'), 3);
  assert.strictEqual(mapper.parseOrientation('DC'), 4);
  assert.strictEqual(mapper.parseOrientation('CB'), 5);
  assert.strictEqual(mapper.parseOrientation('BC'), 6);
  assert.strictEqual(mapper.parseOrientation('AD'), 7);
  assert.strictEqual(mapper.parseOrientation('DA'), 8);
  assert.strictEqual(mapper.parseOrientation(' ab '), 1);
  assert.strictEqual(mapper.parseOrientation(6), 6);
  assert.strictEqual(mapper.parseOrientation('6'), 6);
  assert.strictEqual(mapper.parseOrientation(undefined), 1);
  assert.strictEqual(mapper.parseOrientation('??'), 1);
});

test('geo-mapper: viewToLrNorm accepts string Orientation from developSettings', () => {
  const dev = { Orientation: 'AB', CropLeft: 0.2, CropTop: 0.1, CropRight: 0.8, CropBottom: 0.9 };
  const corner = mapper.viewToLrNorm({ x: 0, y: 0 }, dev);
  assert.ok(near(corner.x, 0.2, 1e-9) && near(corner.y, 0.1, 1e-9));
  const center = mapper.viewToLrNorm({ x: 0.5, y: 0.5 }, dev);
  assert.ok(near(center.x, 0.5, 1e-9) && near(center.y, 0.5, 1e-9));
  // a typed digit must yield the same result as the enum string
  const dev2 = { Orientation: 1, CropLeft: 0.2, CropTop: 0.1, CropRight: 0.8, CropBottom: 0.9 };
  const c2 = mapper.viewToLrNorm({ x: 0, y: 0 }, dev2);
  assert.ok(near(c2.x, corner.x, 1e-9) && near(c2.y, corner.y, 1e-9));
});

test('geo-mapper: pixel-space crop straightening with real DSC_5168 develop settings', () => {
  const dev = { Orientation: 'AB', CropLeft: 0.117172, CropTop: 0.093003, CropRight: 0.970384, CropBottom: 0.903948, CropAngle: -1.33 };
  const opts = { rawWidth: 8256, rawHeight: 5504 };
  // raw centre maps near the middle of the straightened crop (probe measured 0.4479, 0.5)
  const c = A.rawToViewNorm({ x: 0.5, y: 0.5 }, dev, null, opts);
  assert.ok(near(c.x, 0.4479, 0.002) && near(c.y, 0.5, 0.002));
  // view -> develop round-trip
  for (const p of [{ x: 0.1, y: 0.1 }, { x: 0.85, y: 0.2 }, { x: 0.5, y: 0.8 }]) {
    const d = A.viewToRawNorm(p, dev, null, opts);
    const b = A.rawToViewNorm({ x: d.x, y: d.y }, dev, null, opts);
    assert.ok(near(b.x, p.x, 1e-9) && near(b.y, p.y, 1e-9));
  }
  // the rotated crop rect keeps the 3:2 aspect ratio in pixel space
  const fwd = A.buildForward(dev, null, opts);
  assert.ok(fwd.dims.known);
  assert.ok(near(fwd.crop.rawRectW / fwd.crop.rawRectH, 1.5, 0.01));
  // lens model shifts edge coordinates but keeps radius scaling sane
  const lensModel = { cx: 0.4537, cy: 0.4944, aspect: 1600 / 1067, a: [0.983, 0.030, 0] };
  const e0 = mapper.viewToLrNorm({ x: 0.05, y: 0.05 }, dev, null, Object.assign({ lensModel }, opts));
  const e1 = mapper.viewToLrNorm({ x: 0.05, y: 0.05 }, dev, null, opts);
  assert.ok(Math.hypot(e0.x - e1.x, e0.y - e1.y) > 1e-4);
  const r = mapper.localScale(0.5, 0.5, 0.01, dev, Object.assign({ lensModel }, opts));
  assert.ok(r > 0.002 && r < 0.02);
});

test('lens-calib: distort/undistort round-trip and synthetic fit', () => {
  const calib = mapper.lensCalib;
  const model = { cx: 0.47, cy: 0.49, aspect: 1.5, a: [0.99, 0.03, -0.005] };
  for (const p of [{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.75 }, { x: 0.5, y: 0.5 }]) {
    const u = calib.undistortNorm(p, model);
    const back = calib.distortNorm(u, model);
    assert.ok(Math.hypot(back.x - p.x, back.y - p.y) < 1e-9);
  }
  const W = 800, H = 533, asp = W / H;
  const truth = { cx: 0.5, cy: 0.45, aspect: asp, a: [0.975, 0.045, 0] };
  const hash = function (x, y) { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
  const smooth = function (x, y) {
    const v = function (cx, cy) { return hash(cx, cy) * 0.7 + hash(cx + 37, cy + 11) * 0.3; };
    const bil = function (cell) {
      const gx = x / cell, gy = y / cell, x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
      const a = v(x0, y0), b = v(x0 + 1, y0), c = v(x0, y0 + 1), d = v(x0 + 1, y0 + 1);
      return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
    };
    return bil(28) * 0.6 + bil(9) * 0.4;
  };
  const U = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) U[y * W + x] = smooth(x, y) * 200 + 20;
  const C = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const q = calib.undistortNorm({ x: x / W, y: y / H }, truth);
    const qx = q.x * W, qy = q.y * H;
    const x0 = Math.min(W - 2, Math.max(0, Math.floor(qx))), y0 = Math.min(H - 2, Math.max(0, Math.floor(qy)));
    const fx = Math.min(1, Math.max(0, qx - x0)), fy = Math.min(1, Math.max(0, qy - y0));
    const i = y0 * W + x0;
    C[y * W + x] = U[i] * (1 - fx) * (1 - fy) + U[i + 1] * fx * (1 - fy) + U[i + W] * (1 - fx) * fy + U[i + W + 1] * fx * fy;
  }
  const fit = calib.fitLensWarp({ width: W, height: H, channels: 1, data: C }, { width: W, height: H, channels: 1, data: U }, { cx: 0.5, cy: 0.48 });
  assert.ok(fit.ok, 'fit should succeed: ' + (fit.error || ''));
  assert.ok(fit.model.ncc >= 0.97);
  let maxPx = 0;
  for (const p of [{ x: 0.05, y: 0.05 }, { x: 0.95, y: 0.1 }, { x: 0.1, y: 0.9 }, { x: 0.9, y: 0.9 }, { x: 0.5, y: 0.5 }]) {
    const u1 = calib.undistortNorm(p, truth), u2 = calib.undistortNorm(p, fit.model);
    maxPx = Math.max(maxPx, Math.hypot(u1.x - u2.x, (u1.y - u2.y) / asp) * W);
  }
  assert.ok(maxPx < 1.5, 'max warp error px: ' + maxPx.toFixed(2));
});
