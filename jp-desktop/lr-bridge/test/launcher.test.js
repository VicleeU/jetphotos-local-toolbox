'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');

const launcher = require('../launcher');

/**
 * In-memory Windows filesystem mock using `path.win32` normalization.
 * Allows deterministic testing of Windows drive/folder/registry scenarios on any OS.
 */
function makeWinFs(filePaths, opts) {
  const o = opts || {};
  const blockedDrives = new Set((o.blockedDrives || []).map((d) => d.toUpperCase()));
  const files = new Set();
  const dirs = new Set();
  const touched = [];

  const norm = (p) => path.win32.normalize(String(p || '')).replace(/[\\/]+$/, (m, idx, str) => {
    // Keep trailing backslash on drive root like "C:\"
    return (idx === 2 && /^[A-Za-z]:/.test(str)) ? '\\' : '';
  });

  const addDirChain = (dirPath) => {
    let cur = norm(dirPath);
    while (cur) {
      dirs.add(cur.toLowerCase());
      const parent = norm(path.win32.dirname(cur));
      if (!parent || parent.toLowerCase() === cur.toLowerCase()) break;
      cur = parent;
    }
  };

  for (const fp of (filePaths || [])) {
    const n = norm(fp);
    files.add(n.toLowerCase());
    addDirChain(path.win32.dirname(n));
  }

  const checkBlocked = (p) => {
    const m = String(p || '').match(/^([A-Za-z]:)/);
    if (m && blockedDrives.has(m[1].toUpperCase())) {
      throw new Error('BLOCKED_NETWORK_DRIVE_TOUCHED: ' + p);
    }
  };

  return {
    touched,
    existsSync(p) {
      touched.push(String(p));
      checkBlocked(p);
      const k = norm(p).toLowerCase();
      return files.has(k) || dirs.has(k);
    },
    statSync(p) {
      touched.push(String(p));
      checkBlocked(p);
      const k = norm(p).toLowerCase();
      if (files.has(k)) return { isFile: () => true, isDirectory: () => false };
      if (dirs.has(k)) return { isFile: () => false, isDirectory: () => true };
      const err = new Error('ENOENT: ' + p);
      err.code = 'ENOENT';
      throw err;
    },
    readdirSync(dir) {
      touched.push(String(dir));
      checkBlocked(dir);
      const base = norm(dir).toLowerCase();
      if (!dirs.has(base)) {
        const err = new Error('ENOENT: ' + dir);
        err.code = 'ENOENT';
        throw err;
      }
      const seen = new Map();
      const collect = (set, isDir) => {
        for (const entry of set) {
          if (entry === base) continue;
          const parent = norm(path.win32.dirname(entry)).toLowerCase();
          if (parent !== base) continue;
          const name = path.win32.basename(entry);
          if (!seen.has(name.toLowerCase())) {
            seen.set(name.toLowerCase(), {
              name,
              isDirectory: () => isDir,
              isFile: () => !isDir
            });
          }
        }
      };
      collect(dirs, true);
      collect(files, false);
      return Array.from(seen.values());
    }
  };
}

function noopExec(_file, _args, _opts, cb) {
  cb(new Error('not_available'), '');
}

test('L0 env JP_LIGHTROOM_EXE takes top priority', async () => {
  launcher.clearCache();
  const exe = 'E:\\CustomEnv\\Lightroom.exe';
  const vfs = makeWinFs([exe, 'C:\\Program Files\\Adobe\\Adobe Lightroom Classic\\Lightroom.exe']);
  const res = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { JP_LIGHTROOM_EXE: exe, ProgramFiles: 'C:\\Program Files', SystemDrive: 'C:' },
    readShortcutLink: null,
    execFile: noopExec,
    useCache: false
  });
  assert.equal(res.exe, exe);
  assert.equal(res.source, 'env');
});

