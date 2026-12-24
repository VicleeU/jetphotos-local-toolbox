'use strict';

/**
 * dust-engine · tiler.js
 * Pure JS image slicer & cross-tile merger supporting:
 *   - strategies: full | grid | sliding | sky_adaptive | focus_crop
 *   - delivery:   multi_image (default) | contact_sheet (<= 4 tiles/sheet; dual splits into ORIG + EQ sheets)
 *   - views:      dual_orig_eq (default, side-by-side paired [ORIG | EQ]) | eq_only
 *   - targets:    dust (CMOS spots) + foreign_speck (tiny birds/bats/bugs) with max short-edge cap
 *   - merge:      nms_distance | iou | weighted
 *
 * Uses only Node built-in zlib (no sharp / native dependency).
 */

const zlib = require('zlib');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const tb = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
  return Buffer.concat([len, tb, data, crc]);
}

/**
 * Minimal pure-JS RGBA -> stripped PNG encoder (zero EXIF/GPS/XMP metadata!).
 */
function encodeRgbaPng(rgba, width, height) {
  const w = width | 0, h = height | 0;
  const stride = w * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0;
    const srcOff = y * stride;
    for (let x = 0; x < stride; x++) raw[rowOff + 1 + x] = rgba[srcOff + x];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 3 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function computeSkyRatio(skyMask, w, h, rect) {
  if (!skyMask || skyMask.length !== w * h) return 1;
  let sky = 0, total = 0;
  const x1 = Math.min(w, rect.x + rect.w);
  const y1 = Math.min(h, rect.y + rect.h);
  for (let y = Math.max(0, rect.y); y < y1; y += 2) {
    const row = y * w;
    for (let x = Math.max(0, rect.x); x < x1; x += 2) {
      total++;
      if (skyMask[row + x]) sky++;
    }
  }
  return total ? sky / total : 0;
}

function computeBoundaryTouch(forbidden, w, h, rect) {
  if (!forbidden || forbidden.length !== w * h) return false;
  let hit = 0, total = 0;
  const x1 = Math.min(w, rect.x + rect.w);
  const y1 = Math.min(h, rect.y + rect.h);
  for (let y = Math.max(0, rect.y); y < y1; y += 4) {
    const row = y * w;
    for (let x = Math.max(0, rect.x); x < x1; x += 4) {
      total++;
      if (forbidden[row + x]) hit++;
    }
  }
  const frac = total ? hit / total : 0;
  return frac > 0.02 && frac < 0.9;
}

function clampRect(x, y, rw, rh, w, h) {
  const x0 = Math.max(0, Math.min(w - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(h - 1, Math.round(y)));
  const cw = Math.max(1, Math.min(w - x0, Math.round(rw)));
  const ch = Math.max(1, Math.min(h - y0, Math.round(rh)));
  return { x: x0, y: y0, w: cw, h: ch };
}

/**
 * Compute tile rectangles without encoding pixels.
 */
function planTiles(meta, opts) {
  const w = Math.max(1, Math.round(Number(meta && meta.width) || 1024));
  const h = Math.max(1, Math.round(Number(meta && meta.height) || 683));
  const o = opts || {};
  const t = o.tiling || o;
  const strategy = t.strategy || o.strategy || 'sky_adaptive';
  const skyMask = o.skyMask || null;
  const forbidden = o.forbidden || null;
  const minSkyRatio = t.minSkyRatio != null ? Number(t.minSkyRatio) : 0.15;
  const overlapPct = Math.max(0, Math.min(40, Number(t.overlapPct != null ? t.overlapPct : 20))) / 100;
  const tiles = [];

  if (strategy === 'full') {
    const rect = { x: 0, y: 0, w, h };
    tiles.push({
      id: 'T1',
      strategy,
      rect,
      skyRatio: computeSkyRatio(skyMask, w, h, rect),
      touchesBoundary: computeBoundaryTouch(forbidden, w, h, rect),
      skipped: false
    });
    return tiles;
  }

  if (strategy === 'focus_crop') {
    const spots = Array.isArray(o.weakSpots) ? o.weakSpots : [];
    const cropPx = Math.max(128, Math.min(Math.max(w, h), Number(t.focusCropPx || 384)));
    const maxSpots = Math.max(1, Math.min(40, Number(t.focusMaxSpots || 20)));
    const sorted = spots.slice().sort((a, b) => (Number(b.score || 0) - Number(a.score || 0)));
    const used = [];
    for (let i = 0; i < sorted.length && used.length < maxSpots; i++) {
      const sp = sorted[i];
      const cx = sp.nx != null ? sp.nx * w : (Number(sp.x) || 0);
      const cy = sp.ny != null ? sp.ny * h : (Number(sp.y) || 0);
      // Skip spots whose center is already inside an earlier crop near its center
      let covered = false;
      for (const prev of used) {
        if (Math.hypot(cx - prev.cx, cy - prev.cy) < cropPx * 0.35) { covered = true; break; }
      }
      if (covered) continue;
      const rect = clampRect(cx - cropPx / 2, cy - cropPx / 2, cropPx, cropPx, w, h);
      used.push({ cx, cy });
      tiles.push({
        id: 'T' + (tiles.length + 1),
        strategy,
        rect,
        focusCenter: { x: cx, y: cy, sourceScore: Number(sp.score || 0) },
        skyRatio: computeSkyRatio(skyMask, w, h, rect),
        touchesBoundary: computeBoundaryTouch(forbidden, w, h, rect),
        skipped: false
      });
    }
    if (!tiles.length) {
      // Fallback: if local pre-scan found zero candidates, emit 1 full frame for coarse check
      tiles.push({
        id: 'T1',
        strategy: 'full',
        rect: { x: 0, y: 0, w, h },
        skyRatio: computeSkyRatio(skyMask, w, h, { x: 0, y: 0, w, h }),
        touchesBoundary: false,
        skipped: false
      });
    }
    return tiles;
  }

  if (strategy === 'sliding') {
    const win = Math.max(256, Math.min(Math.max(w, h), Number(t.windowPx || 640)));
    const step = Math.max(64, Math.round(win * (1 - overlapPct)));
    const xs = [];
    for (let x = 0; x < w; x += step) {
      xs.push(Math.min(x, Math.max(0, w - win)));
      if (x + win >= w) break;
    }
    const ys = [];
    for (let y = 0; y < h; y += step) {
      ys.push(Math.min(y, Math.max(0, h - win)));
      if (y + win >= h) break;
    }
    let idx = 0;
    for (const y of ys) {
      for (const x of xs) {
        idx++;
        const rect = clampRect(x, y, Math.min(win, w), Math.min(win, h), w, h);
        const skyRatio = computeSkyRatio(skyMask, w, h, rect);
        tiles.push({
          id: 'T' + idx,
          strategy,
          rect,
          skyRatio: Math.round(skyRatio * 1000) / 1000,
          touchesBoundary: computeBoundaryTouch(forbidden, w, h, rect),
          skipped: skyMask ? (skyRatio < minSkyRatio) : false
        });
      }
    }
    return tiles;
  }

  // 'grid' and 'sky_adaptive'
  const rows = Math.max(1, Math.min(4, Math.round(Number(t.gridRows || 3))));
  const cols = Math.max(1, Math.min(4, Math.round(Number(t.gridCols || 3))));
  const cellW = w / cols;
  const cellH = h / rows;
  const padX = cellW * overlapPct * 0.5;
  const padY = cellH * overlapPct * 0.5;
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      idx++;
      const rect = clampRect(c * cellW - padX, r * cellH - padY, cellW + padX * 2, cellH + padY * 2, w, h);
      const skyRatio = computeSkyRatio(skyMask, w, h, rect);
      const skipped = strategy === 'sky_adaptive' && skyMask ? (skyRatio < minSkyRatio) : false;
      tiles.push({
        id: 'T' + idx,
        strategy,
        grid: { r, c, rows, cols },
        rect,
        skyRatio: Math.round(skyRatio * 1000) / 1000,
        touchesBoundary: computeBoundaryTouch(forbidden, w, h, rect),
        skipped
      });
    }
  }
  return tiles;
}

