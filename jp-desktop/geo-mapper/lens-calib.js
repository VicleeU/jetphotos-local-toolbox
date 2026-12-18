'use strict';

/**
 * geo-mapper · lens-calib.js
 *
 * Runtime lens-correction calibration (pure JS, no sharp / Electron).
 *
 * Lightroom renders the preview with the photo's lens corrections applied
 * (embedded "Camera Settings" profile, .lcp file, or manual distortion).
 * That warp is not exposed through the SDK and varies per lens / focal
 * length, so we measure it per photo instead of hardcoding a profile:
 *
 *   1. The plug-in exports a second preview of the same photo / crop with
 *      lens corrections temporarily disabled ("undistorted reference" U).
 *   2. We register the corrected preview C against U:
 *        a) band-pass both luma planes (removes vignette / brightness drift
 *           so only edges / texture drive the match);
 *        b) template-match every textured patch of C inside U (search window
 *           +-4.5% of width, NCC gated + peak-sharpness gated);
 *        c) robustly fit a radial polynomial warp to the patch correspondences:
 *              q = c + (1 + b0 + a1 r^2 + a2 r^4) (p - c),   r = |p - c| / W
 *           where p is in C (corrected preview, width-normalised coords) and q
 *           is the matching location in U (uncorrected preview).
 *           This is the inverse of LR's correction warp: corrected -> uncorrected.
 *      Patch matching is used instead of a single global correlation because
 *      smooth sky + vignette gradients give the global cost false minima
 *      (measured on DSC_5165: true warp ~5 px, global NCC fit drifted to 170 px).
 *   3. `viewToLrNorm` maps the undistorted point q through the exact
 *      pixel-space crop/straighten geometry into develop-space RetouchAreas
 *      coordinates. Radius scaling uses the same composed mapping.
 */

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

