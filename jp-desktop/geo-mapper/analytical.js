'use strict';

/**
 * geo-mapper · analytical.js
 *
 * Layer-1 coordinate mapper: ViewCoords (exported JPEG, normalized 0..1)
 * <-> RawNormalizedCoords (original RAW, normalized 0..1, sensor orientation).
 *
 * Forward model of Lightroom development (raw -> view):
 *   lens correction (.lcp Brown-Conrady) -> Orientation -> Upright 3x3 -> Crop + CropAngle
 * The inverse (`viewToRawNorm`) composes the inverses in reverse order.
 * Pure math: no AI, no DOM, no Electron.
 */

const IDENTITY3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function clamp01(v) { return clamp(v, 0, 1); }

function invert3x3(m) {
  const a = m[0], b = m[1], c = m[2];
  const d = m[3], e = m[4], f = m[5];
  const g = m[6], h = m[7], i = m[8];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) throw new Error('invert3x3: singular matrix');
  const inv = [
    A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det
  ];
  return inv;
}

function mul3(a, b) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return out;
}

function apply3(m, x, y) {
  const X = m[0] * x + m[1] * y + m[2];
  const Y = m[3] * x + m[4] * y + m[5];
  const W = m[6] * x + m[7] * y + m[8];
  const w = Math.abs(W) < 1e-12 ? 1e-12 : W;
  return { x: X / w, y: Y / w };
}

function rotateAround(m, cx, cy) {
  // returns transform T(p) = R(p - c) + c
  const c = Math.cos(m), s = Math.sin(m);
  return [c, -s, cx - c * cx + s * cy, s, c, cy - s * cx - c * cy, 0, 0, 1];
}

/* ---------- lens distortion (.lcp / XMP params) ---------- */

/**
 * Parse RadialDistortParam1..3 from an .lcp / camera raw XMP text.
 * @returns {{k1:number,k2:number,k3:number,focalLength?:number}}
 */
function parseLcpDistortion(text) {
  const t = String(text || '');
  const num = function (name) {
    const m = new RegExp(name + '\\s*=\\s*"?([-0-9.eE+]+)"?').exec(t) || new RegExp(name + '>([-0-9.eE+]+)<').exec(t);
    return m ? Number(m[1]) : 0;
  };
  return {
    k1: num('RadialDistortParam1') || 0,
    k2: num('RadialDistortParam2') || 0,
    k3: num('RadialDistortParam3') || 0
  };
}

/** raw -> ideal (distortion corrected) radial model, normalized around (0.5,0.5). */
function distortPoint(p, lcp) {
  if (!lcp || (!lcp.k1 && !lcp.k2 && !lcp.k3)) return p;
  const dx = p.x - 0.5, dy = p.y - 0.5;
  const r2 = dx * dx + dy * dy;
  const scale = 1 + lcp.k1 * r2 + lcp.k2 * r2 * r2 + lcp.k3 * r2 * r2 * r2;
  return { x: 0.5 + dx * scale, y: 0.5 + dy * scale };
}

/** inverse of distortPoint by Newton iteration on the radial scale. */
function undistortRadial(r, lcp) {
  if (!lcp || (!lcp.k1 && !lcp.k2 && !lcp.k3)) return r;
  let rn = r;
  for (let i = 0; i < 12; i++) {
    const r2 = rn * rn;
    const f = rn * (1 + lcp.k1 * r2 + lcp.k2 * r2 * r2 + lcp.k3 * r2 * r2 * r2) - r;
    const df = 1 + 3 * lcp.k1 * r2 + 5 * lcp.k2 * r2 * r2 + 7 * lcp.k3 * r2 * r2 * r2;
    if (Math.abs(df) < 1e-12) break;
    const next = rn - f / df;
    if (Math.abs(next - rn) < 1e-12) { rn = next; break; }
    rn = next;
  }
  return rn;
}

function undistortPoint(p, lcp) {
  if (!lcp || (!lcp.k1 && !lcp.k2 && !lcp.k3)) return p;
  const dx = p.x - 0.5, dy = p.y - 0.5;
  const r = Math.hypot(dx, dy);
  if (r < 1e-9) return { x: p.x, y: p.y };
  const rn = undistortRadial(r, lcp);
  return { x: 0.5 + dx * (rn / r), y: 0.5 + dy * (rn / r) };
}

