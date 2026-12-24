'use strict';

/**
 * lr-bridge · launcher.js
 *
 * Cross-platform Lightroom Classic launcher & Windows executable resolver.
 *
 * Why Windows needs explicit resolution:
 *   Adobe Lightroom Classic does NOT register under HKLM/HKCU App Paths and
 *   does NOT add itself to PATH. Passing the display name "Adobe Lightroom Classic"
 *   to `cmd /c start` fails with "Windows cannot find 'Adobe Lightroom Classic'".
 *
 * Windows resolution priority (all async, non-blocking, safe against offline
 * mapped network drives and disabled PowerShell):
 *   0) Env override `JP_LIGHTROOM_EXE`
 *   1) Saved user setting `configuredPath` (or in-memory session cache)
 *   2) Start Menu & Desktop `.lnk` shortcuts via Electron `shell.readShortcutLink`
 *      (native Win32 Unicode, <2ms, handles arbitrary nested/Chinese folders)
 *   3) Standard system install locations (`%ProgramFiles%`, `%SystemDrive%`)
 *   4) Async `reg.exe` queries (`.lrcat` file association, App Paths, Uninstall keys;
 *      no PowerShell dependency, semver-sorted)
 *   5) Async PowerShell fallback (running `Lightroom` process, UTF-8 Uninstall keys,
 *      and ready fixed-drive enumeration)
 *   6) Shallow scan on local ready fixed drives (skips network/unready removable drives)
 */

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { compareVersions } = require('./plugin-installer');

const LR_EXE_NAME = 'Lightroom.exe';
const SKIP_TOP_DIRS_RE = /^(windows|users|program files|program files \(x86\)|programdata|system volume information|\$recycle\.bin|\$windows\.~\w+|recovery|perflogs|config\.msi|msocache|documents and settings|intel|amd|nvidia|drivers|temp|tmp|windows\.old|onedrivelog|boot)$/i;

let _cachedExe = '';

function clearCache() {
  _cachedExe = '';
}

function isExistingExe(filePath, fsApi) {
  const f = fsApi || fs;
  try {
    return !!(filePath && f.existsSync(filePath) && f.statSync(filePath).isFile());
  } catch {
    return false;
  }
}

function rankDisplayName(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return 0;
  if (s.includes('downloader') || s.includes('helper') || s.includes('uninstall')) return 0;
  if (/^adobe\s+lightroom\s+classic\b/.test(s)) return 3;
  if (s.includes('lightroom') && s.includes('classic')) return 2;
  if (s.includes('lightroom')) return 1;
  return 0;
}

function rankSubdirName(name) {
  const s = String(name || '').toLowerCase();
  if (s.includes('lightroom') && s.includes('classic')) return 3;
  if (s.includes('lightroom')) return 2;
  if (s.includes('adobe')) return 1;
  return 0;
}

/**
 * Resolve `Lightroom.exe` from a candidate exe path, icon string
 * (e.g. `"D:\LRC\...\lrc_pkg.ico",0`), or install directory.
 */
function resolveFromIconOrDir(candidate, opts) {
  const o = opts || {};
  const f = o.fs || fs;
  const p = o.path || path;
  try {
    let raw = String(candidate || '').trim().replace(/^"|"$/g, '');
    if (!raw) return '';
    // Strip trailing icon index like `,0` or `,-101`
    const file = raw.replace(/,\s*-?\d+\s*$/, '').trim().replace(/^"|"$/g, '');
    if (!file) return '';
    if (/lightroom\.exe$/i.test(file) && isExistingExe(file, f)) return file;

    let dir = '';
    try {
      const st = f.statSync(file);
      dir = st.isDirectory() ? file : p.dirname(file);
    } catch {
      dir = p.dirname(file);
    }

    for (let i = 0; dir && i < 8; i++) {
      const direct = p.join(dir, LR_EXE_NAME);
      if (isExistingExe(direct, f)) return direct;

      const parent = p.dirname(dir);
      const isDriveRoot = parent === dir;
      // Avoid enumerating the entire drive root if we climbed all the way up
      if (!isDriveRoot) {
        try {
          const entries = f.readdirSync(dir, { withFileTypes: true })
            .filter((ent) => ent && ent.isDirectory())
            .sort((a, b) => rankSubdirName(b.name) - rankSubdirName(a.name));
          for (const ent of entries) {
            const sub = p.join(dir, ent.name, LR_EXE_NAME);
            if (isExistingExe(sub, f)) return sub;
          }
        } catch {}
      }
      if (isDriveRoot) break;
      dir = parent;
    }
  } catch {}
  return '';
}

