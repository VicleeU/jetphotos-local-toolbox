'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const startupUtils = require('../startup-utils');

function fakeFs(statImpl) {
  return { promises: { stat: statImpl } };
}

test('statWithTimeout: resolves with stat result when stat completes', async () => {
  const fake = fakeFs(async () => ({ isFile: () => true, size: 123 }));
  const st = await startupUtils.statWithTimeout('C:\\photos\\a.jpg', 200, fake);
  assert.equal(st.isFile(), true);
  assert.equal(st.size, 123);
});

test('statWithTimeout: rejects with ETIMEDOUT when stat never settles', async () => {
  const fake = fakeFs(() => new Promise(() => {}));
  const t0 = Date.now();
  await assert.rejects(
    startupUtils.statWithTimeout('\\\\192.0.2.1\\share\\DSC_4686J.jpg', 60, fake),
    (err) => err && err.code === 'ETIMEDOUT' && /stat timeout/.test(err.message)
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 40 && elapsed < 1000, `elapsed=${elapsed}ms`);
});

test('statWithTimeout: propagates fs errors (ENOENT)', async () => {
  const fake = fakeFs(async () => {
    const err = new Error('ENOENT: no such file or directory');
    err.code = 'ENOENT';
    throw err;
  });
  await assert.rejects(
    startupUtils.statWithTimeout('C:\\missing.jpg', 200, fake),
    (err) => err && err.code === 'ENOENT'
  );
});

test('statWithTimeout: sync throw from stat impl is converted to rejection', async () => {
  const fake = fakeFs(() => { throw new Error('boom'); });
  await assert.rejects(startupUtils.statWithTimeout('x.jpg', 200, fake), /boom/);
});

test('collectImageArgCandidates: packaged starts at argv[1], skips flags and non-image extensions', () => {
  const argv = [
    'C:\\app\\图片试车台.exe',
    '--flag',
    '-x',
    'C:\\photos\\a.JPG',
    'C:\\photos\\notes.txt',
    'C:\\photos\\b.png',
    ''
  ];
  const out = startupUtils.collectImageArgCandidates(argv, true);
  assert.deepEqual(out, [path.resolve('C:\\photos\\a.JPG'), path.resolve('C:\\photos\\b.png')]);
});

test('collectImageArgCandidates: dev mode (not packaged) starts at argv[2]', () => {
  const argv = ['electron.exe', '.', 'C:\\photos\\a.jpg', 'C:\\photos\\b.jpeg'];
  const out = startupUtils.collectImageArgCandidates(argv, false);
  assert.deepEqual(out, [path.resolve('C:\\photos\\a.jpg'), path.resolve('C:\\photos\\b.jpeg')]);
});

test('extractImageArgsAsync: skips hanging path after timeout, keeps good files in order, logs skip', async () => {
  const logs = [];
  const good = path.resolve('C:\\photos\\good.jpg');
  const slow = path.resolve('\\\\192.0.2.1\\share\\DSC_4686J.jpg');
  const missing = path.resolve('C:\\photos\\missing.jpg');
  const fake = fakeFs((p) => {
    if (p === good) return Promise.resolve({ isFile: () => true });
    if (p === slow) return new Promise(() => {}); // 模拟坏盘 / 不可达网络：永不返回
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    return Promise.reject(err);
  });
  const t0 = Date.now();
  const res = await startupUtils.extractImageArgsAsync(
    ['app.exe', slow, good, missing],
    { isPackaged: true, timeoutMs: 80, fs: fake, log: (m) => logs.push(m) }
  );
  const elapsed = Date.now() - t0;
  assert.deepEqual(res.files, [good]);
  assert.equal(res.skipped.length, 2);
  assert.equal(res.skipped[0].path, slow);
  assert.equal(res.skipped[0].code, 'ETIMEDOUT');
  assert.equal(res.skipped[1].path, missing);
  assert.equal(res.skipped[1].code, 'ENOENT');
  assert.ok(logs.some((l) => l.includes('skip arg') && l.includes('stat timeout')), 'timeout logged');
  assert.ok(elapsed < 1000, `should not block on hanging stat, elapsed=${elapsed}ms`);
});

test('extractImageArgsAsync: multiple hanging args time out concurrently (total ~ one timeout)', async () => {
  const fake = fakeFs(() => new Promise(() => {}));
  const t0 = Date.now();
  const res = await startupUtils.extractImageArgsAsync(
    ['app.exe', 'C:\\a\\1.jpg', 'C:\\a\\2.jpg', 'C:\\a\\3.jpg'],
    { isPackaged: true, timeoutMs: 80, fs: fake, log: () => {} }
  );
  const elapsed = Date.now() - t0;
  assert.equal(res.files.length, 0);
  assert.equal(res.skipped.length, 3);
  assert.ok(elapsed < 400, `concurrent timeout expected, elapsed=${elapsed}ms`);
});

test('extractImageArgsAsync: directory / non-file path is skipped with ENOTFILE', async () => {
  const fake = fakeFs(async () => ({ isFile: () => false }));
  const res = await startupUtils.extractImageArgsAsync(['app.exe', 'C:\\photos\\dir.jpg'], { isPackaged: true, timeoutMs: 100, fs: fake });
  assert.equal(res.files.length, 0);
  assert.equal(res.skipped[0].code, 'ENOTFILE');
});

test('createBootLogger: appends timestamped lines and rotates when exceeding maxBytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-bootlog-'));
  const file = path.join(dir, 'logs', 'main.log');
  const log = startupUtils.createBootLogger(file, { maxBytes: 80 });
  log('boot line one');
  assert.match(fs.readFileSync(file, 'utf8'), /^\[.+\] boot line one\n$/);
  // 超过 maxBytes 后下一次创建会轮转为 main.log.1
  fs.appendFileSync(file, 'x'.repeat(200));
  const log2 = startupUtils.createBootLogger(file, { maxBytes: 80 });
  log2('boot after rotate');
  assert.equal(fs.existsSync(file + '.1'), true);
  assert.match(fs.readFileSync(file, 'utf8'), /boot after rotate/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('createBootLogger: never throws on invalid path', () => {
  const log = startupUtils.createBootLogger('');
  assert.doesNotThrow(() => log('noop'));
  const logBad = startupUtils.createBootLogger(path.join('\0bad', 'main.log'));
  assert.doesNotThrow(() => logBad('noop'));
});

test('main.js startup order: window is created before async arg extraction, no sync arg stat remains', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const createIdx = src.indexOf('createWindow();\n    bootLog(\'window-created\');');
  const argsIdx = src.indexOf('extractImageArgsAsync(process.argv)');
  assert.ok(createIdx > 0, 'createWindow call found');
  assert.ok(argsIdx > createIdx, 'extractImageArgsAsync must run after createWindow');
  assert.ok(!/function\s+extractImageArgs\s*\(/.test(src), 'sync extractImageArgs removed');
  assert.ok(!/function\s+isSupportedImage\s*\(/.test(src), 'sync isSupportedImage removed');
  // 单实例锁必须在重模块 require 之前
  const lockIdx = src.indexOf('requestSingleInstanceLock()');
  const heavyIdx = src.indexOf("require('./jp-stats')");
  assert.ok(lockIdx > 0 && heavyIdx > lockIdx, 'single instance lock acquired before heavy requires');
  assert.ok(src.indexOf('bootWatchdog') > 0, 'startup watchdog present');
});
