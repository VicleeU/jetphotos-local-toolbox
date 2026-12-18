'use strict';

/**
 * lr-bridge · plugin-installer.js
 *
 * One-click install / update / detect for `JPWorkbench.lrplugin`.
 *   macOS   : ~/Library/Application Support/Adobe/Lightroom/Modules/JPWorkbench.lrplugin
 *   Windows : %APPDATA%\Adobe\Lightroom\Modules\JPWorkbench.lrplugin
 *   Linux   : ~/.config/Adobe/Lightroom/Modules (dev convenience, not advertised)
 *
 * Install is atomic-ish: copy into a temp sibling, swap old -> .bak, move temp
 * into place, then delete the backup. Never touches other modules.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PLUGIN_DIR_NAME = 'JPWorkbench.lrplugin';

function normPlatform(p) {
  const v = String(p || process.platform).toLowerCase();
  if (v === 'macos' || v === 'mac' || v === 'darwin') return 'darwin';
  if (v === 'windows' || v === 'win') return 'win32';
  return v;
}

function modulesRoot(opts) {
  const o = opts || {};
  const platform = normPlatform(o.platform);
  const home = o.home || os.homedir();
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Adobe', 'Lightroom', 'Modules');
  }
  if (platform === 'win32') {
    const appData = o.appData || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Adobe', 'Lightroom', 'Modules');
  }
  return path.join(home, '.config', 'Adobe', 'Lightroom', 'Modules');
}

function targetDir(opts) {
  const o = opts || {};
  return o.targetDir ? o.targetDir : path.join(modulesRoot(o), PLUGIN_DIR_NAME);
}

/** Parse Info.lua version fields. Returns '' when unreadable. */
function readPluginVersion(pluginDir) {
  try {
    const txt = fs.readFileSync(path.join(pluginDir, 'Info.lua'), 'utf8');
    const m = txt.match(/VERSION\s*=\s*\{([^}]*)\}/i);
    if (m) {
      const body = m[1];
      const num = function (k) {
        const r = body.match(new RegExp(k + '\\s*=\\s*(\\d+)', 'i'));
        return r ? r[1] : '0';
      };
      const rev = body.match(/revision\s*=\s*(\d+)/i);
      if (/major\s*=/i.test(body)) {
        return num('major') + '.' + num('minor') + '.' + (rev ? rev[1] : num('revision'));
      }
    }
    const plain = txt.match(/PLAIN_VERSION\s*=\s*["']([\d.]+)["']/i);
    if (plain) return plain[1];
    const anyVer = txt.match(/["']version["']\s*:\s*["']([\d.]+)["']/i);
    if (anyVer) return anyVer[1];
  } catch (e) { /* unreadable */ }
  return '';
}

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(function (n) { return parseInt(n, 10) || 0; });
  const pb = String(b || '0').split('.').map(function (n) { return parseInt(n, 10) || 0; });
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * @returns {{platform:string, pluginDir:string, modulesRoot:string, installed:boolean,
 *            version:string, sourceDir:string, sourceVersion:string,
 *            needsUpdate:boolean, sourceAvailable:boolean}}
 */
function detectPlugin(opts) {
  const o = opts || {};
  const dir = targetDir(o);
  const sourceDir = o.sourceDir || defaultSourceDir();
  const installed = fs.existsSync(path.join(dir, 'Info.lua'));
  const version = installed ? readPluginVersion(dir) : '';
  const sourceAvailable = fs.existsSync(path.join(sourceDir, 'Info.lua'));
  const sourceVersion = sourceAvailable ? readPluginVersion(sourceDir) : '';
  let needsUpdate = false;
  if (installed && sourceAvailable && sourceVersion) {
    const cmp = compareVersions(sourceVersion, version);
    needsUpdate = cmp > 0 || (cmp === 0 && dirSignature(dir) !== dirSignature(sourceDir));
  }
  return {
    platform: normPlatform(o.platform),
    pluginDir: dir,
    modulesRoot: modulesRoot(o),
    installed: installed,
    version: version,
    sourceDir: sourceDir,
    sourceVersion: sourceVersion,
    sourceAvailable: sourceAvailable,
    needsUpdate: needsUpdate
  };
}

function defaultSourceDir() {
  // Packaged Electron: <resources>/lr-plugin/JPWorkbench.lrplugin
  // Dev: jp-lr-plugin/JPWorkbench.lrplugin next to jp-desktop/ (same parent repo)
  const candidates = [
    path.join(process.resourcesPath || '', 'lr-plugin', PLUGIN_DIR_NAME),
    path.join(__dirname, '..', '..', 'jp-lr-plugin', PLUGIN_DIR_NAME),
    path.join(__dirname, '..', 'jp-lr-plugin', PLUGIN_DIR_NAME)
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, 'Info.lua'))) return c; } catch (e) {}
  }
  return candidates[1];
}