/**
 * Estimate tile/attachment/request counts for the UI estimator strip.
 */
function estimateTiling(meta, dustCfg) {
  const dc = dustCfg || {};
  const t = dc.tiling || {};
  const deliveryMode = dc.deliveryMode === 'contact_sheet' ? 'contact_sheet' : 'multi_image';
  const inputView = dc.inputView === 'eq_only' ? 'eq_only' : 'dual_orig_eq';
  const strategy = dc.strategy || t.strategy || 'focus_crop';
  const w = Math.max(1, Number((meta && meta.width) || 1500));
  const h = Math.max(1, Number((meta && meta.height) || 1000));
  const sampleCount = strategy === 'focus_crop' ? Math.min(Number(t.focusMaxSpots || 20), 6) : 0;
  const fakeSpots = [];
  for (let i = 0; i < sampleCount; i++) {
    fakeSpots.push({ nx: (i + 0.5) / Math.max(1, sampleCount), ny: 0.22, score: 0.9 - i * 0.05 });
  }
  const allTiles = planTiles({ width: w, height: h }, { strategy, tiling: t, weakSpots: fakeSpots });
  const active = strategy === 'sky_adaptive' ? Math.max(1, Math.round(allTiles.length * 0.65)) : allTiles.length;
  const skipped = Math.max(0, allTiles.length - active);
  const maxPerSheet = Math.max(2, Math.min(4, Number(t.contactSheetMaxTiles || 4)));

  let attachments, calls;
  if (deliveryMode === 'contact_sheet') {
    const sheets = Math.ceil(active / maxPerSheet);
    attachments = inputView === 'dual_orig_eq' ? sheets * 2 : sheets;
    calls = sheets;
  } else {
    attachments = active;
    calls = 1;
  }
  return {
    strategy,
    deliveryMode,
    inputView,
    totalTiles: allTiles.length,
    estActiveTiles: active,
    estSkippedTiles: skipped,
    estAttachments: attachments,
    estCalls: calls,
    tiles: allTiles
  };
}