/**
 * Extract `Lightroom.exe` from a Windows shell open command string such as
 * `"D:\摄影\Adobe Lightroom Classic\Lightroom.exe" "%1"`.
 */
function extractExeFromCommand(cmd, opts) {
  const raw = String(cmd || '').trim();
  if (!raw) return '';
  const candidates = [];
  const quoted = raw.match(/"([^"]+?\.exe)"/gi) || [];
  for (const q of quoted) candidates.push(q.replace(/^"|"$/g, ''));
  const bare = raw.match(/([A-Za-z]:\\[^\r\n"]*?Lightroom\.exe)/i);
  if (bare) candidates.push(bare[1]);
  // Also allow raw value directly (e.g. App Paths default value)
  candidates.push(raw);
  for (const c of candidates) {
    const exe = resolveFromIconOrDir(c, opts);
    if (exe) return exe;
  }
  return '';
}

function getDefaultReadShortcutLink() {
  try {
    const electron = require('electron');
    if (electron && electron.shell && typeof electron.shell.readShortcutLink === 'function') {
      return (lnkPath) => electron.shell.readShortcutLink(lnkPath);
    }
  } catch {}
  return null;
}

/**
 * Level 2: Resolve from Windows Start Menu & Desktop `.lnk` shortcuts.
 * Uses Electron's native `shell.readShortcutLink` (Win32 IShellLinkW, Unicode-safe, <2ms).
 */
function resolveFromShortcuts(opts) {
  const o = opts || {};
  const f = o.fs || fs;
  const p = o.path || path;
  const env = o.env || process.env;
  const readLink = o.readShortcutLink !== undefined ? o.readShortcutLink : getDefaultReadShortcutLink();
  if (typeof readLink !== 'function') return '';

  const baseDirs = [];
  const addDir = (d) => { if (d && !baseDirs.includes(d)) baseDirs.push(d); };
  if (env.ProgramData) addDir(p.join(env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (env.APPDATA) addDir(p.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (env.PUBLIC) addDir(p.join(env.PUBLIC, 'Desktop'));
  if (env.USERPROFILE) addDir(p.join(env.USERPROFILE, 'Desktop'));

  const lnks = [];
  const scanDirForLnks = (dir, allowSubdirs) => {
    let entries = null;
    try { entries = f.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent || !ent.name) continue;
      if (ent.isFile() && /lightroom.*\.lnk$/i.test(ent.name)) {
        lnks.push({
          fullPath: p.join(dir, ent.name),
          score: rankDisplayName(ent.name.replace(/\.lnk$/i, ''))
        });
      } else if (allowSubdirs && ent.isDirectory() && /(adobe|lightroom|photo|摄影|后期)/i.test(ent.name)) {
        scanDirForLnks(p.join(dir, ent.name), false);
      }
    }
  };

  for (const d of baseDirs) {
    scanDirForLnks(d, /Start Menu/i.test(d));
  }

  lnks.sort((a, b) => b.score - a.score);
  for (const item of lnks) {
    try {
      const info = readLink(item.fullPath);
      if (!info) continue;
      for (const field of [info.target, info.icon]) {
        const exe = resolveFromIconOrDir(field, { fs: f, path: p });
        if (exe) return exe;
      }
    } catch {}
  }
  return '';
}

/**
 * Level 3: Standard Windows Program Files / system drive paths (fast, no network drives).
 */
function resolveFromStandardDirs(opts) {
  const o = opts || {};
  const f = o.fs || fs;
  const p = o.path || path;
  const env = o.env || process.env;

  const roots = [];
  const add = (dir) => { if (dir && !roots.includes(dir)) roots.push(dir); };

  const pf = env.ProgramFiles || env.PROGRAMFILES;
  const pf86 = env['ProgramFiles(x86)'];
  const sysDrive = (env.SystemDrive || 'C:').replace(/\\+$/, '');

  if (pf) {
    add(p.join(pf, 'Adobe', 'Adobe Lightroom Classic'));
    add(p.join(pf, 'Adobe', 'Adobe Lightroom'));
  }
  if (pf86) {
    add(p.join(pf86, 'Adobe', 'Adobe Lightroom Classic'));
    add(p.join(pf86, 'Adobe', 'Adobe Lightroom'));
  }
  add(p.join(sysDrive + '\\', 'Program Files', 'Adobe', 'Adobe Lightroom Classic'));
  add(p.join(sysDrive + '\\', 'Program Files (x86)', 'Adobe', 'Adobe Lightroom Classic'));
  add(p.join(sysDrive + '\\', 'Adobe', 'Adobe Lightroom Classic'));
  add(p.join(sysDrive + '\\', 'Adobe Lightroom Classic'));

  for (const r of roots) {
    const exe = p.join(r, LR_EXE_NAME);
    if (isExistingExe(exe, f)) return exe;
  }
  return '';
}

function runExecAsync(file, args, opts) {
  const execFn = (opts && opts.execFile) || childProcess.execFile;
  const timeout = (opts && opts.timeout) || 4000;
  return new Promise((resolve) => {
    try {
      execFn(file, args, {
        encoding: 'utf8',
        timeout,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      }, (err, stdout) => {
        if (err && !stdout) return resolve('');
        resolve(String(stdout || ''));
      });
    } catch {
      resolve('');
    }
  });
}

/**
 * Parse `reg query <key>` text output into key-value entries.
 */
function parseRegValues(output) {
  const map = {};
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = line.match(/^\s+([^\s]+|\(Default\)|\(默认\))\s+REG_[A-Z0-9_]+\s+(.*)$/i);
    if (!m) continue;
    const key = m[1].trim();
    const val = m[2].trim();
    map[key.toLowerCase()] = val;
  }
  return map;
}

/**
 * Sort parsed Uninstall records by (Classic match rank desc, semantic version desc)
 * and return the first existing `Lightroom.exe`.
 */
function pickBestUninstallEntry(records, opts) {
  const scored = [];
  for (const rec of (records || [])) {
    if (!rec) continue;
    const rank = rankDisplayName(rec.displayName);
    if (rank <= 0) continue;
    scored.push({
      rank,
      version: String(rec.displayVersion || ''),
      icon: String(rec.displayIcon || ''),
      loc: String(rec.installLocation || '')
    });
  }
  scored.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return compareVersions(b.version, a.version);
  });
  for (const item of scored) {
    for (const candidate of [item.icon, item.loc]) {
      if (!candidate) continue;
      const exe = resolveFromIconOrDir(candidate, opts);
      if (exe) return exe;
    }
  }
  return '';
}

/**
 * Level 4: Async `reg.exe` lookup (no PowerShell required).
 * Checks: `.lrcat` file association -> `App Paths\Lightroom.exe` -> Uninstall registry keys.
 */
async function resolveFromRegExe(opts) {
  const o = opts || {};
  const regOpts = { execFile: o.execFile, timeout: 3000 };

  // 4a. `.lrcat` catalog file association (registered by Adobe installers even for deep custom paths)
  try {
    const extOut = await runExecAsync('reg.exe', ['query', 'HKCR\\.lrcat', '/ve'], regOpts);
    const extVals = parseRegValues(extOut);
    const progId = extVals['(default)'] || extVals['(默认)'] || '';
    if (progId) {
      const cmdOut = await runExecAsync('reg.exe', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve'], regOpts);
      const cmdVals = parseRegValues(cmdOut);
      const cmd = cmdVals['(default)'] || cmdVals['(默认)'] || '';
      const exe = extractExeFromCommand(cmd, o);
      if (exe) return exe;
    }
  } catch {}

  // 4b. App Paths (rare for LRC, but fast to check in case user/installer registered it)
  for (const root of [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Lightroom.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Lightroom.exe'
  ]) {
    try {
      const out = await runExecAsync('reg.exe', ['query', root, '/ve'], regOpts);
      const vals = parseRegValues(out);
      const val = vals['(default)'] || vals['(默认)'] || '';
      const exe = extractExeFromCommand(val, o);
      if (exe) return exe;
    } catch {}
  }

  // 4c. Uninstall registry keys (targeted search `/f Lightroom /d` keeps output tiny and fast)
  const uninstallRoots = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  const matchedKeys = new Set();
  await Promise.all(uninstallRoots.map(async (root) => {
    const out = await runExecAsync('reg.exe', ['query', root, '/s', '/f', 'Lightroom', '/d'], regOpts);
    let curKey = '';
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^HKEY_/i.test(trimmed)) {
        curKey = trimmed;
      } else if (curKey && /DisplayName\s+REG_/i.test(trimmed)) {
        matchedKeys.add(curKey);
      }
    }
  }));

  if (matchedKeys.size > 0) {
    const records = await Promise.all(Array.from(matchedKeys).slice(0, 12).map(async (key) => {
      const out = await runExecAsync('reg.exe', ['query', key], regOpts);
      const vals = parseRegValues(out);
      return {
        displayName: vals.displayname || '',
        displayVersion: vals.displayversion || '',
        displayIcon: vals.displayicon || '',
        installLocation: vals.installlocation || ''
      };
    }));
    const exe = pickBestUninstallEntry(records, o);
    if (exe) return exe;
  }

  return '';
}