/* ---------- orientation ---------- */

/**
 * Normalise the Orientation value found in Lightroom develop settings.
 * LrC exposes either an EXIF number (1..8) or a two-letter string naming the
 * mapped corners: AB = 0°, BC = 90° CW, CD = 180°, DA = 270° CW, with
 * BA / CB / DC / AD the mirrored variants. Previously Number("AB") became NaN
 * and silently fell back to 1, which broke portrait / rotated photos.
 */
const ORIENTATION_STRINGS = {
  AB: 1, BA: 2, CD: 3, DC: 4.5, // DC handled explicitly below
  BC: 6, CB: 5, DA: 8, AD: 7
};
function parseOrientation(v) {
  if (v == null) return 1;
  if (typeof v === 'number') return (Number.isFinite(v) && v >= 1 && v <= 8) ? Math.round(v) : 1;
  const s = String(v).trim().toUpperCase();
  if (/^[1-8]$/.test(s)) return Number(s);
  if (s === 'DC') return 4;
  return ORIENTATION_STRINGS[s] || 1;
}


/** LR Orientation (1..8) applied to raw pixel grid (normalized coords). Returns forward map raw->oriented. */
function orientationMatrix(orientation) {
  const o = Number(orientation) || 1;
  switch (o) {
    case 2: return [-1, 0, 1, 0, 1, 0, 0, 0, 1];               // flip H
    case 3: return [-1, 0, 1, 0, -1, 1, 0, 0, 1];              // rotate 180
    case 4: return [1, 0, 0, 0, -1, 1, 0, 0, 1];               // flip V
    case 5: return [0, 1, 0, 1, 0, 0, 0, 0, 1];                // transpose
    case 6: return [0, -1, 1, 1, 0, 0, 0, 0, 1];               // rotate 90 CW
    case 7: return [0, -1, 1, -1, 0, 1, 0, 0, 1];              // transverse
    case 8: return [0, 1, 0, -1, 0, 1, 0, 0, 1];               // rotate 270 CW
    default: return IDENTITY3.slice();
  }
}

/* ---------- develop settings parsing ---------- */

function parseUprightMatrix(develop) {
  const d = develop || {};
  const keys = ['UprightTransform_0', 'UprightTransform_1', 'UprightTransform_2', 'UprightTransform_3',
    'UprightTransform_4', 'UprightTransform_5', 'UprightTransform_6', 'UprightTransform_7', 'UprightTransform_8'];
  if (dd(develop, keys[0]) == null) return null;
  const m = keys.map(function (k) { return Number(develop[k]) || 0; });
  if (Math.abs(m[8]) < 1e-9 && Math.abs(m[0]) < 1e-9) return null;
  return m;
}

function dd(obj, key) {
  if (!obj) return undefined;
  if (obj[key] !== undefined) return obj[key];
  const lower = key.charAt(0).toLowerCase() + key.slice(1);
  if (obj[lower] !== undefined) return obj[lower];
  const upper = key.toUpperCase();
  if (obj[upper] !== undefined) return obj[upper];
  return undefined;
}

/**
 * Resolve the oriented-frame pixel dimensions used by Lightroom's develop
 * coordinate system (the space Crop* and RetouchAreas coordinates live in).
 * For 90°/270° orientations the visual (oriented) frame swaps the stored
 * pixel-array dimensions.
 */
function resolveOrientedDims(develop, opts) {
  const o = opts || {};
  const d = develop || {};
  const ori = parseOrientation(dd(d, 'Orientation') != null ? dd(d, 'Orientation') : dd(d, 'orientation'));
  let w = Number(o.rawWidth) || 0;
  let h = Number(o.rawHeight) || 0;
  if (!(w > 0 && h > 0)) return { width: 1, height: 1, orientation: ori, known: false };
  if (ori >= 5) { const t = w; w = h; h = t; }
  return { width: w, height: h, orientation: ori, known: true };
}