/** RGB(A) image -> luma plane; channel count is inferred from the buffer size. */
function toLuma(img) {
  const w = img.width, h = img.height, d = img.data;
  const ch = img.channels != null ? img.channels : Math.round(d.length / (w * h));
  const out = new Float32Array(w * h);
  if (ch >= 4) {
    for (let i = 0, j = 0; i < w * h; i++, j += ch) out[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  } else if (ch === 3) {
    for (let i = 0, j = 0; i < w * h; i++, j += 3) out[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  } else if (ch === 1) {
    for (let i = 0; i < w * h; i++) out[i] = d[i];
  } else {
    for (let i = 0, j = 0; i < w * h; i++, j += ch) out[i] = d[j];
  }
  return out;
}

/** box blur to suppress grain / JPEG noise. */
function boxBlur(L, W, H, r) {
  const rr = r == null ? 1 : r;
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  const win = 2 * rr + 1;
  for (let y = 0; y < H; y++) {
    let acc = 0;
    for (let x = -rr; x <= rr; x++) acc += L[y * W + clamp(x, 0, W - 1)];
    for (let x = 0; x < W; x++) {
      tmp[y * W + x] = acc / win;
      acc += L[y * W + clamp(x + rr + 1, 0, W - 1)] - L[y * W + clamp(x - rr, 0, W - 1)];
    }
  }
  for (let x = 0; x < W; x++) {
    let acc = 0;
    for (let y = -rr; y <= rr; y++) acc += tmp[clamp(y, 0, H - 1) * W + x];
    for (let y = 0; y < H; y++) {
      out[y * W + x] = acc / win;
      acc += tmp[clamp(y + rr + 1, 0, H - 1) * W + x] - tmp[clamp(y - rr, 0, H - 1) * W + x];
    }
  }
  return out;
}

/** high-pass: removes smooth illumination / vignetting differences. */
function bandpass(L, W, H, r) {
  const B = boxBlur(L, W, H, r);
  const o = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) o[i] = L[i] - B[i];
  return o;
}

/* ---------- textured patch correspondences ---------- */

/**
 * Match textured patches of C (band-passed luma bc) inside U (band-passed bu).
 * Both planes are W x H. Returns [{ px, py, qx, qy, ncc }] in width-normalised
 * coordinates (x/W, y/W) where q is the location in U matching p in C.
 */
function collectMatches(bc, bu, W, H) {
  const half = Math.max(8, Math.round(W / 110));
  const stride = Math.max(12, Math.round(W / 56));
  const S = Math.max(12, Math.round(W * 0.045 / 2) * 2);
  const margin = half + S + 2;
  const cands = [];
  for (let cy = margin; cy <= H - margin; cy += stride) {
    for (let cx = margin; cx <= W - margin; cx += stride) {
      let e = 0;
      for (let y = -half; y <= half; y += 2) for (let x = -half; x <= half; x += 2) {
        const v = bc[(cy + y) * W + cx + x];
        e += v * v;
      }
      cands.push({ cx: cx, cy: cy, e: e });
    }
  }
  if (cands.length < 12) return [];
  const sortedE = cands.map(function (c) { return c.e; }).sort(function (a, b) { return a - b; });
  const q90 = sortedE[Math.floor(sortedE.length * 0.9)] || 0;
  const thr = Math.max(1e-6, q90 * 0.16);
  const picks = cands.filter(function (c) { return c.e >= thr; }).sort(function (a, b) { return b.e - a.e; }).slice(0, 160);
  if (picks.length < 8) return [];

  const matches = [];
  const SP = 2; // sample step inside the coarse search
  for (let pi = 0; pi < picks.length; pi++) {
    const cx = picks[pi].cx, cy = picks[pi].cy;
    // sample grid offsets (step 2 inside the patch)
    const offs = [];
    for (let y = -half; y <= half; y += SP) for (let x = -half; x <= half; x += SP) offs.push([x, y]);
    const n = offs.length;
    const vals = new Float32Array(n);
    let sc = 0, sc2 = 0;
    for (let k = 0; k < n; k++) {
      const v = bc[(cy + offs[k][1]) * W + cx + offs[k][0]];
      vals[k] = v; sc += v; sc2 += v * v;
    }
    const mc = sc / n, vc = sc2 / n - mc * mc;
    if (vc < 1e-3) continue;

    const nccAt = function (dx, dy) {
      let su = 0, su2 = 0, dot = 0;
      for (let k = 0; k < n; k++) {
        const u = bu[(cy + offs[k][1] + dy) * W + cx + offs[k][0] + dx];
        dot += (vals[k] - mc) * u; su += u; su2 += u * u;
      }
      const mu = su / n, vu = su2 / n - mu * mu;
      if (vu < 1e-3) return -2;
      return (dot / n) / Math.sqrt(vc * vu);
    };

    let best = { ncc: -2, dx: 0, dy: 0 };
    for (let dy = -S; dy <= S; dy += 2) {
      for (let dx = -S; dx <= S; dx += 2) {
        const v = nccAt(dx, dy);
        if (v > best.ncc) best = { ncc: v, dx: dx, dy: dy };
      }
    }
    if (best.ncc < 0.70) continue;
    for (let dy = best.dy - 2; dy <= best.dy + 2; dy += 1) {
      for (let dx = best.dx - 2; dx <= best.dx + 2; dx += 1) {
        const v = nccAt(dx, dy);
        if (v > best.ncc) best = { ncc: v, dx: dx, dy: dy };
      }
    }
    if (best.ncc < 0.82) continue;
    // peak sharpness: a shifted neighbour (±7 px) must be clearly worse
    const ring = Math.max(5, Math.round(W / 230));
    const nN = Math.max(
      nccAt(best.dx + ring, best.dy), nccAt(best.dx - ring, best.dy),
      nccAt(best.dx, best.dy + ring), nccAt(best.dx, best.dy - ring));
    if (nN > best.ncc - 0.02) continue;

    matches.push({
      px: cx / W, py: cy / W,
      qx: (cx + best.dx) / W, qy: (cy + best.dy) / W,
      ncc: best.ncc
    });
  }
  return matches;
}

/* ---------- robust radial warp fit ---------- */

/** Solve a small dense linear system A x = b (Gaussian elimination with partial pivoting). */
function solveLinear(A, b) {
  const n = b.length;
  const M = A.map(function (row, i) { return row.concat([b[i]]); });
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-15) return null;
    if (piv !== c) { const t = M[piv]; M[piv] = M[c]; M[c] = t; }
    const d = M[c][c];
    for (let k = c; k <= n; k++) M[c][k] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (!f) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map(function (row) { return row[n]; });
}

/**
 * Levenberg-Marquardt fit of p=[cx,cy,b0,a1,a2] to the matches, with Huber
 * reweighting (in px). Matches are in width-normalised coordinates.
 */
