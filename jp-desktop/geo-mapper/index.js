'use strict';

/**
 * geo-mapper · index.js
 * Layer-3 facade: analytical inverse mapping + optional RAW ROI snap /
 * visual registration fallback. Pure computation, no Electron / DOM.
 */

const analytical = require('./analytical');
const lensCalib = require('./lens-calib');
const rawRoiSnap = require('./raw-roi-snap');
const registration = require('./registration');

/**
 * Compose the 3-layer mapping payload for a plan's `meta.viewToRaw`.
 *
 * @param {object} opts
 * @param {object} opts.develop Lightroom develop settings
 * @param {object} [opts.lcp] {k1,k2,k3}
 * @param {number} opts.viewWidth
 * @param {number} opts.viewHeight
 * @param {number} [opts.rawWidth]
 * @param {number} [opts.rawHeight]
 * @param {function} [opts.snap] optional ({x,y}) -> {x,y,ok} raw ROI snap hook
 * @param {object} [opts.registration] optional registerSimilarity() result
 */
function composeMapping(opts) {
  const o = opts || {};
  const base = analytical.buildMapping({
    develop: o.develop,
    lcp: o.lcp,
    viewWidth: o.viewWidth,
    viewHeight: o.viewHeight,
    rawWidth: o.rawWidth,
    rawHeight: o.rawHeight,
    source: o.source || (o.registration && o.registration.ok ? 'registration' : 'analytical'),
    confidence: o.confidence
  });
  if (o.registration && o.registration.ok) {
    base.registration = { scale: o.registration.scale, dx: o.registration.dx, dy: o.registration.dy, score: o.registration.score };
    base.confidence = Math.min(base.confidence, 0.85);
  }
  return base;
}

/**
 * Map every enabled spot of a plan into raw normalized coordinates.
 * Returns [{ id, raw: {x,y}, view: {x,y} }] (ellipse center or paint pin).
 */
function mapPlanToRaw(plan, develop, opts) {
  const o = opts || {};
  const out = [];
  const spots = plan && Array.isArray(plan.spots) ? plan.spots : [];
  for (let i = 0; i < spots.length; i++) {
    const sp = spots[i];
    if (!sp.enabled) continue;
    const v = sp.target.shape === 'paint'
      ? { x: sp.target.pinX, y: sp.target.pinY }
      : { x: sp.target.cx, y: sp.target.cy };
    const raw = analytical.viewToRawNorm(v, develop, o.lcp);
    out.push({ id: sp.id, view: v, raw: { x: raw.x, y: raw.y } });
  }
  return out;
}

function round6(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0;
}

/**
 * View-normalized -> Lightroom "develop space" normalized coordinates:
 * undo lens-correction warp (when a calibrated lens model is attached),
 * crop, crop-angle and upright, then apply the photo's Orientation so the
 * point lands on the full (uncropped) oriented frame, which is the space LrC
 * stores RetouchAreas coordinates in.
 *
 * opts (optional):
 *   rawWidth / rawHeight  stored pixel-array dimensions (enables pixel-space
 *                         crop straightening; without them a square frame is
 *                         assumed, which is only accurate for unit tests)
 *   lensModel             {cx,cy,aspect,a:[a0,a1,a2]} corrected->undistorted
 *                         preview warp fitted per photo by lens-calib.js
 */
function viewToLrNorm(pt, develop, lcp, opts) {
  const o = opts || {};
  const p0 = o.lensModel ? lensCalib.undistortNorm(pt, o.lensModel) : pt;
  const raw = analytical.viewToRawNorm(p0, develop, lcp, { rawWidth: o.rawWidth, rawHeight: o.rawHeight });
  const d = develop || {};
  const oriNum = analytical.parseOrientation(d.Orientation != null ? d.Orientation : d.orientation);
  const p = analytical.apply3(analytical.orientationMatrix(oriNum), raw.x, raw.y);
  return { x: p.x, y: p.y };
}

