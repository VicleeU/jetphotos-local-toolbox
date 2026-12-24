'use strict';

/**
 * agent-harness · grid-overlay.js
 *
 * Pure-JS 10x10 normalized coordinate grid renderer (0.1 .. 0.9 tick lines & edge
 * labels) applied ONLY to temporary copies sent to external VLMs so the model can
 * read normalized coordinates directly off visual tick marks instead of blind-guessing.
 * Never modifies original user images or UI canvas output.
 */

const { encodeRgbaPng } = require('../dust-engine/tiler');

// Minimal crisp 3x5 bitmap font for digits 0-9 and '.'
const FONT_3X5 = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '.': ['000', '000', '000', '000', '010']
};

function blendPx(buf, w, h, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const i = (y * w + x) * 4;
  const inv = 1 - a;
  buf[i] = Math.round(buf[i] * inv + r * a);
  buf[i + 1] = Math.round(buf[i + 1] * inv + g * a);
  buf[i + 2] = Math.round(buf[i + 2] * inv + b * a);
  buf[i + 3] = 255;
}

function fillRectAlpha(buf, w, h, x0, y0, rw, rh, r, g, b, a) {
  const xa = Math.max(0, x0 | 0);
  const ya = Math.max(0, y0 | 0);
  const xb = Math.min(w, (x0 + rw) | 0);
  const yb = Math.min(h, (y0 + rh) | 0);
  for (let y = ya; y < yb; y++) {
    for (let x = xa; x < xb; x++) blendPx(buf, w, h, x, y, r, g, b, a);
  }
}

function drawTextScaled(buf, w, h, text, x0, y0, scale, r, g, b) {
  const sc = Math.max(1, scale | 0);
  const s = String(text || '');
  const charW = 4 * sc;
  const totalW = s.length * charW - sc + 4;
  const totalH = 5 * sc + 4;
  fillRectAlpha(buf, w, h, x0 - 2, y0 - 2, totalW, totalH, 12, 16, 24, 0.62);
  let cx = x0;
  for (let ci = 0; ci < s.length; ci++) {
    const glyph = FONT_3X5[s[ci]];
    if (glyph) {
      for (let gy = 0; gy < 5; gy++) {
        const row = glyph[gy];
        for (let gx = 0; gx < 3; gx++) {
          if (row[gx] !== '1') continue;
          for (let dy = 0; dy < sc; dy++) {
            for (let dx = 0; dx < sc; dx++) {
              blendPx(buf, w, h, cx + gx * sc + dx, y0 + gy * sc + dy, r, g, b, 0.96);
            }
          }
        }
      }
    }
    cx += charW;
  }
}

/**
 * Downscale RGBA image to <= maxWidth (default 1280) and overlay a subtle
 * 0.1..0.9 normalized coordinate grid + yellow edge tick labels, returning a PNG Buffer.
 */
function renderCoordGridPng(rgbaImg, maxWidth) {
  if (!rgbaImg || !rgbaImg.data || !rgbaImg.width || !rgbaImg.height) return null;
  const srcW = rgbaImg.width | 0;
  const srcH = rgbaImg.height | 0;
  if (srcW < 32 || srcH < 32) return null;
  const src = rgbaImg.data;
  const capW = Math.max(320, Math.min(1440, maxWidth || 1280));
  const scale = srcW > capW ? capW / srcW : 1;
  const dstW = Math.max(32, Math.round(srcW * scale));
  const dstH = Math.max(32, Math.round(srcH * scale));
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) / scale));
    const dRow = y * dstW;
    const sRow = sy * srcW;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) / scale));
      const si = (sRow + sx) * 4;
      const di = (dRow + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = 255;
    }
  }

  const fontScale = dstW >= 900 ? 2 : 1;
  // Draw subtle dual-contrast dashed 0.1..0.9 grid lines (visible over both bright sky and dark trees)
  for (let k = 1; k <= 9; k++) {
    const t = k / 10;
    const gx = Math.round(t * dstW);
    const gy = Math.round(t * dstH);
    const isMajor = (k === 5);
    const alphaW = isMajor ? 0.34 : 0.22;
    const alphaD = isMajor ? 0.24 : 0.14;
    for (let y = 0; y < dstH; y++) {
      if ((y & 7) < 4) {
        blendPx(out, dstW, dstH, gx, y, 255, 255, 255, alphaW);
        blendPx(out, dstW, dstH, gx + 1, y, 0, 0, 0, alphaD);
      }
    }
    for (let x = 0; x < dstW; x++) {
      if ((x & 7) < 4) {
        blendPx(out, dstW, dstH, x, gy, 255, 255, 255, alphaW);
        blendPx(out, dstW, dstH, x, gy + 1, 0, 0, 0, alphaD);
      }
    }
    const lbl = '.' + String(k);
    drawTextScaled(out, dstW, dstH, lbl, Math.min(dstW - 24, Math.max(4, gx - 6 * fontScale)), 4, fontScale, 253, 224, 71);
    drawTextScaled(out, dstW, dstH, lbl, 4, Math.min(dstH - 16, Math.max(4, gy - 3 * fontScale)), fontScale, 253, 224, 71);
  }

  return encodeRgbaPng(out, dstW, dstH);
}

module.exports = { renderCoordGridPng };