function fitRadialLM(pts, p0, W, huberPx, iters) {
  const n = pts.length;
  let p = p0.slice();
  let lambda = 1e-3;
  function resid(pv, i) {
    const cx = pv[0], cy = pv[1], b0 = pv[2], a1 = pv[3], a2 = pv[4];
    const dx = pts[i].px - cx, dy = pts[i].py - cy;
    const r2 = dx * dx + dy * dy;
    const s = 1 + b0 + a1 * r2 + a2 * r2 * r2;
    return [cx + s * dx - pts[i].qx, cy + s * dy - pts[i].qy];
  }
  function costAt(pv, weighted) {
    let c = 0;
    for (let i = 0; i < n; i++) {
      const r = resid(pv, i);
      const e = Math.hypot(r[0], r[1]) * W;
      const w = weighted ? (e <= huberPx ? 1 : huberPx / e) : 1;
      c += w * (r[0] * r[0] + r[1] * r[1]);
    }
    return c;
  }
  let cost = costAt(p, true);
  const h = 1e-5;
  for (let it = 0; it < iters; it++) {
    const A = [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0]];
    const g = [0, 0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      const r0 = resid(p, i);
      const e = Math.hypot(r0[0], r0[1]) * W;
      const w = e <= huberPx ? 1 : huberPx / e;
      const J = [];
      for (let k = 0; k < 5; k++) {
        const q = p.slice(); q[k] += h;
        const r1 = resid(q, i);
        J.push([(r1[0] - r0[0]) / h, (r1[1] - r0[1]) / h]);
      }
      for (let a = 0; a < 5; a++) {
        for (let b = 0; b < 5; b++) A[a][b] += w * (J[a][0] * J[b][0] + J[a][1] * J[b][1]);
        g[a] += w * (J[a][0] * r0[0] + J[a][1] * r0[1]);
      }
    }
    let accepted = false;
    for (let tries = 0; tries < 8; tries++) {
      const Ad = A.map(function (row, i) { return row.slice(); });
      for (let i = 0; i < 5; i++) Ad[i][i] = Ad[i][i] * (1 + lambda) + 1e-12;
      const dp = solveLinear(Ad, g.map(function (v) { return -v; }));
      if (!dp) { lambda *= 4; continue; }
      const cand = p.map(function (v, k) { return v + dp[k]; });
      const c2 = costAt(cand, true);
      if (c2 < cost) { p = cand; cost = c2; lambda = Math.max(1e-7, lambda * 0.5); accepted = true; break; }
      lambda *= 4;
    }
    if (!accepted) break;
    if (lambda >= 1e6) break;
  }
  return p;
}

/**
 * Fit the corrected->undistorted warp from the two preview images.
 * @param {object} corrected RGBA preview WITH lens correction {width,height,data}
 * @param {object} undistorted RGBA reference WITHOUT lens correction
 * @param {{cx?:number, cy?:number}} [opts] initial optical-centre guess in view-normalised coords (x/W, y/H)
 * @returns {{ok:boolean, model?:object, error?:string}}
 */
