#!/usr/bin/env node
'use strict';

/**
 * 生成更新清单 download-site/update/latest.json
 *
 * 用法：
 *   node scripts/gen-update-manifest.js \
 *     --version 1.0.4 \
 *     --notes update/release-notes-1.0.4.md \
 *     --mac ../jp-desktop/dist/jetphotos-local-toolbox-1.0.4-macOS-arm64.dmg \
 *     --win ../jp-desktop/dist/图片试车台-Setup-1.0.4-win-x64.exe \
 *     --out update/latest.json \
 *     --wb-win-base "https://jetphotos-toolbox.app.workbuddy.host/dl" \
 *     --sharecode N4SUKPRBYB
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO = 'VicleeU/jetphotos-local-toolbox';
const WB_HOST_BASE = 'https://jetphotos-toolbox.app.workbuddy.host/dl';
const SHARECODE = 'N4SUKPRBYB';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    out[key] = val;
  }
  return out;
}

function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function pickFile(patterns, label) {
  for (const p of patterns) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error('missing ' + label + ' artifact: ' + patterns.join(', '));
}

function main() {
  const args = parseArgs(process.argv);
  const version = String(args.version || '').replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('invalid --version: ' + args.version);
  const tag = 'v' + version;
  const sharecode = args.sharecode || SHARECODE;
  const wbBase = args['wb-win-base'] || WB_HOST_BASE;
  // 安装包超过 WorkBuddy 托管上传上限（约 300 MB，413）时用 --no-wb-mirror：清单只列 GitHub Release 直链
  const noWbMirror = args['no-wb-mirror'] === 'true' || args['no-wb-mirror'] === true;

  const macPath = pickFile([
    args.mac,
    `../jp-desktop/dist/jetphotos-local-toolbox-${version}-macOS-arm64.dmg`,
    `jp-desktop/dist/jetphotos-local-toolbox-${version}-macOS-arm64.dmg`
  ], 'macOS DMG');
  const winCandidates = [];
  if (args.win) winCandidates.push(args.win);
  winCandidates.push(
    `../jp-desktop/dist/图片试车台-Setup-${version}-win-x64.exe`,
    `jp-desktop/dist/图片试车台-Setup-${version}-win-x64.exe`,
    `../jp-desktop/dist/jetphotos-local-toolbox-${version}-Setup-win-x64.exe`,
    `jp-desktop/dist/jetphotos-local-toolbox-${version}-Setup-win-x64.exe`
  );
  const winPath = pickFile(winCandidates, 'Windows Setup');

  const notesPath = args.notes || path.join(__dirname, '..', 'update', `release-notes-${version}.md`);
  const notes = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8').trim() : '';
  if (!notes) throw new Error('missing notes file: ' + notesPath);

  const macName = `jetphotos-local-toolbox-${version}-macOS-arm64.dmg`;
  const winName = `jetphotos-local-toolbox-${version}-Setup-win-x64.exe`;
  const ghBase = `https://github.com/${REPO}/releases/download/${tag}`;

  const manifest = {
    version,
    tag,
    releasedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    releaseUrl: `https://github.com/${REPO}/releases/tag/${tag}`,
    notes,
    assets: {
      'mac-arm64': {
        name: macName,
        size: fs.statSync(macPath).size,
        sha256: sha256(macPath),
        urls: [`${ghBase}/${macName}`]
      },
      'win-x64': {
        name: winName,
        size: fs.statSync(winPath).size,
        sha256: sha256(winPath),
        urls: (noWbMirror ? [] : [
          `${wbBase.replace(/\/$/, '')}/${winName}?sharecode=${encodeURIComponent(sharecode)}`
        ]).concat([`${ghBase}/${winName}`])
      }
    }
  };

  const outPath = args.out || path.join(__dirname, '..', 'update', 'latest.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log('manifest:', outPath);
  console.log(JSON.stringify({ version, mac: { size: manifest.assets['mac-arm64'].size, sha256: manifest.assets['mac-arm64'].sha256 }, win: { size: manifest.assets['win-x64'].size, sha256: manifest.assets['win-x64'].sha256 } }, null, 2));
}

main();