function cropRgba(src, sw, rect) {
  const out = new Uint8ClampedArray(rect.w * rect.h * 4);
  for (let y = 0; y < rect.h; y++) {
    const srcStart = ((rect.y + y) * sw + rect.x) * 4;
    out.set(src.subarray(srcStart, srcStart + rect.w * 4), y * rect.w * 4);
  }
  return { data: out, width: rect.w, height: rect.h };
}

function stitchHorizontal(left, right, gap) {
  const g = Math.max(0, gap | 0);
  const w = left.width + g + right.width;
  const h = Math.max(left.height, right.height);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { out[i * 4] = 24; out[i * 4 + 1] = 28; out[i * 4 + 2] = 34; out[i * 4 + 3] = 255; }
  for (let y = 0; y < left.height; y++) {
    const s = y * left.width * 4;
    out.set(left.data.subarray(s, s + left.width * 4), y * w * 4);
  }
  for (let y = 0; y < right.height; y++) {
    const s = y * right.width * 4;
    out.set(right.data.subarray(s, s + right.width * 4), (y * w + left.width + g) * 4);
  }
  return { data: out, width: w, height: h };
}

function stitchGridSheet(images, maxCols, gap) {
  const g = Math.max(2, gap | 0);
  const cols = Math.min(maxCols || 2, Math.max(1, images.length));
  const rows = Math.ceil(images.length / cols);
  let cellW = 1, cellH = 1;
  for (const im of images) {
    if (im.width > cellW) cellW = im.width;
    if (im.height > cellH) cellH = im.height;
  }
  const w = cols * cellW + (cols + 1) * g;
  const h = rows * cellH + (rows + 1) * g;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { out[i * 4] = 20; out[i * 4 + 1] = 24; out[i * 4 + 2] = 30; out[i * 4 + 3] = 255; }
  const layout = [];
  images.forEach((im, idx) => {
    const r = Math.floor(idx / cols), c = idx % cols;
    const ox = g + c * (cellW + g), oy = g + r * (cellH + g);
    for (let y = 0; y < im.height; y++) {
      const s = y * im.width * 4;
      out.set(im.data.subarray(s, s + im.width * 4), ((oy + y) * w + ox) * 4);
    }
    layout.push({ index: idx, ox, oy, w: im.width, h: im.height });
  });
  return { image: { data: out, width: w, height: h }, layout };
}

