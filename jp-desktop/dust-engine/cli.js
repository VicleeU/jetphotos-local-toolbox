#!/usr/bin/env node
'use strict';

/**
 * dust-engine · cli.js
 *
 * Standalone CLI used by the Lightroom plugin's "fast batch" mode and by QA:
 *   node cli.js --input photo.jpg --out plan.json [--safety 3] [--threshold 5]
 *   node cli.js --raw pixels.rgba --width 1024 --height 683 --out plan.json
 *
 * Image decoding uses sharp when available (bundled with the desktop app on
 * Windows and dev installs). Raw RGBA input works without any dependency.
 */

const fs = require('fs');
const path = require('path');
const engine = require('./index');
const { validatePlan } = require('./contracts');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push.apply(out._, argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function loadSharp() {
  const candidates = [
    path.join(__dirname, 'node_modules', 'sharp'),
    path.join(__dirname, '..', 'node_modules', 'sharp')
  ];
  for (let i = 0; i < candidates.length; i++) {
    try { return require(candidates[i]); } catch (e) { /* try next */ }
  }
  try { return require('sharp'); } catch (e) { /* unavailable */ }
  return null;
}

async function decodeInput(args) {
  if (args.raw) {
    const width = parseInt(args.width, 10), height = parseInt(args.height, 10);
    if (!(width > 0 && height > 0)) throw new Error('--raw requires --width and --height');
    const buf = fs.readFileSync(args.raw);
    if (buf.length !== width * height * 4) throw new Error('raw buffer size mismatch: expected ' + (width * height * 4) + ', got ' + buf.length);
    return { data: new Uint8ClampedArray(buf), width: width, height: height };
  }
  if (!args.input) throw new Error('missing --input <image> (or --raw <rgba.bin>)');
  const sharp = loadSharp();
  if (!sharp) throw new Error('sharp is not available; install dependencies or pass --raw RGBA input');
  const targetW = Math.min(2048, parseInt(args.width, 10) > 0 ? parseInt(args.width, 10) : 1024);
  const { data, info } = await sharp(args.input)
    .rotate()
    .resize({ width: targetW, withoutEnlargement: false })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, p = 0, q = 0; i < w * h; i++, p += 3, q += 4) {
    rgba[q] = data[p]; rgba[q + 1] = data[p + 1]; rgba[q + 2] = data[p + 2]; rgba[q + 3] = 255;
  }
  return { data: rgba, width: w, height: h };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    process.stdout.write('usage: node cli.js --input <image> --out <plan.json> [--safety 3] [--threshold 5] [--pretty]\n');
    return 0;
  }
  const orig = await decodeInput(args);
  const eq = engine.equalizeImage(orig);
  const res = engine.analyze({
    orig: orig,
    eq: eq,
    safetyMarginPx: args.safety != null ? Number(args.safety) : undefined,
    detectorOptions: args.threshold != null ? { threshold: Number(args.threshold) } : undefined,
    exif: args.exif ? JSON.parse(String(args.exif)) : null
  });
  const check = validatePlan(res.plan);
  if (!check.ok) throw new Error('plan validation failed: ' + check.errors.join('; '));
  const json = JSON.stringify(res.plan, null, args.pretty ? 2 : 0);
  if (args.out) {
    fs.writeFileSync(args.out, json);
    process.stdout.write(JSON.stringify({
      ok: true,
      out: args.out,
      width: orig.width,
      height: orig.height,
      spots: res.plan.spots.length,
      schemaVersion: res.plan.schemaVersion
    }) + '\n');
  } else {
    process.stdout.write(json + '\n');
  }
  return 0;
}

if (require.main === module) {
  main().then(function (code) { process.exitCode = code || 0; }).catch(function (err) {
    process.stderr.write('dust-engine cli error: ' + (err && err.message ? err.message : String(err)) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, decodeInput, main };