/**
 * Level 5: Async PowerShell lookup.
 * Returns `{ exe, fixedDrives }`.
 * - Reads running `Lightroom` process executable path
 * - Reads UTF-8 Uninstall keys (handles Chinese install paths where reg.exe codepage might mangle)
 * - Enumerates ready fixed local drives so Level 6 never touches offline NAS / empty card readers
 */
async function queryPowerShellInfo(opts) {
  const o = opts || {};
  const ps = [
    '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);',
    "$ErrorActionPreference='SilentlyContinue';",
    "$p=Get-Process Lightroom -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path;",
    "if($p){ Write-Output ('PROC=' + $p) }",
    "$roots=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "$ks=Get-ItemProperty $roots | Where-Object { $_.DisplayName -like '*Lightroom*' };",
    "foreach($k in $ks){",
    "  $obj=@{ displayName=[string]$k.DisplayName; displayVersion=[string]$k.DisplayVersion; displayIcon=[string]$k.DisplayIcon; installLocation=[string]$k.InstallLocation };",
    "  Write-Output ('UNINST=' + ($obj | ConvertTo-Json -Compress))",
    "}",
    "$dr=([System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.Name.TrimEnd('\\') }) -join ',';",
    "if($dr){ Write-Output ('DRIVES=' + $dr) }"
  ].join(' ');

  const out = await runExecAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', ps],
    { execFile: o.execFile, timeout: 6500 }
  );

  let procPath = '';
  const uninstallRecords = [];
  let fixedDrives = [];

  for (const ln of String(out || '').split(/\r?\n/)) {
    if (ln.startsWith('PROC=')) {
      procPath = ln.slice(5).trim();
    } else if (ln.startsWith('UNINST=')) {
      try {
        const parsed = JSON.parse(ln.slice(7).trim());
        if (parsed && typeof parsed === 'object') uninstallRecords.push(parsed);
      } catch {}
    } else if (ln.startsWith('DRIVES=')) {
      fixedDrives = ln.slice(7).split(',').map((d) => d.trim()).filter((d) => /^[A-Za-z]:$/.test(d));
    }
  }

  let exe = '';
  if (procPath) exe = resolveFromIconOrDir(procPath, o);
  if (!exe && uninstallRecords.length) exe = pickBestUninstallEntry(uninstallRecords, o);

  return { exe, fixedDrives };
}