/**
 * Encode active tiles into stripped PNG payloads ready for HTTP API or CLI Agent.
 * Returns { batches: [{ images: [{ label, mime, buffer }], tiles }] }.
 */
function buildDeliveryBatches(orig, eq, tiles, opts) {
  const o = opts || {};
  const active = tiles.filter((t) => !t.skipped);
  const deliveryMode = o.deliveryMode === 'contact_sheet' ? 'contact_sheet' : 'multi_image';
  const inputView = o.inputView === 'eq_only' ? 'eq_only' : 'dual_orig_eq';
  const maxPerSheet = Math.max(2, Math.min(4, Number(o.contactSheetMaxTiles || 4)));

  if (deliveryMode === 'contact_sheet') {
    const batches = [];
    for (let i = 0; i < active.length; i += maxPerSheet) {
      const chunk = active.slice(i, i + maxPerSheet);
      const eqCrops = chunk.map((t) => cropRgba(eq.data, eq.width, t.rect));
      const eqSheet = stitchGridSheet(eqCrops, 2, 6);
      const images = [];
      if (inputView === 'dual_orig_eq') {
        const origCrops = chunk.map((t) => cropRgba(orig.data, orig.width, t.rect));
        const origSheet = stitchGridSheet(origCrops, 2, 6);
        images.push({
          label: `SHEET_ORIG_${chunk.map((t) => t.id).join('_')}`,
          mime: 'image/png',
          buffer: encodeRgbaPng(origSheet.image.data, origSheet.image.width, origSheet.image.height)
        });
      }
      images.push({
        label: `SHEET_EQ_${chunk.map((t) => t.id).join('_')}`,
        mime: 'image/png',
        buffer: encodeRgbaPng(eqSheet.image.data, eqSheet.image.width, eqSheet.image.height)
      });
      batches.push({ images, tiles: chunk, layout: eqSheet.layout });
    }
    return { deliveryMode, inputView, batches };
  }

  // multi_image: every active tile kept at native resolution in one batch
  const images = active.map((t) => {
    const eqCrop = cropRgba(eq.data, eq.width, t.rect);
    let payload = eqCrop;
    let label = `${t.id}_EQ`;
    if (inputView === 'dual_orig_eq') {
      const origCrop = cropRgba(orig.data, orig.width, t.rect);
      payload = stitchHorizontal(origCrop, eqCrop, 4);
      label = `${t.id}_ORIG_EQ`;
    }
    return {
      label,
      tileId: t.id,
      mime: 'image/png',
      buffer: encodeRgbaPng(payload.data, payload.width, payload.height)
    };
  });
  return { deliveryMode, inputView, batches: [{ images, tiles: active }] };
}

/**
 * Map per-tile normalized detections back to full-image normalized coords and merge duplicates.
 */