/**
 * Lightroom crop + straighten geometry, following johnrellis' reverse-engineered
 * model (Adobe community "SDK: Computing the corners of a crop rectangle"):
 *   - CropLeft/Top/Right/Bottom + CropAngle describe a rectangle in the
 *     develop coordinate system (normalized 0..1, y down, oriented frame).
 *   - The actual cropped region is that rectangle rotated around its own centre
 *     by `angle` in PIXEL space; the exported preview displays the rotated
 *     rectangle upright (un-rotated).
 * The forward map developNorm -> viewNorm is affine, so we return both the
 * point functions and the equivalent 3x3 matrix.
 */
function makeCropMapper(cropLeft, cropTop, cropRight, cropBottom, cropAngleDeg, dimX, dimY) {
  const a = -cropAngleDeg * Math.PI / 180; // johnrellis code angle (CCW positive in y-up math)
  const uld = { x: cropLeft * dimX, y: (1 - cropTop) * dimY };
  const lrd = { x: cropRight * dimX, y: (1 - cropBottom) * dimY };
  const cd = { x: (uld.x + lrd.x) / 2, y: (uld.y + lrd.y) / 2 };
  const rot = function (p, c, ang) {
    const cs = Math.cos(ang), sn = Math.sin(ang);
    const dx = p.x - c.x, dy = p.y - c.y;
    return { x: c.x + dx * cs - dy * sn, y: c.y + dx * sn + dy * cs };
  };
  const uuld = rot(uld, cd, -a);
  const ulrd = rot(lrd, cd, -a);
  const x0 = Math.min(uuld.x, ulrd.x), x1 = Math.max(uuld.x, ulrd.x);
  const y0 = Math.min(uuld.y, ulrd.y), y1 = Math.max(uuld.y, ulrd.y);
  const w = x1 - x0, h = y1 - y0;
  if (!(w > 1e-9 && h > 1e-9)) return null;
  const fwd = function (D) {
    const P = { x: D.x * dimX, y: (1 - D.y) * dimY };
    const Q = rot(P, cd, -a);
    return { x: (Q.x - x0) / w, y: (y1 - Q.y) / h };
  };
  const inv = function (v) {
    const Q = { x: x0 + v.x * w, y: y1 - v.y * h };
    const P = rot(Q, cd, a);
    return { x: P.x / dimX, y: 1 - P.y / dimY };
  };
  return { fwd: fwd, inv: inv, rect: { widthRawPx: w, heightRawPx: h, x0: x0, y0: y0, x1: x1, y1: y1, cd: cd, angle: cropAngleDeg } };
}

/**
 * Build the forward matrix (raw stored-array norm -> view norm) from Lightroom
 * develop settings.
 * develop fields used: Orientation, CropLeft/Top/Right/Bottom, CropAngle,
 * UprightTransform_0..8 (or uprightMatrix array), and optional lcp {k1,k2,k3}.
 * opts.rawWidth / opts.rawHeight: stored pixel-array dimensions; needed so the
 * crop straightening rotates in real pixel space (normalized-space rotation is
 * only correct for square images and produced up to ~30px drift on 3:2 photos).
 * When omitted, a square frame is assumed (rotation degenerates to the old
 * normalized-space behaviour, kept for unit tests / callers without metadata).
 */