test('L1 configuredPath takes precedence and falls back cleanly when stale', async () => {
  launcher.clearCache();
  const savedExe = 'F:\\Portable\\LR14\\Lightroom.exe';
  const stdExe = 'C:\\Program Files\\Adobe\\Adobe Lightroom Classic\\Lightroom.exe';
  const vfs1 = makeWinFs([savedExe, stdExe]);

  const hit = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs1,
    path: path.win32,
    env: { ProgramFiles: 'C:\\Program Files', SystemDrive: 'C:' },
    configuredPath: savedExe,
    readShortcutLink: null,
    execFile: noopExec,
    useCache: false
  });
  assert.equal(hit.exe, savedExe);
  assert.equal(hit.source, 'configured');

  // If saved path no longer exists, fall back to standard dir without error
  const vfs2 = makeWinFs([stdExe]);
  const fallback = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs2,
    path: path.win32,
    env: { ProgramFiles: 'C:\\Program Files', SystemDrive: 'C:' },
    configuredPath: savedExe,
    readShortcutLink: null,
    execFile: noopExec,
    useCache: false
  });
  assert.equal(fallback.exe, stdExe);
  assert.equal(fallback.source, 'standard');
});

test('L2 Start Menu .lnk resolves deep nested Chinese install directory without shell calls', async () => {
  launcher.clearCache();
  const lnk = 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Adobe Lightroom Classic.lnk';
  const targetExe = 'E:\\我的软件\\摄影后期\\Adobe\\LR14\\Lightroom.exe';
  const vfs = makeWinFs([lnk, targetExe]);
  let execCalled = false;

  const res = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { ProgramData: 'C:\\ProgramData', SystemDrive: 'C:' },
    readShortcutLink: (p) => {
      assert.equal(p.toLowerCase(), lnk.toLowerCase());
      return { target: targetExe };
    },
    execFile: () => { execCalled = true; },
    useCache: false
  });
  assert.equal(res.exe, targetExe);
  assert.equal(res.source, 'shortcut');
  assert.equal(execCalled, false);
});

test('L4 reg.exe resolves .lrcat file association even when PowerShell is disabled', async () => {
  launcher.clearCache();
  const deepExe = 'E:\\Apps\\PhotoTools\\Adobe\\LRC14\\Lightroom.exe';
  const vfs = makeWinFs([deepExe]);

  const mockExec = (file, args, _opts, cb) => {
    if (file === 'reg.exe' && args[1] === 'HKCR\\.lrcat') {
      return cb(null, '\r\nHKEY_CLASSES_ROOT\\.lrcat\r\n    (Default)    REG_SZ    Adobe.Lightroom.Catalog\r\n');
    }
    if (file === 'reg.exe' && args[1] === 'HKCR\\Adobe.Lightroom.Catalog\\shell\\open\\command') {
      return cb(null, `\r\nHKEY_CLASSES_ROOT\\Adobe.Lightroom.Catalog\\shell\\open\\command\r\n    (Default)    REG_SZ    "${deepExe}" "%1"\r\n`);
    }
    cb(new Error('disabled'), '');
  };

  const res = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { SystemDrive: 'C:' },
    readShortcutLink: null,
    execFile: mockExec,
    useCache: false
  });
  assert.equal(res.exe, deepExe);
  assert.equal(res.source, 'registry');
});

test('L4 Uninstall entries sort by semantic version (14.2 beats 9.4) and resolve DisplayIcon/InstallLocation', async () => {
  launcher.clearCache();
  const oldExe = 'C:\\OldLR\\Lightroom.exe';
  const newExe = 'D:\\LRC\\Adobe Lightroom Classic\\Lightroom.exe';
  const vfs = makeWinFs([oldExe, newExe]);

  const best = launcher.pickBestUninstallEntry([
    {
      displayName: 'Adobe Lightroom Classic',
      displayVersion: '9.4',
      displayIcon: `"${oldExe}",0`,
      installLocation: 'C:\\OldLR'
    },
    {
      displayName: 'Adobe Lightroom Classic',
      displayVersion: '14.2.1',
      displayIcon: 'D:\\LRC\\Adobe Lightroom Classic\\Resources\\Installer\\InstallerIcon\\lrc_pkg.ico,0',
      installLocation: 'D:\\LRC'
    }
  ], { fs: vfs, path: path.win32 });

  assert.equal(best.toLowerCase(), newExe.toLowerCase());
});