function mergeTileDetections(tileResults, opts) {
  const o = opts || {};
  const w = Math.max(1, Number(o.width) || 1);
  const h = Math.max(1, Number(o.height) || 1);
  const forbidden = o.forbidden || null;
  const mergeMethod = o.mergeMethod || 'nms_distance';
  const radiusFactor = Number(o.mergeRadiusFactor || 1.15);
  const maxSpeckPct = Number(o.maxSpeckShortEdgePct || 2.5);
  const maxSpeckPx = Math.max(8, Math.min(w, h) * (maxSpeckPct / 100));
  const allowDust = !(o.targets && o.targets.dust === false);
  const allowSpeck = !(o.targets && o.targets.foreignSpeck === false);

  const flat = [];
  for (const res of (tileResults || [])) {
    const rect = res && res.rect;
    if (!rect || !Array.isArray(res.spots)) continue;
    for (const sp of res.spots) {
      if (!sp) continue;
      const kind = (sp.kind === 'foreign_speck' || sp.kind === 'bird_spot') ? 'foreign_speck' : 'dust';
      if (kind === 'dust' && !allowDust) continue;
      if (kind === 'foreign_speck' && !allowSpeck) continue;
      const lx = Number(sp.cx != null ? sp.cx : sp.nx);
      const ly = Number(sp.cy != null ? sp.cy : sp.ny);
      if (!Number.isFinite(lx) || !Number.isFinite(ly)) continue;
      const lr = Number(sp.r != null ? sp.r : sp.nr);
      const gx = rect.x + Math.max(0, Math.min(1, lx)) * rect.w;
      const gy = rect.y + Math.max(0, Math.min(1, ly)) * rect.h;
      const gr = Math.max(2, (Number.isFinite(lr) && lr > 0 ? lr : 0.015) * rect.w);
      if (kind === 'foreign_speck' && gr * 2 > maxSpeckPx) continue;
      const ix = Math.max(0, Math.min(w - 1, Math.round(gx)));
      const iy = Math.max(0, Math.min(h - 1, Math.round(gy)));
      if (forbidden && forbidden[iy * w + ix]) continue;
      flat.push({
        x: gx,
        y: gy,
        r: gr,
        score: Math.max(0, Math.min(1, Number(sp.score != null ? sp.score : sp.confidence) || 0.5)),
        kind,
        zone: sp.zone === 'cloud' ? 'cloud' : 'clear'
      });
    }
  }

  flat.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const c of flat) {
    let merged = false;
    for (let i = 0; i < kept.length; i++) {
      const k = kept[i];
      const dist = Math.hypot(c.x - k.x, c.y - k.y);
      let isDup = false;
      if (mergeMethod === 'iou') {
        const inter = Math.max(0, (c.r + k.r) - dist) / Math.max(1e-3, Math.min(c.r, k.r) * 2);
        isDup = inter > 0.35;
      } else {
        isDup = dist < Math.max(c.r, k.r) * radiusFactor;
      }
      if (isDup) {
        if (mergeMethod === 'weighted') {
          const wt = k.score + c.score;
          k.x = (k.x * k.score + c.x * c.score) / wt;
          k.y = (k.y * k.score + c.y * c.score) / wt;
          k.r = (k.r * k.score + c.r * c.score) / wt;
          k.score = Math.min(1, Math.max(k.score, c.score) + 0.03);
        }
        if (c.kind === 'foreign_speck') k.kind = 'foreign_speck';
        merged = true;
        break;
      }
    }
    if (!merged) kept.push(Object.assign({}, c));
  }

  return kept.map((k, idx) => ({
    id: idx + 1,
    nx: Number((k.x / w).toFixed(5)),
    ny: Number((k.y / h).toFixed(5)),
    nr: Number((k.r / w).toFixed(5)),
    r: Number(k.r.toFixed(1)),
    score: Number(k.score.toFixed(3)),
    kind: k.kind,
    zone: k.zone
  }));
}

module.exports = {
  encodeRgbaPng,
  planTiles,
  estimateTiling,
  buildDeliveryBatches,
  mergeTileDetections
};