/**
 * Level 6: Shallow scan on local ready fixed drives (for portable/unregistered installs).
 * Never scans network mapped drives (e.g. Z:\ NAS) when `fixedDrives` is known,
 * and falls back conservatively to C:..H: if PowerShell drive enumeration is unavailable.
 */
function scanLocalFixedDrives(fixedDrives, opts) {
  const o = opts || {};
  const f = o.fs || fs;
  const p = o.path || path;
  const env = o.env || process.env;

  let drives = Array.isArray(fixedDrives) && fixedDrives.length
    ? fixedDrives.slice()
    : ['C:', 'D:', 'E:', 'F:', 'G:', 'H:'];

  const sysDrive = String(env.SystemDrive || '').trim().replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(sysDrive) && !drives.some((d) => d.toUpperCase() === sysDrive.toUpperCase())) {
    drives.unshift(sysDrive);
  }

  // Pass 1: standard Adobe layouts on each fixed drive
  for (const drv of drives) {
    const root = drv + '\\';
    try { if (!f.existsSync(root)) continue; } catch { continue; }
    const candidates = [
      p.join(root, 'Program Files', 'Adobe', 'Adobe Lightroom Classic', LR_EXE_NAME),
      p.join(root, 'Program Files (x86)', 'Adobe', 'Adobe Lightroom Classic', LR_EXE_NAME),
      p.join(root, 'Adobe', 'Adobe Lightroom Classic', LR_EXE_NAME),
      p.join(root, 'Adobe Lightroom Classic', LR_EXE_NAME)
    ];
    for (const exe of candidates) {
      if (isExistingExe(exe, f)) return exe;
    }
  }

  // Pass 2: shallow top-level folder scan (e.g. D:\LRC\Adobe Lightroom Classic\Lightroom.exe)
  const rels = [
    LR_EXE_NAME,
    p.join('Adobe Lightroom Classic', LR_EXE_NAME),
    p.join('Lightroom Classic', LR_EXE_NAME),
    p.join('Adobe', 'Adobe Lightroom Classic', LR_EXE_NAME),
    p.join('Adobe', LR_EXE_NAME)
  ];

  for (const drv of drives) {
    const root = drv + '\\';
    let entries = null;
    try { entries = f.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    const dirs = entries
      .filter((ent) => ent && ent.isDirectory() && !SKIP_TOP_DIRS_RE.test(ent.name))
      .sort((a, b) => rankSubdirName(b.name) - rankSubdirName(a.name));
    for (const ent of dirs) {
      for (const rel of rels) {
        const exe = p.join(root, ent.name, rel);
        if (isExistingExe(exe, f)) return exe;
      }
    }
  }

  return '';
}