function localScale(x, y, r, develop, opts) {
  if (!(r > 0)) return 0;
  const c = viewToLrNorm({ x: x, y: y }, develop, null, opts);
  const px = viewToLrNorm({ x: x + r, y: y }, develop, null, opts);
  return Math.hypot(px.x - c.x, px.y - c.y);
}

/** Map one contract spot's target/source geometry from view space to LR develop space. */
function mapSpotToLr(spot, develop, opts) {
  const out = JSON.parse(JSON.stringify(spot));
  const m = function (x, y) { return viewToLrNorm({ x: x, y: y }, develop, null, opts); };
  const t = out.target || {};
  if (t.shape === 'paint') {
    const dabs = Array.isArray(t.dabs) ? t.dabs : [];
    t.dabs = dabs.map(function (d) {
      const p = m(Number(d.x) || 0, Number(d.y) || 0);
      const s = localScale(Number(d.x) || 0, Number(d.y) || 0, Number(d.r) || 0, develop, opts) || (Number(d.r) || 0);
      return Object.assign({}, d, { x: round6(p.x), y: round6(p.y), r: round6(s) });
    });
    if (t.pinX != null && t.pinY != null) {
      const pin = m(Number(t.pinX) || 0, Number(t.pinY) || 0);
      t.pinX = round6(pin.x);
      t.pinY = round6(pin.y);
    }
  } else {
    const cx = Number(t.cx) || 0;
    const cy = Number(t.cy) || 0;
    const r = Number(t.radius) || 0;
    const c = m(cx, cy);
    t.cx = round6(c.x);
    t.cy = round6(c.y);
    t.radius = round6(localScale(cx, cy, r, develop, opts) || r);
  }
  if (out.source && out.source.cx != null && out.source.cy != null) {
    const s0x = Number(out.source.cx) || 0;
    const s0y = Number(out.source.cy) || 0;
    if (out.source.radius != null) {
      out.source.radius = round6(localScale(s0x, s0y, Number(out.source.radius) || 0, develop, opts) || out.source.radius);
    }
    const s = m(s0x, s0y);
    out.source.cx = round6(s.x);
    out.source.cy = round6(s.y);
  }
  return out;
}

/**
 * Clone a plan with every spot transformed into Lightroom develop-space
 * coordinates. Returns the input plan unchanged when there is no develop
 * settings context (e.g. offline XMP path without a live session).
 */
function mapPlanToLr(plan, develop, opts) {
  const o = opts || {};
  if (!plan || !Array.isArray(plan.spots) || !develop || o.enabled === false) return plan;
  const cloned = Object.assign({}, plan, {
    spots: plan.spots.map(function (sp) { return mapSpotToLr(sp, develop, o); })
  });
  const metaExtra = { lrMapped: true };
  if (o.lensModel) metaExtra.lensCalib = { ncc: o.lensModel.ncc, maxDispPx: o.lensModel.maxDispPx, a: o.lensModel.a };
  if (o.rawWidth && o.rawHeight) metaExtra.rawSize = { width: o.rawWidth, height: o.rawHeight };
  cloned.meta = Object.assign({}, plan.meta || {}, metaExtra);
  return cloned;
}

module.exports = {
  analytical: analytical,
  lensCalib: lensCalib,
  rawRoiSnap: rawRoiSnap,
  registration: registration,
  composeMapping: composeMapping,
  mapPlanToRaw: mapPlanToRaw,
  viewToLrNorm: viewToLrNorm,
  localScale: localScale,
  mapSpotToLr: mapSpotToLr,
  mapPlanToLr: mapPlanToLr,
  // flat re-exports
  viewToRawNorm: analytical.viewToRawNorm,
  rawToViewNorm: analytical.rawToViewNorm,
  buildMapping: analytical.buildMapping,
  buildForward: analytical.buildForward,
  parseLcpDistortion: analytical.parseLcpDistortion,
  parseOrientation: analytical.parseOrientation
};