test('L5 PowerShell resolves running process & UTF-8 Chinese path', async () => {
  launcher.clearCache();
  const cnExe = 'D:\\摄影工具\\后期软件\\Lightroom.exe';
  const vfs = makeWinFs([cnExe]);

  const mockExec = (file, _args, _opts, cb) => {
    if (file === 'powershell.exe') {
      return cb(null, `PROC=${cnExe}\r\nDRIVES=C:,D:\r\n`);
    }
    cb(new Error('not_found'), '');
  };

  const res = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { SystemDrive: 'C:' },
    readShortcutLink: null,
    execFile: mockExec,
    useCache: false
  });
  assert.equal(res.exe, cnExe);
  assert.equal(res.source, 'powershell');
});

test('L6 fixed-drive shallow scan finds D:\\LRC\\Adobe Lightroom Classic without touching offline Z:\\ NAS', async () => {
  launcher.clearCache();
  const exe = 'D:\\LRC\\Adobe Lightroom Classic\\Lightroom.exe';
  const vfs = makeWinFs([exe], { blockedDrives: ['Z:'] });

  const mockExec = (file, _args, _opts, cb) => {
    if (file === 'powershell.exe') {
      return cb(null, 'DRIVES=C:,D:\r\n');
    }
    cb(new Error('not_found'), '');
  };

  const res = await launcher.resolveLightroomExe({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { SystemDrive: 'C:' },
    readShortcutLink: null,
    execFile: mockExec,
    useCache: false
  });
  assert.equal(res.exe.toLowerCase(), exe.toLowerCase());
  assert.equal(res.source, 'drive-scan');
});

test('launchLightroom returns lightroom_not_found when nothing matches on Windows', async () => {
  launcher.clearCache();
  const vfs = makeWinFs([]);
  const logs = [];
  const res = await launcher.launchLightroom({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { SystemDrive: 'C:' },
    readShortcutLink: null,
    execFile: noopExec,
    log: (m) => logs.push(m),
    useCache: false
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'lightroom_not_found');
  assert.ok(logs.some((l) => l.includes('not found')));
});

test('launchLightroom spawns resolved Windows exe detached with cwd and unref()', async () => {
  launcher.clearCache();
  const exe = 'D:\\LRC\\Adobe Lightroom Classic\\Lightroom.exe';
  const vfs = makeWinFs([exe]);
  let spawnCall = null;
  let unreffed = false;

  const mockSpawn = (cmd, args, opts) => {
    spawnCall = { cmd, args, opts };
    const ee = new EventEmitter();
    ee.unref = () => { unreffed = true; };
    process.nextTick(() => ee.emit('spawn'));
    return ee;
  };

  const res = await launcher.launchLightroom({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { JP_LIGHTROOM_EXE: exe },
    spawn: mockSpawn,
    useCache: false
  });
  assert.equal(res.ok, true);
  assert.equal(res.path, exe);
  assert.equal(res.source, 'env');
  assert.equal(spawnCall.cmd, exe);
  assert.deepEqual(spawnCall.args, []);
  assert.equal(spawnCall.opts.detached, true);
  assert.equal(spawnCall.opts.windowsHide, false);
  assert.equal(spawnCall.opts.cwd, 'D:\\LRC\\Adobe Lightroom Classic');
  assert.equal(unreffed, true);
});

test('launchLightroom surfaces spawn errors honestly instead of swallowing', async () => {
  launcher.clearCache();
  const exe = 'D:\\LRC\\Lightroom.exe';
  const vfs = makeWinFs([exe]);

  const mockSpawn = () => {
    const ee = new EventEmitter();
    process.nextTick(() => ee.emit('error', new Error('EACCES permission denied')));
    return ee;
  };

  const res = await launcher.launchLightroom({
    platform: 'win32',
    fs: vfs,
    path: path.win32,
    env: { JP_LIGHTROOM_EXE: exe },
    spawn: mockSpawn,
    useCache: false
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /EACCES/);
});

test('launchLightroom preserves macOS open -a behavior and reports real errors', async () => {
  const calls = [];
  const okRes = await launcher.launchLightroom({
    platform: 'darwin',
    execFile: (cmd, args, cb) => { calls.push([cmd, args]); cb(null); }
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(calls[0], ['open', ['-a', 'Adobe Lightroom Classic']]);

  const failRes = await launcher.launchLightroom({
    platform: 'darwin',
    execFile: (_cmd, _args, cb) => cb(new Error('Unable to find application'))
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /Unable to find application/);
});