/** Content signature of a plugin directory (relative path + bytes). '' when unreadable. */
function dirSignature(dir) {
  try {
    const files = [];
    (function walk(cur, rel) {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        if (ent.name === '.DS_Store' || ent.name.charAt(0) === '.') continue;
        const abs = path.join(cur, ent.name);
        const r = rel ? path.join(rel, ent.name) : ent.name;
        if (ent.isDirectory()) walk(abs, r);
        else if (ent.isFile()) files.push(r);
      }
    })(dir, '');
    files.sort();
    const h = crypto.createHash('sha1');
    for (const f of files) {
      h.update(f);
      h.update('\0');
      h.update(fs.readFileSync(path.join(dir, f)));
      h.update('\0');
    }
    return h.digest('hex');
  } catch (e) { return ''; }
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {}
}

/**
 * Install or update the plugin.
 * @returns {{ok:boolean, action:'installed'|'updated'|'unchanged'|'repaired', targetPath:string,
 *            version:string, previousVersion:string, backupPath:string, error?:string}}
 */
function installPlugin(opts) {
  const o = opts || {};
  const src = o.sourceDir || defaultSourceDir();
  const dst = targetDir(o);
  const result = {
    ok: false, action: '', targetPath: dst, version: '',
    previousVersion: '', backupPath: '', error: ''
  };
  if (!fs.existsSync(path.join(src, 'Info.lua'))) {
    result.error = 'plugin_source_missing';
    return result;
  }
  result.version = readPluginVersion(src);
  const existed = fs.existsSync(dst);
  if (existed) {
    result.previousVersion = readPluginVersion(dst);
    if (!o.force && result.previousVersion && result.version &&
        compareVersions(result.previousVersion, result.version) === 0 &&
        dirSignature(dst) === dirSignature(src)) {
      result.ok = true;
      result.action = 'unchanged';
      return result;
    }
  }
  const tmp = dst + '.jptmp-' + process.pid + '-' + Date.now();
  const bak = dst + '.jpbak';
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    rmrf(tmp);
    fs.cpSync(src, tmp, { recursive: true });
    if (existed) {
      rmrf(bak);
      fs.renameSync(dst, bak);
      result.backupPath = bak;
    }
    try {
      fs.renameSync(tmp, dst);
    } catch (e) {
      // Roll back if swap failed
      if (existed && fs.existsSync(bak) && !fs.existsSync(dst)) {
        try { fs.renameSync(bak, dst); } catch (e2) {}
      }
      throw e;
    }
    if (existed && fs.existsSync(bak)) rmrf(bak);
    result.ok = true;
    result.action = existed ? 'updated' : 'installed';
    result.version = readPluginVersion(dst) || result.version;
    return result;
  } catch (e) {
    rmrf(tmp);
    result.error = e.code || e.message || 'install_failed';
    return result;
  }
}

module.exports = {
  PLUGIN_DIR_NAME,
  normPlatform,
  modulesRoot,
  targetDir,
  defaultSourceDir,
  readPluginVersion,
  compareVersions,
  dirSignature,
  detectPlugin,
  installPlugin
};
