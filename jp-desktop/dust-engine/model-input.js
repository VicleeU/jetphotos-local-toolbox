'use strict';

/**
 * dust-engine · model-input.js
 *
 * Pure-JS preprocessing for the shared dust model (jp-dust CoreML / ONNX —
 * the same model behind the workbench "check for dust" scan). It mirrors the
 * workbench's official dust render (2026-12 改版，见 jetphotos-tools/index.html 的
 * renderDustSmall / dustFitSize；旧的 Lanczos3 + Q16 链已随官网改版退役):
 *
 *   1. fit box: l = min(bw / w, bh / h, 1)（不放大），tw = max(1, round(w·l))，th = max(1, round(h·l))
 *      默认盒 1024×768：比 4:3 宽的横图按宽定 1024；4:3 及更竖的图（含竖构图）按高定 768
 *   2. 双线性缩到 tw×th（近似浏览器 canvas drawImage 低质量采样）
 *   3. 8 位逐通道直方图均衡：lut[v] = round(255 · cdf[v] / N)，cdf 含当前档，三通道独立
 *   4. 两张 8 位 RGBA PNG 给模型：orig（仅缩放）/ eq（均衡后）
 *
 * No native image library is required (macOS builds ship without sharp), so
 * this module only depends on Node's built-in zlib. It never touches Electron,
 * the DOM, sockets or files.
 */

const zlib = require('zlib');

/** 官方适配盒（默认 1024×768）：返回整数目标尺寸，不放大。 */
function fitSize(w, h, boxW, boxH) {
  const bw = Number(boxW) > 0 ? Number(boxW) : 1024;
  const bh = Number(boxH) > 0 ? Number(boxH) : Math.round(bw * 0.75);
  const l = Math.min(bw / w, bh / h, 1);
  return { w: Math.max(1, Math.round(w * l)), h: Math.max(1, Math.round(h * l)) };
}

/**
 * Bilinear resample of an opaque RGBA buffer to dw×dh, 8-bit output.
 * 采样点映射与 canvas drawImage 一致：源坐标 = (d + 0.5) * s - 0.5，边缘夹紧。
 * @returns {{w:number,h:number,r:Uint8Array,g:Uint8Array,b:Uint8Array}}
 */
function resizeBilinear8(src, sw, sh, dw, dh) {
  const r = new Uint8Array(dw * dh), g = new Uint8Array(dw * dh), b = new Uint8Array(dw * dh);
  const sxr = sw / dw, syr = sh / dh;
  const x0 = new Int32Array(dw), x1 = new Int32Array(dw), xf = new Float32Array(dw);
  for (let x = 0; x < dw; x++) {
    let c = (x + 0.5) * sxr - 0.5;
    if (c < 0) c = 0; else if (c > sw - 1) c = sw - 1;
    const i0 = Math.floor(c);
    x0[x] = i0; x1[x] = Math.min(sw - 1, i0 + 1); xf[x] = c - i0;
  }
  for (let y = 0; y < dh; y++) {
    let c = (y + 0.5) * syr - 0.5;
    if (c < 0) c = 0; else if (c > sh - 1) c = sh - 1;
    const j0 = Math.floor(c), j1 = Math.min(sh - 1, j0 + 1), fy = c - j0;
    const row0 = j0 * sw * 4, row1 = j1 * sw * 4;
    const outRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const p00 = row0 + x0[x] * 4, p01 = row0 + x1[x] * 4;
      const p10 = row1 + x0[x] * 4, p11 = row1 + x1[x] * 4;
      const fx = xf[x], wy0 = 1 - fy;
      const w00 = (1 - fx) * wy0, w01 = fx * wy0, w10 = (1 - fx) * fy, w11 = fx * fy;
      const o = outRow + x;
      r[o] = Math.round(src[p00] * w00 + src[p01] * w01 + src[p10] * w10 + src[p11] * w11);
      g[o] = Math.round(src[p00 + 1] * w00 + src[p01 + 1] * w01 + src[p10 + 1] * w10 + src[p11 + 1] * w11);
      b[o] = Math.round(src[p00 + 2] * w00 + src[p01 + 2] * w01 + src[p10 + 2] * w10 + src[p11 + 2] * w11);
    }
  }
  return { w: dw, h: dh, r: r, g: g, b: b };
}

/** 8 位逐通道直方图均衡（官网 chunk 6732 口径：扣纯黑档 n[0]，round(255*(acc-r0)/(n-r0))）。 */
function equalize8(img) {
  const n = img.w * img.h;
  const chs = [img.r, img.g, img.b];
  const out = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)];
  for (let k = 0; k < 3; k++) {
    const arr = chs[k], dst = out[k];
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[arr[i]]++;
    const lut = new Uint8Array(256);
    const r0 = hist[0];
    if (r0 === n || n <= 0) {
      for (let v = 0; v < 256; v++) lut[v] = v;
    } else {
      let acc = 0;
      const denom = n - r0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        lut[v] = Math.round(255 * (acc - r0) / denom);
      }
    }
    for (let i = 0; i < n; i++) dst[i] = lut[arr[i]];
  }
  return { w: img.w, h: img.h, r: out[0], g: out[1], b: out[2] };
}

/** 8 位三通道平面 → 不透明 RGBA。 */
function planesToRgba8(img) {
  const n = img.w * img.h;
  const out = new Uint8ClampedArray(n * 4);
  const r = img.r, g = img.g, b = img.b;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    out[p] = r[i];
    out[p + 1] = g[i];
    out[p + 2] = b[i];
    out[p + 3] = 255;
  }
  return out;
}

const CRC_TABLE = (function () {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** Encode an opaque RGBA buffer as an 8-bit RGBA PNG (filter 0, zlib level 3). */
function encodePngRgba(rgba, w, h) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const ro = y * (stride + 1);
    raw[ro] = 0;
    raw.set(Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride), ro + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 3 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

/**
 * Build the model inputs for a decoded preview `{ width, height, data (RGBA) }`.
 * @param {{width:number,height:number,data:Uint8ClampedArray|Uint8Array}} orig
 * @param {number} [targetW=1024] 适配盒宽（盒高 = 0.75 × 盒宽，默认 1024×768）
 * @returns {{width:number,height:number,origRgba:Uint8ClampedArray,eqRgba:Uint8ClampedArray,origPng:Buffer,eqPng:Buffer}}
 */
function buildModelInputs(orig, targetW) {
  if (!orig || !orig.data || !orig.width || !orig.height) throw new Error('model-input: invalid image');
  const bw = Number(targetW) > 0 ? Number(targetW) : 1024;
  const sz = fitSize(orig.width, orig.height, bw, Math.round(bw * 0.75));
  const src = orig.data instanceof Uint8ClampedArray ? orig.data : new Uint8ClampedArray(orig.data);
  const small = resizeBilinear8(src, orig.width, orig.height, sz.w, sz.h);
  const eq = equalize8(small);
  const origRgba = planesToRgba8(small);
  const eqRgba = planesToRgba8(eq);
  return {
    width: sz.w,
    height: sz.h,
    origRgba: origRgba,
    eqRgba: eqRgba,
    origPng: encodePngRgba(origRgba, sz.w, sz.h),
    eqPng: encodePngRgba(eqRgba, sz.w, sz.h)
  };
}

module.exports = {
  fitSize,
  resizeBilinear8,
  equalize8,
  planesToRgba8,
  encodePngRgba,
  buildModelInputs
};