function buildForward(develop, lcp, opts) {
  const d = develop || {};
  const dims = resolveOrientedDims(d, opts);
  const orientation = dims.orientation;
  const cropLeft = Number(dd(d, 'CropLeft') == null ? 0 : dd(d, 'CropLeft'));
  const cropTop = Number(dd(d, 'CropTop') == null ? 0 : dd(d, 'CropTop'));
  const cropRight = Number(dd(d, 'CropRight') == null ? 1 : dd(d, 'CropRight'));
  const cropBottom = Number(dd(d, 'CropBottom') == null ? 1 : dd(d, 'CropBottom'));
  const cropAngle = Number(dd(d, 'CropAngle')) || 0; // degrees, clockwise positive
  const uprightM = Array.isArray(d.uprightMatrix) ? d.uprightMatrix.slice(0, 9) : parseUprightMatrix(d);
  const lp = lcp || d.lcp || null;

  const ori = orientationMatrix(orientation);
  const upright = uprightM || IDENTITY3.slice();
  const cw = cropRight - cropLeft, ch = cropBottom - cropTop;
  if (!(cw > 1e-6 && ch > 1e-6)) return { matrix: IDENTITY3.slice(), orientation: orientation, lcp: lp, crop: null, order: 'identity' };
  // crop straightening + rect normalisation, performed in oriented pixel space
  const cm = makeCropMapper(cropLeft, cropTop, cropRight, cropBottom, cropAngle, dims.width, dims.height);
  if (!cm) return { matrix: IDENTITY3.slice(), orientation: orientation, lcp: lp, crop: null, order: 'identity' };
  const f0 = cm.fwd({ x: 0, y: 0 }), fx = cm.fwd({ x: 1, y: 0 }), fy = cm.fwd({ x: 0, y: 1 });
  const cropM = [fx.x - f0.x, fy.x - f0.x, f0.x, fx.y - f0.y, fy.y - f0.y, f0.y, 0, 0, 1];
  // raw(stored norm) -> ori -> upright -> crop geometry
  const linear = mul3(cropM, mul3(upright, ori));
  return {
    matrix: linear,
    orientation: orientation,
    lcp: lp,
    dims: { orientedWidth: dims.width, orientedHeight: dims.height, known: dims.known },
    crop: { left: cropLeft, top: cropTop, right: cropRight, bottom: cropBottom, angle: cropAngle, rawRectW: cm.rect.widthRawPx, rawRectH: cm.rect.heightRawPx }
  };
}

/**
 * Map a view-space normalized point to raw-space normalized coordinates
 * (stored pixel array, y down). Applies the inverse linear matrix, then the
 * inverse lens distortion.
 */
function viewToRawNorm(pt, develop, lcp, opts) {
  const fwd = buildForward(develop, lcp, opts);
  const inv = invert3x3(fwd.matrix);
  const rawIdeal = apply3(inv, pt.x, pt.y);
  // orientation + upright were applied to the ideal (undistorted) frame; distort back to raw sensor px
  const raw = fwd.lcp ? distortPoint(rawIdeal, fwd.lcp) : rawIdeal;
  return { x: raw.x, y: raw.y, matrix: inv, forward: fwd.matrix };
}

function rawToViewNorm(pt, develop, lcp, opts) {
  const fwd = buildForward(develop, lcp, opts);
  const ideal = fwd.lcp ? distortPoint(pt, fwd.lcp) : pt;
  const v = apply3(fwd.matrix, ideal.x, ideal.y);
  return { x: v.x, y: v.y };
}

/** Convert pixel coordinates in the rendered view (width/height) to raw normalized. */
function viewPxToRawNorm(px, py, viewWidth, viewHeight, develop, lcp, opts) {
  return viewToRawNorm({ x: px / viewWidth, y: py / viewHeight }, develop, lcp, opts);
}

/** Convert raw normalized to pixel coordinates in the rendered view. */
function rawNormToViewPx(pt, viewWidth, viewHeight, develop, lcp, opts) {
  const v = rawToViewNorm(pt, develop, lcp, opts);
  return { x: v.x * viewWidth, y: v.y * viewHeight };
}

/**
 * Validate / attach a mapping payload to a RepairPlan (`meta.viewToRaw`).
 */
function buildMapping(options) {
  const o = options || {};
  const develop = o.develop || {};
  const fwd = buildForward(develop, o.lcp || develop.lcp, { rawWidth: o.rawWidth, rawHeight: o.rawHeight });
  return {
    protocolVersion: '1',
    source: o.source || 'analytical',
    viewSize: { width: o.viewWidth || 0, height: o.viewHeight || 0 },
    rawSize: { width: o.rawWidth || 0, height: o.rawHeight || 0 },
    orientation: fwd.orientation,
    crop: fwd.crop,
    dims: fwd.dims || null,
    matrixViewToRaw: invert3x3(fwd.matrix),
    lcp: fwd.lcp || null,
    confidence: o.confidence == null ? 1 : o.confidence
  };
}

module.exports = {
  IDENTITY3,
  invert3x3,
  mul3,
  apply3,
  parseLcpDistortion,
  distortPoint,
  undistortPoint,
  orientationMatrix,
  parseOrientation,
  parseUprightMatrix,
  resolveOrientedDims,
  makeCropMapper,
  buildForward,
  viewToRawNorm,
  rawToViewNorm,
  viewPxToRawNorm,
  rawNormToViewPx,
  buildMapping
};
