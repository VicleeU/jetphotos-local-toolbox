'use strict';

/**
 * dust-engine · edge-shape.js
 *
 * Turns a sky-side dust spot that touches the aircraft / ground forbidden mask
 * into an LR-native `Mask/Paint` dab chain (crescent / half-disc shapes),
 * strictly staying outside the forbidden mask (zero aircraft intrusion).
 */

const { DEFAULTS } = require('./contracts');
const { distanceToFeature } = require('./segmenter');

/**
 * Build a dab chain covering `disk(cx,cy,R) \ forbidden`.
 * All coordinates are pixels in the same space as `forbidden`.
 *
 * @returns {{dabs:Array<{x:number,y:number,r:number}>, pinX:number, pinY:number, coverage:number, safeArea:number}|null}
 */
function buildDabs(opts) {
  const o = opts || {};
  const w = o.width | 0, h = o.height | 0;
  const forbidden = o.forbidden;
  if (!w || !h || !forbidden || forbidden.length !== w * h) throw new Error('buildDabs: invalid mask');
  const cx = Number(o.cx), cy = Number(o.cy), r0 = Number(o.r);
  if (!(r0 > 0)) return null;
  const feather = o.feather == null ? DEFAULTS.featherEdge : o.feather;
  const grow = 1 + DEFAULTS.dabFeatherGrowth * feather;
  const maxDabs = Math.max(1, o.maxDabs || DEFAULTS.maxDabs);
  const stepFactor = o.stepFactor || DEFAULTS.dabStepFactor;
  const R = r0 * 1.12;
  const pad = Math.ceil(R + 4);
  const x0 = Math.max(0, Math.floor(cx - pad)), x1 = Math.min(w - 1, Math.ceil(cx + pad));
  const y0 = Math.max(0, Math.floor(cy - pad)), y1 = Math.min(h - 1, Math.ceil(cy + pad));
  const rw = x1 - x0 + 1, rh = y1 - y0 + 1;
  if (rw <= 2 || rh <= 2) return null;

  // safe region inside the disk, excluding the forbidden mask
  const safe = new Uint8Array(rw * rh);
  const R2 = R * R;
  let safeArea = 0;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const gx = x0 + x, gy = y0 + y;
      const dx = gx - cx, dy = gy - cy;
      if (dx * dx + dy * dy > R2) continue;
      if (forbidden[gy * w + gx]) continue;
      safe[y * rw + x] = 1;
      safeArea++;
    }
  }
  if (safeArea === 0) return null;

  // distance (px) from each safe pixel to the boundary of the safe region
  // (= distance to the nearest non-safe pixel: forbidden area or outside disk)
  const outside = new Uint8Array(rw * rh);
  for (let i = 0; i < rw * rh; i++) outside[i] = safe[i] ? 0 : 1;
  const dist = distanceToFeature(outside, rw, rh);
  const covered = new Uint8Array(rw * rh);
  const dabs = [];
  let coveredCount = 0;

  for (let iter = 0; iter < maxDabs * 4 && dabs.length < maxDabs; iter++) {
    let bestI = -1, bestScore = 0;
    for (let i = 0; i < rw * rh; i++) {
      if (!safe[i] || covered[i]) continue;
      // score: distance to safe boundary, slightly penalising already-near dabs
      const s = dist[i];
      if (s > bestScore) { bestScore = s; bestI = i; }
    }
    if (bestI < 0 || bestScore < 0.6) break;
    const bx = (bestI % rw) + x0, by = Math.floor(bestI / rw) + y0;
    let rad = bestScore / grow;
    rad = Math.min(rad, R * 0.9);
    if (rad < 0.6) break;
    // keep a sub-pixel gap to the forbidden boundary so that the feather-grown
    // dab disk can never touch an aircraft pixel
    const SAFE_GAP_PX = 0.75;
    rad = Math.min(rad, Math.max(0.6, (bestScore - SAFE_GAP_PX) / grow));
    if (rad < 0.6) break;
    const dab = { x: bx, y: by, r: Math.max(0.6, rad) };
    dabs.push(dab);
    // mark covered (radius * 1.05) within the ROI
    const coverR = dab.r * 1.05;
    const cr2 = coverR * coverR;
    const px0 = Math.max(0, Math.floor(bx - coverR - x0)), px1 = Math.min(rw - 1, Math.ceil(bx + coverR - x0));
    const py0 = Math.max(0, Math.floor(by - coverR - y0)), py1 = Math.min(rh - 1, Math.ceil(by + coverR - y0));
    for (let y = py0; y <= py1; y++) {
      for (let x = px0; x <= px1; x++) {
        const dx = x + x0 - bx, dy = y + y0 - by;
        if (dx * dx + dy * dy <= cr2) {
          if (safe[y * rw + x] && !covered[y * rw + x]) { covered[y * rw + x] = 1; coveredCount++; }
        }
      }
    }
  }
  if (!dabs.length) return null;

  // pin = coverage-weighted centroid of dabs
  let sx = 0, sy = 0, sw = 0;
  dabs.forEach(function (d) { const wgt = d.r * d.r; sx += d.x * wgt; sy += d.y * wgt; sw += wgt; });
  return {
    dabs: dabs,
    pinX: sx / Math.max(1e-6, sw),
    pinY: sy / Math.max(1e-6, sw),
    coverage: coveredCount / Math.max(1, safeArea),
    safeArea: safeArea
  };
}