/**
 * Resolve Windows `Lightroom.exe` asynchronously across all 7 priority levels.
 * @returns {Promise<{exe:string, source:string}>}
 */
async function resolveLightroomExe(opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  if (platform !== 'win32') return { exe: '', source: '' };

  const f = o.fs || fs;
  const p = o.path || path;
  const env = o.env || process.env;
  const useCache = o.useCache !== false;

  // L0: Env override
  const envOverride = String(env.JP_LIGHTROOM_EXE || '').trim().replace(/^"|"$/g, '');
  if (envOverride && isExistingExe(envOverride, f)) {
    return { exe: envOverride, source: 'env' };
  }

  // L1: Saved user configured path (takes precedence over in-memory cache)
  const configured = String(o.configuredPath || '').trim().replace(/^"|"$/g, '');
  if (configured && isExistingExe(configured, f)) {
    if (useCache) _cachedExe = configured;
    return { exe: configured, source: 'configured' };
  }

  // L1b: In-memory cache from previous resolution
  if (useCache && _cachedExe && isExistingExe(_cachedExe, f)) {
    return { exe: _cachedExe, source: 'cache' };
  }

  const checkOpts = { fs: f, path: p, env, execFile: o.execFile, readShortcutLink: o.readShortcutLink };

  // L2: Start Menu & Desktop `.lnk` shortcuts
  const byShortcut = resolveFromShortcuts(checkOpts);
  if (byShortcut) {
    if (useCache) _cachedExe = byShortcut;
    return { exe: byShortcut, source: 'shortcut' };
  }

  // L3: Standard Program Files / SystemDrive paths
  const byStd = resolveFromStandardDirs(checkOpts);
  if (byStd) {
    if (useCache) _cachedExe = byStd;
    return { exe: byStd, source: 'standard' };
  }

  // L4: Async `reg.exe` (.lrcat association, App Paths, Uninstall)
  const byReg = await resolveFromRegExe(checkOpts);
  if (byReg) {
    if (useCache) _cachedExe = byReg;
    return { exe: byReg, source: 'registry' };
  }

  // L5: Async PowerShell (running process + UTF-8 Uninstall + ready fixed drives)
  const psInfo = await queryPowerShellInfo(checkOpts);
  if (psInfo.exe) {
    if (useCache) _cachedExe = psInfo.exe;
    return { exe: psInfo.exe, source: 'powershell' };
  }

  // L6: Shallow scan on local ready fixed drives
  const byScan = scanLocalFixedDrives(psInfo.fixedDrives, checkOpts);
  if (byScan) {
    if (useCache) _cachedExe = byScan;
    return { exe: byScan, source: 'drive-scan' };
  }

  return { exe: '', source: '' };
}

