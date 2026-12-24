'use strict';

/*
 * 启动阶段工具：启动日志、命令行图片参数的异步校验（带超时）。
 * 启动路径禁止同步 stat：命令行参数指向慢盘 / 故障 USB 盘 / 不可达网络路径时，
 * 同步 I/O 会阻塞主进程，导致窗口永不出现、进程僵死。详见 HANDOFF.md。
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_STAT_TIMEOUT_MS = 3000;
const BOOT_LOG_MAX_BYTES = 512 * 1024;
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.jpe', '.png', '.webp', '.gif', '.bmp']);

/**
 * 带超时的 fs.promises.stat。超时 reject 的 Error.code = 'ETIMEDOUT'。
 * 底层 libuv 线程可能仍被内核 I/O 卡住，但主进程事件循环不会被阻塞。
 */
function statWithTimeout(filePath, timeoutMs, fsImpl) {
  const ms = (Number.isFinite(timeoutMs) && timeoutMs > 0) ? timeoutMs : DEFAULT_STAT_TIMEOUT_MS;
  const fsp = (fsImpl && fsImpl.promises) || fs.promises;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error('stat timeout');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, ms);
    let pending;
    try {
      pending = fsp.stat(filePath);
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      reject(err);
      return;
    }
    Promise.resolve(pending).then((st) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(st);
    }, (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** 从 argv 中筛出图片扩展名的候选路径（不做任何磁盘访问）。 */
function collectImageArgCandidates(argv, isPackaged, exts) {
  if (!Array.isArray(argv)) return [];
  const start = isPackaged ? 1 : 2;
  const allow = exts || IMAGE_EXTS;
  const out = [];
  for (let i = start; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || typeof arg !== 'string' || arg.startsWith('-')) continue;
    const resolved = path.resolve(arg);
    if (!allow.has(path.extname(resolved).toLowerCase())) continue;
    out.push(resolved);
  }
  return out;
}

/**
 * 异步解析命令行图片参数：并发 stat，每个参数最多等 timeoutMs，超时/失败记录日志并跳过。
 * 返回 { files: string[], skipped: Array<{ path, reason, code }> }，保持 argv 中的原始顺序。
 */
async function extractImageArgsAsync(argv, opts) {
  const o = opts || {};
  const timeoutMs = (Number.isFinite(o.timeoutMs) && o.timeoutMs > 0) ? o.timeoutMs : DEFAULT_STAT_TIMEOUT_MS;
  const log = typeof o.log === 'function' ? o.log : () => {};
  const fsImpl = o.fs || fs;
  const candidates = collectImageArgCandidates(argv, o.isPackaged !== false, o.exts);
  const results = await Promise.all(candidates.map(async (filePath) => {
    try {
      const st = await statWithTimeout(filePath, timeoutMs, fsImpl);
      if (st && typeof st.isFile === 'function' && st.isFile()) return { filePath };
      const reason = 'not a file';
      log(`skip arg ${filePath}: ${reason}`);
      return { skip: { path: filePath, reason, code: 'ENOTFILE' } };
    } catch (err) {
      const reason = (err && err.message) ? err.message : String(err);
      const code = (err && err.code) || '';
      log(`skip arg ${filePath}: ${reason}`);
      return { skip: { path: filePath, reason, code } };
    }
  }));
  const files = [];
  const skipped = [];
  for (const r of results) {
    if (r.filePath) files.push(r.filePath);
    else if (r.skip) skipped.push(r.skip);
  }
  return { files, skipped };
}

/**
 * 创建启动日志写入器：首次创建时确保目录存在，超过 maxBytes 轮转为 .1。
 * 任何失败都静默降级为 no-op，绝不影响启动。
 */
function createBootLogger(logFile, opts) {
  const maxBytes = (opts && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0) ? opts.maxBytes : BOOT_LOG_MAX_BYTES;
  let file = '';
  try {
    if (!logFile) return () => {};
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    try {
      const st = fs.statSync(logFile);
      if (st.size > maxBytes) {
        try { fs.unlinkSync(logFile + '.1'); } catch {}
        fs.renameSync(logFile, logFile + '.1');
      }
    } catch {}
    file = logFile;
  } catch {
    file = '';
  }
  return function log(msg) {
    if (!file) return;
    try {
      fs.appendFileSync(file, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
    } catch {}
  };
}

module.exports = {
  DEFAULT_STAT_TIMEOUT_MS,
  BOOT_LOG_MAX_BYTES,
  IMAGE_EXTS,
  statWithTimeout,
  collectImageArgCandidates,
  extractImageArgsAsync,
  createBootLogger
};