/** Number of pixels inside the dab disks (grown by feather safety factor) that fall on forbidden. */
function countIntrusion(dabs, forbidden, width, height, feather) {
  const grow = 1 + DEFAULTS.dabFeatherGrowth * (feather == null ? DEFAULTS.featherEdge : feather);
  let intrusion = 0;
  (dabs || []).forEach(function (d) {
    const rr = d.r * grow;
    const x0 = Math.max(0, Math.floor(d.x - rr)), x1 = Math.min(width - 1, Math.ceil(d.x + rr));
    const y0 = Math.max(0, Math.floor(d.y - rr)), y1 = Math.min(height - 1, Math.ceil(d.y + rr));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - d.x, dy = y - d.y;
        if (dx * dx + dy * dy <= rr * rr && forbidden[y * width + x]) intrusion++;
      }
    }
  });
  return intrusion;
}

/** Does the translated dab shape stay entirely on clean allowed area (no forbidden, no other spots)? */
function dabsShiftValid(dabs, dx, dy, opts) {
  const o = opts || {};
  const w = o.width | 0, h = o.height | 0;
  const forbidden = o.forbidden || new Uint8Array(w * h);
  const spots = o.spots || [];
  for (let i = 0; i < dabs.length; i++) {
    const d = dabs[i];
    const nx = d.x + dx, ny = d.y + dy;
    const x0 = Math.max(0, Math.floor(nx - d.r)), x1 = Math.min(w - 1, Math.ceil(nx + d.r));
    const y0 = Math.max(0, Math.floor(ny - d.r)), y1 = Math.min(h - 1, Math.ceil(ny + d.r));
    if (x0 < 0 || y0 < 0 || x1 >= w || y1 >= h) return false;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const ddx = x - nx, ddy = y - ny;
        if (ddx * ddx + ddy * ddy > d.r * d.r) continue;
        if (forbidden[y * w + x]) return false;
        for (let s = 0; s < spots.length; s++) {
          const sp = spots[s];
          if (!sp || sp === o.self) continue;
          const sd = Math.hypot(x - sp.x, y - sp.y);
          if (sd < (sp.r || 0)) return false;
        }
      }
    }
  }
  return true;
}

/** Scan a shift (dx,dy) along the sky direction that keeps the shape valid. */
function chooseDabSourceShift(dabs, opts) {
  const o = opts || {};
  const w = o.width | 0, h = o.height | 0;
  const forbidden = o.forbidden || new Uint8Array(w * h);
  const spots = o.spots || [];
  const maxDist = o.maxDist || o.radiusPx * (o.maxDistFactor || DEFAULTS.sourceEdgeMaxDistFactor);
  let cx = 0, cy = 0;
  dabs.forEach(function (d) { cx += d.x; cy += d.y; });
  cx /= Math.max(1, dabs.length); cy /= Math.max(1, dabs.length);
  // preferred direction: away from the nearest forbidden pixel
  let nearX = cx, nearY = cy, found = false;
  const searchR = Math.ceil((o.radiusPx || 10) * 2);
  outer: for (let r = 1; r <= searchR; r++) {
    for (let a = 0; a < 36; a++) {
      const ang = (a / 36) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(ang) * r), y = Math.round(cy + Math.sin(ang) * r);
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (forbidden[y * w + x]) { nearX = x; nearY = y; found = true; break outer; }
    }
  }
  let baseAng = -Math.PI / 2; // default: up
  if (found) baseAng = Math.atan2(cy - nearY, cx - nearX);
  const best = [];
  const angles = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4, Math.PI];
  for (let k = 0; k < angles.length; k++) {
    const ang = baseAng + angles[k];
    for (let dist = Math.max(8, (o.radiusPx || 10) * 2.2); dist <= maxDist; dist += Math.max(4, (o.radiusPx || 10) * 0.6)) {
      const dx = Math.round(Math.cos(ang) * dist), dy = Math.round(Math.sin(ang) * dist);
      if (dabsShiftValid(dabs, dx, dy, { width: w, height: h, forbidden: forbidden, spots: spots, self: o.self })) {
        best.push({ dx: dx, dy: dy, sx: cx + dx, sy: cy + dy, dist: dist });
        break;
      }
    }
  }
  if (!best.length) return null;
  best.sort(function (a, b) { return a.dist - b.dist; });
  return best[0];
}

module.exports = { buildDabs, countIntrusion, dabsShiftValid, chooseDabSourceShift };