/**
 * Launch Adobe Lightroom Classic on macOS or Windows.
 * Never swallows errors; returns `{ ok: true, path?, source? }` or `{ ok: false, error }`.
 */
async function launchLightroom(opts) {
  const o = opts || {};
  const platform = o.platform || process.platform;
  const execFn = o.execFile || childProcess.execFile;
  const spawnFn = o.spawn || childProcess.spawn;
  const p = o.path || path;
  const log = typeof o.log === 'function' ? o.log : () => {};

  try {
    if (platform === 'darwin') {
      await new Promise((resolve, reject) => {
        execFn('open', ['-a', 'Adobe Lightroom Classic'], (err) => (err ? reject(err) : resolve()));
      });
      log('[lr-launch] darwin open -a "Adobe Lightroom Classic"');
      return { ok: true, source: 'darwin-open' };
    }

    if (platform === 'win32') {
      const found = await resolveLightroomExe(o);
      if (!found || !found.exe) {
        log('[lr-launch] Lightroom.exe not found');
        return { ok: false, error: 'lightroom_not_found' };
      }
      log(`[lr-launch] spawn (${found.source}) ${found.exe}`);
      await new Promise((resolve, reject) => {
        let settled = false;
        const child = spawnFn(found.exe, [], {
          cwd: p.dirname(found.exe),
          detached: true,
          stdio: 'ignore',
          windowsHide: false
        });
        child.once('error', (err) => {
          if (!settled) { settled = true; reject(err); }
        });
        child.once('spawn', () => {
          if (!settled) {
            settled = true;
            try { if (typeof child.unref === 'function') child.unref(); } catch {}
            resolve();
          }
        });
      });
      return { ok: true, path: found.exe, source: found.source };
    }

    return { ok: false, error: 'unsupported_platform' };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    log('[lr-launch] failed: ' + msg);
    return { ok: false, error: msg };
  }
}

module.exports = {
  LR_EXE_NAME,
  clearCache,
  isExistingExe,
  rankDisplayName,
  resolveFromIconOrDir,
  extractExeFromCommand,
  resolveFromShortcuts,
  resolveFromStandardDirs,
  parseRegValues,
  pickBestUninstallEntry,
  resolveFromRegExe,
  queryPowerShellInfo,
  scanLocalFixedDrives,
  resolveLightroomExe,
  launchLightroom
};