function fitLensWarp(corrected, undistorted, opts) {
  const o = opts || {};
  if (!corrected || !undistorted || !corrected.data || !undistorted.data) return { ok: false, error: 'missing_image' };
  const W = corrected.width, H = corrected.height;
  if (!(W > 0 && H > 0) || undistorted.width !== W || undistorted.height !== H) return { ok: false, error: 'size_mismatch' };
  if (W < 400 || H < 300) return { ok: false, error: 'image_too_small' };
  const aspect = W / H;
  const r = Math.max(3, Math.round(W / 200));
  const bc = bandpass(boxBlur(toLuma(corrected), W, H, 1), W, H, r);
  const bu = bandpass(boxBlur(toLuma(undistorted), W, H, 1), W, H, r);

  const matches = collectMatches(bc, bu, W, H);
  if (matches.length < 10) return { ok: false, error: 'insufficient_features' };

  const cx0 = o.cx != null ? Number(o.cx) : 0.5;
  const cy0 = (o.cy != null ? Number(o.cy) / aspect : 0.5 / aspect);
  let p = [cx0, cy0, 0, 0, 0];
  let pts = matches;
  // robust stages: loose Huber -> drop gross outliers -> tight Huber
  const stages = [[4, 25, 0], [2, 25, 0], [1.5, 25, 1]];
  for (let si = 0; si < stages.length; si++) {
    const st = stages[si];
    p = fitRadialLM(pts, p, W, st[0], st[1]);
    if (st[2]) {
      const kept = pts.filter(function (pt) {
        const cx = p[0], cy = p[1], b0 = p[2], a1 = p[3], a2 = p[4];
        const dx = pt.px - cx, dy = pt.py - cy;
        const r2 = dx * dx + dy * dy; const s = 1 + b0 + a1 * r2 + a2 * r2 * r2;
        return Math.hypot(cx + s * dx - pt.qx, cy + s * dy - pt.qy) * W <= 6;
      });
      if (kept.length >= 8) pts = kept;
    }
  }

  // residual stats over inliers + mean patch NCC
  let s0 = 0, cnt = 0, mx = 0, nccSum = 0;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    const cx = p[0], cy = p[1], b0 = p[2], a1 = p[3], a2 = p[4];
    const dx = pt.px - cx, dy = pt.py - cy;
    const r2 = dx * dx + dy * dy; const s = 1 + b0 + a1 * r2 + a2 * r2 * r2;
    const e = Math.hypot(cx + s * dx - pt.qx, cy + s * dy - pt.qy) * W;
    if (e > 6) continue;
    s0 += e * e; cnt++; mx = Math.max(mx, e); nccSum += pt.ncc;
  }
  const rmsPx = cnt ? Math.sqrt(s0 / cnt) : 999;
  const model = {
    cx: p[0],
    cy: p[1] * aspect,
    aspect: aspect,
    a: [1 + p[2], p[3], p[4]],
    ncc: cnt ? nccSum / cnt : 0,
    rmsPx: rmsPx,
    maxErrPx: mx,
    matches: matches.length,
    inliers: cnt,
    source: 'lens-calib'
  };
  const cornerDisp = function (nx, ny) {
    const dx = nx - model.cx, dy = (ny - model.cy) / aspect;
    const r2 = dx * dx + dy * dy;
    const s = model.a[0] + model.a[1] * r2 + model.a[2] * r2 * r2;
    return Math.hypot(dx * (s - 1), dy * (s - 1)) * W;
  };
  model.maxDispPx = Math.max(cornerDisp(0, 0), cornerDisp(1, 0), cornerDisp(0, 1), cornerDisp(1, 1));
  model.undistortedRmsPx = function () { return rmsPx; };
  delete model.undistortedRmsPx;
  const a = model.a;
  const okQuality = cnt >= 8 && rmsPx <= 2.5 && model.ncc >= 0.85 &&
    a[0] > 0.8 && a[0] < 1.2 && model.maxDispPx < W * 0.12 &&
    Math.abs(model.cx - 0.5) < 0.15 && Math.abs(model.cy / aspect - 0.5 / aspect) < 0.15;
  if (!okQuality) return { ok: false, error: 'fit_quality', model: model };
  return { ok: true, model: model };
}

/** corrected view norm (x/W, y/H) -> undistorted view norm. */
function undistortNorm(pt, model) {
  if (!model) return pt;
  const A = model.aspect;
  const cu = [model.cx, model.cy / A];
  const dx = pt.x - cu[0], dy = pt.y / A - cu[1];
  const r2 = dx * dx + dy * dy;
  const s = model.a[0] + model.a[1] * r2 + model.a[2] * r2 * r2;
  return { x: cu[0] + dx * s, y: (cu[1] + dy * s) * A };
}

/** undistorted view norm -> corrected view norm (inverse of undistortNorm). */
function distortNorm(pt, model) {
  if (!model) return pt;
  const A = model.aspect;
  const cu = [model.cx, model.cy / A];
  const dx0 = pt.x - cu[0], dy0 = pt.y / A - cu[1];
  const sx = 1 / (model.a[0] || 1);
  let x = dx0 * sx, y = dy0 * sx;
  for (let i = 0; i < 24; i++) {
    const r2 = x * x + y * y;
    const s = model.a[0] + model.a[1] * r2 + model.a[2] * r2 * r2;
    const ds = model.a[1] + 2 * model.a[2] * r2;
    const fx = s * x - dx0, fy = s * y - dy0;
    if (Math.hypot(fx, fy) < 1e-12) break;
    const j00 = s + 2 * ds * x * x, j01 = 2 * ds * x * y;
    const j10 = 2 * ds * x * y, j11 = s + 2 * ds * y * y;
    const det = j00 * j11 - j01 * j10;
    if (Math.abs(det) < 1e-12) break;
    const nx = x - (j11 * fx - j01 * fy) / det;
    const ny = y - (-j10 * fx + j00 * fy) / det;
    if (Math.hypot(nx - x, ny - y) < 1e-12) { x = nx; y = ny; break; }
    x = nx; y = ny;
  }
  return { x: cu[0] + x, y: (cu[1] + y) * A };
}

module.exports = {
  toLuma: toLuma,
  boxBlur: boxBlur,
  bandpass: bandpass,
  fitLensWarp: fitLensWarp,
  undistortNorm: undistortNorm,
  distortNorm: distortNorm
};
