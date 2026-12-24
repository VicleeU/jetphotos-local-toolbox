'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, shell, nativeImage, safeStorage } = require('electron');
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const startupUtils = require('./startup-utils');

const APP_NAME = '图片试车台';
const IMAGE_EXTS = startupUtils.IMAGE_EXTS;
const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

/* ---------- 启动日志（最早落盘：先于重模块 require；任何失败都不影响启动） ---------- */
let bootLog = () => {};
try {
  bootLog = startupUtils.createBootLogger(path.join(app.getPath('userData'), 'logs', 'main.log'));
} catch {}
bootLog(`boot v${app.getVersion()} packaged=${app.isPackaged} platform=${process.platform} pid=${process.pid} argv=${JSON.stringify(process.argv)} cwd=${process.cwd()}`);

process.on('uncaughtException', (err) => {
  bootLog(`uncaughtException: ${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (reason) => {
  bootLog(`unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`);
});

/* ---------- 单实例锁前移：在重模块 require 之前拿到锁，避免多开与重复初始化 ---------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  bootLog('second-instance -> quit');
  app.quit();
  // 兜底：极端情况下 app.quit() 未及时退出时强制结束本实例
  setTimeout(() => { try { app.exit(0); } catch { try { process.exit(0); } catch {} } }, 1500);
  return;
}
bootLog('single-instance-lock ok');

/* ---------- 启动看门狗：15s 未 ready 则记日志并退出，杜绝进程永久僵死 ---------- */
let appReadyHandled = false;
const bootWatchdog = setTimeout(() => {
  if (appReadyHandled) return;
  bootLog('watchdog: not ready after 15000ms -> exit(1)');
  try { app.exit(1); } catch { try { process.exit(1); } catch {} }
}, 15000);

/* ---------- 重模块 require（拿到单实例锁之后再加载） ---------- */
const jpStats = require('./jp-stats');
const jpUpload = require('./jp-upload');
const jpHistory = require('./jp-history');
const jpUpdater = require('./updater');
const lrBridge = require('./lr-bridge');
const dustEngine = require('./dust-engine');
const dustTiler = require('./dust-engine/tiler');
const geoMapper = require('./geo-mapper');
const { createAiRouter } = require('./ai-router/router');
const trainingCollector = require('./training-collector');
const agentHarness = require('./agent-harness');

let mainWindow = null;
let rendererReady = false;
let pendingOpenAbout = false;
const pendingFiles = [];
const recentFiles = [];
let currentIndex = -1;

/* ---------- Lightroom 自动除尘联动状态 ---------- */
let lrService = null;
let aiRouter = null;
let trainingStore = null;

function ensureAiServices() {
  if (!trainingStore) {
    trainingStore = trainingCollector.createTrainingStore({ userDataDir: app.getPath('userData') });
  }
  if (!aiRouter) {
    aiRouter = createAiRouter({
      userDataDir: app.getPath('userData'),
      safeStorage,
      onExternalResult: ({ task, provider, result, meta }) => {
        if (!trainingStore || !result || !result.ok) return;
        const safeTask = (task === 'dust' || task === 'subject' || task === 'segment' || task === 'horizon') ? task : 'dust';
        trainingStore.appendSample({
          task: safeTask,
          origin: 'ai_external',
          splitKey: meta && meta.splitKey,
          sourceModel: provider,
          pipeline: meta && meta.pipeline,
          media: meta && meta.media,
          label: result.json || { rawText: String(result.text || '').slice(0, 400) }
        });
      }
    });
  }
  return { aiRouter, trainingStore, subjectService: ensureSubjectService() };
}

let subjectService = null;
function parseDataUrlBytes(dataUrl) {
  const m = typeof dataUrl === 'string' && /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return null;
  return { mime: m[1], buffer: Buffer.from(m[2], 'base64') };
}

async function runLocalFuselageBinary(buffer) {
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  const tmpFile = path.join(os.tmpdir(), 'jp-vis-' + crypto.randomBytes(6).toString('hex') + '.jpg');
  try {
    await fs.promises.writeFile(tmpFile, buffer);
    const stdout = await new Promise((resolve, reject) => {
      execFile(bin, [tmpFile], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
        if (err && !out) reject(err);
        else resolve(String(out || '').trim());
      });
    });
    const idx = stdout.indexOf('{');
    if (idx < 0) throw new Error('no json object');
    return JSON.parse(stdout.slice(idx));
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    fs.promises.unlink(tmpFile).catch(() => {});
  }
}

async function runLocalFuselage(inp) {
  if (inp.dataUrl) {
    if (useOnnxVision()) return getOnnxVision().detectFuselage(inp.dataUrl);
    const parsed = parseDataUrlBytes(inp.dataUrl);
    if (!parsed) return { ok: false, error: 'invalid image data' };
    return runLocalFuselageBinary(parsed.buffer);
  }
  const pngBuf = inp.pngBuffer || (inp.orig ? dustTiler.encodeRgbaPng(inp.orig.data, inp.orig.width, inp.orig.height) : null);
  if (!pngBuf) return { ok: false, error: 'missing image data' };
  if (useOnnxVision()) return getOnnxVision().detectFuselage(`data:image/png;base64,${pngBuf.toString('base64')}`);
  return runLocalFuselageBinary(pngBuf);
}

async function runSamLocalBinary(buffer, promptObj) {
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  const tok = crypto.randomBytes(6).toString('hex');
  const tmpImg = path.join(os.tmpdir(), 'jp-sam-' + tok + '.jpg');
  const tmpPrompt = path.join(os.tmpdir(), 'jp-sam-' + tok + '.json');
  try {
    await fs.promises.writeFile(tmpImg, buffer);
    await fs.promises.writeFile(tmpPrompt, JSON.stringify(promptObj || {}));
    return await new Promise((resolve) => {
      execFile(bin, ['--sam', tmpImg, tmpPrompt], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve({ ok: false, error: err.message });
        try {
          const raw = String(stdout || '').trim();
          const idx = raw.indexOf('{');
          if (idx < 0) throw new Error('no json object');
          resolve(JSON.parse(raw.slice(idx)));
        } catch (e) { resolve({ ok: false, error: 'bad sam json: ' + e.message }); }
      });
    });
  } finally {
    fs.promises.unlink(tmpImg).catch(() => {});
    fs.promises.unlink(tmpPrompt).catch(() => {});
  }
}

async function runSamLocal(inp, promptRes) {
  if (!promptRes || !promptRes.ok) return { ok: false, error: 'missing sam prompt' };
  let pngBuf = inp.pngBuffer || null;
  if (!pngBuf && inp.dataUrl) {
    const parsed = parseDataUrlBytes(inp.dataUrl);
    if (parsed) pngBuf = parsed.buffer;
  }
  if (!pngBuf && inp.orig) {
    pngBuf = dustTiler.encodeRgbaPng(inp.orig.data, inp.orig.width, inp.orig.height);
  }
  if (!pngBuf) return { ok: false, error: 'missing image data' };
  const promptObj = {
    aircraftBox: promptRes.aircraftBox || null,
    posPoints: Array.isArray(promptRes.posPoints) ? promptRes.posPoints : [],
    negPoints: Array.isArray(promptRes.negPoints) ? promptRes.negPoints : [],
    coreBox: promptRes.coreBox || null,
    corePosPoints: Array.isArray(promptRes.corePosPoints) ? promptRes.corePosPoints : [],
    coreNegPoints: Array.isArray(promptRes.coreNegPoints) ? promptRes.coreNegPoints : []
  };
  if (useOnnxVision()) {
    return getOnnxVision().segmentWithSam(pngBuf, promptObj);
  }
  return runSamLocalBinary(pngBuf, promptObj);
}

async function runPoseOnBoxBinary(buffer, box) {
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  const tok = crypto.randomBytes(6).toString('hex');
  const tmpImg = path.join(os.tmpdir(), 'jp-posebox-' + tok + '.jpg');
  const boxArg = [box.x, box.y, box.w, box.h].map((v) => Number(v || 0).toFixed(5)).join(',');
  try {
    await fs.promises.writeFile(tmpImg, buffer);
    return await new Promise((resolve) => {
      execFile(bin, ['--pose-box', tmpImg, boxArg], { timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve({ ok: false, error: err.message });
        try {
          const raw = String(stdout || '').trim();
          const idx = raw.indexOf('{');
          if (idx < 0) throw new Error('no json object');
          resolve(JSON.parse(raw.slice(idx)));
        } catch (e) { resolve({ ok: false, error: 'bad pose json: ' + e.message }); }
      });
    });
  } finally {
    fs.promises.unlink(tmpImg).catch(() => {});
  }
}

async function runPoseOnBoxLocal(inp, box) {
  if (!box || !(box.w > 0.01) || !(box.h > 0.01)) return null;
  let pngBuf = inp.pngBuffer || null;
  if (!pngBuf && inp.dataUrl) {
    const parsed = parseDataUrlBytes(inp.dataUrl);
    if (parsed) pngBuf = parsed.buffer;
  }
  if (!pngBuf && inp.orig) {
    pngBuf = dustTiler.encodeRgbaPng(inp.orig.data, inp.orig.width, inp.orig.height);
  }
  if (!pngBuf) return null;
  const res = useOnnxVision()
    ? await getOnnxVision().detectPoseOnBox(pngBuf, box)
    : await runPoseOnBoxBinary(pngBuf, box);
  return (res && res.ok && res.top && res.bottom && res.left && res.right) ? res : null;
}

function decodeOverlayRgbaFromInput(inp) {
  let buf = inp && inp.pngBuffer ? (Buffer.isBuffer(inp.pngBuffer) ? inp.pngBuffer : Buffer.from(inp.pngBuffer)) : null;
  if (!buf && inp && inp.dataUrl) {
    const p = parseDataUrlBytes(inp.dataUrl);
    if (p && p.buffer) buf = p.buffer;
  }
  if (!buf || !buf.length) return null;
  let img = nativeImage.createFromBuffer(buf);
  if (!img || img.isEmpty()) return null;
  const sz = img.getSize();
  if (!sz || sz.width < 16 || sz.height < 16) return null;
  if (sz.width > 1280) {
    img = img.resize({ width: 1280, quality: 'good' });
  }
  const rs = img.getSize();
  const bmp = img.toBitmap(); // BGRA
  const rgba = new Uint8ClampedArray(rs.width * rs.height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bmp[i + 2];
    rgba[i + 1] = bmp[i + 1];
    rgba[i + 2] = bmp[i];
    rgba[i + 3] = 255;
  }
  return { data: rgba, width: rs.width, height: rs.height };
}

function ensureSubjectService() {
  if (!subjectService) {
    subjectService = agentHarness.createSubjectService({
      getAiRouter: () => aiRouter,
      runLocal: runLocalFuselage,
      runSam: runSamLocal,
      refinePointsOnBox: runPoseOnBoxLocal,
      decodeRgbaForOverlay: decodeOverlayRgbaFromInput,
      maxCache: 8
    });
  }
  return subjectService;
}

function stampBoxAlpha(mask, w, h, acBox) {
  if (!acBox) return mask;
  const out = mask || new Float32Array(w * h);
  const x0 = Math.max(0, Math.floor(acBox.x * w));
  const y0 = Math.max(0, Math.floor(acBox.y * h));
  const x1 = Math.min(w, Math.ceil((acBox.x + acBox.w) * w));
  const y1 = Math.min(h, Math.ceil((acBox.y + acBox.h) * h));
  for (let y = y0; y < y1; y++) {
    const row = y * w;
    for (let x = x0; x < x1; x++) out[row + x] = 1;
  }
  return out;
}

function buildBoxAlphaMask(w, h, acBox) {
  if (!acBox) return null;
  return stampBoxAlpha(new Float32Array(w * h), w, h, acBox);
}

function boxFromFuselagePoints(res) {
  if (!res || !res.ok) return null;
  if (res.box && typeof res.box === 'object') return res.box;
  const pts = [res.top, res.bottom, res.left, res.right].filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)));
  if (pts.length < 2) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of pts) {
    const px = Number(p.x), py = Number(p.y);
    if (px < x0) x0 = px;
    if (px > x1) x1 = px;
    if (py < y0) y0 = py;
    if (py > y1) y1 = py;
  }
  const padX = Math.max(0.01, (x1 - x0) * 0.04);
  const padY = Math.max(0.01, (y1 - y0) * 0.06);
  return {
    x: Math.max(0, x0 - padX),
    y: Math.max(0, y0 - padY),
    w: Math.min(1, x1 + padX) - Math.max(0, x0 - padX),
    h: Math.min(1, y1 + padY) - Math.max(0, y0 - padY)
  };
}

ipcMain.handle('jp:ai-registry', async () => ensureAiServices().aiRouter.getRegistry());
ipcMain.handle('jp:ai-get-config', async () => {
  const { aiRouter: r } = ensureAiServices();
  return { ok: true, config: r.getConfig(), canEncrypt: r.store.canEncrypt() };
});
ipcMain.handle('jp:ai-set-config', async (_event, patch) => {
  const { aiRouter: r } = ensureAiServices();
  return { ok: true, config: r.setConfig(patch || {}), canEncrypt: r.store.canEncrypt() };
});
ipcMain.handle('jp:ai-apply-preset', async (_event, presetId) => {
  const { aiRouter: r } = ensureAiServices();
  return { ok: true, config: r.applyPreset(String(presetId || 'local')) };
});
ipcMain.handle('jp:ai-set-provider-key', async (_event, id, key) => {
  const { aiRouter: r } = ensureAiServices();
  return r.setProviderKey(String(id || ''), String(key || ''));
});
ipcMain.handle('jp:ai-delete-provider-key', async (_event, id) => {
  const { aiRouter: r } = ensureAiServices();
  return r.deleteProviderKey(String(id || ''));
});
ipcMain.handle('jp:ai-clear-all-secrets', async () => {
  const { aiRouter: r } = ensureAiServices();
  return r.clearAllSecrets();
});
ipcMain.handle('jp:ai-detect-cli', async () => {
  const { aiRouter: r } = ensureAiServices();
  return { ok: true, agents: r.detectCliAgents() };
});
ipcMain.handle('jp:ai-browse-cli', async () => {
  const res = await dialog.showOpenDialog(mainWindow || undefined, {
    title: '选择本机 CLI Agent 可执行文件',
    properties: ['openFile']
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
  return { ok: true, executablePath: res.filePaths[0] };
});
ipcMain.handle('jp:ai-test-provider', async (_event, id) => {
  const { aiRouter: r } = ensureAiServices();
  return r.testProvider(String(id || ''));
});
ipcMain.handle('jp:ai-list-models', async (_event, id) => {
  const { aiRouter: r } = ensureAiServices();
  return r.listProviderModels(String(id || ''));
});
ipcMain.handle('jp:ai-estimate-tiling', async (_event, meta, dustCfg) => {
  return { ok: true, estimate: dustTiler.estimateTiling(meta, dustCfg) };
});
ipcMain.handle('jp:ai-training-stats', async () => {
  const { trainingStore: ts } = ensureAiServices();
  return { ok: true, stats: ts.getStats() };
});
ipcMain.handle('jp:ai-training-export', async (_event, legacyFeedback) => {
  const { trainingStore: ts } = ensureAiServices();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const pick = await dialog.showSaveDialog(mainWindow || undefined, {
    title: '导出训练素材包',
    defaultPath: path.join(app.getPath('downloads'), `jp_train_bundle_${stamp}.zip`),
    filters: [{ name: 'ZIP 训练包', extensions: ['zip'] }]
  });
  if (pick.canceled || !pick.filePath) return { ok: false, canceled: true };
  return trainingCollector.exportBundleToFile(ts, pick.filePath, { legacyFeedback });
});
ipcMain.handle('jp:ai-training-clear', async (_event, scope) => {
  const { trainingStore: ts } = ensureAiServices();
  return { ok: true, stats: ts.clear(scope || 'all') };
});
ipcMain.handle('jp:ai-training-open-dir', async () => {
  const { trainingStore: ts } = ensureAiServices();
  fs.mkdirSync(ts.rootDir, { recursive: true });
  await shell.openPath(ts.rootDir);
  return { ok: true };
});
let lrPendingSession = null;
const lrSessionQueue = [];
let lrLastAnalysis = null; // { sessionId, width, height, forbidden } for apply-time re-check
const LR_DEFAULTS = {
  channelPreference: 'auto',
  safetyMarginPct: 2,
  featherSky: 0.7,
  featherEdge: 0.55,
  coverMode: 'auto',
  debounceSync: false,
  debounceMs: 1500,
  autoSwitchOnSession: true,
  autoApplyBatch: true,
  detectEdges: true,
  dustSens: 'std',
  rawDirs: [],
  previewMaxEdge: 1600,
  lightroomExePath: ''
};

function lrSettingsPath() {
  return path.join(app.getPath('userData'), 'lr-integration.json');
}

function loadLrSettings() {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(lrSettingsPath(), 'utf8')) || {}; } catch {}
  const out = Object.assign({}, LR_DEFAULTS, data);
  out.rawDirs = Array.isArray(out.rawDirs) ? out.rawDirs.filter((d) => typeof d === 'string' && d) : [];
  if (['auto', 'catalog', 'xmp'].indexOf(out.channelPreference) < 0) out.channelPreference = 'auto';
  if (['low', 'std', 'high'].indexOf(out.dustSens) < 0) out.dustSens = 'std';
  if (['auto', 'fixed'].indexOf(out.coverMode) < 0) out.coverMode = 'auto';
  /* UI 已删除的设置项固定默认：写回策略 / 自动化行为三项 */
  out.channelPreference = 'auto';
  out.autoSwitchOnSession = true;
  out.autoApplyBatch = true;
  out.debounceSync = false;
  /* 机身安全边距：以检测预览缓冲区长边的千分比为准（与导入图片分辨率无关） */
  const pctNum = Number(out.safetyMarginPct);
  out.safetyMarginPct = (Number.isFinite(pctNum) && pctNum >= 0 && pctNum <= 50) ? pctNum : LR_DEFAULTS.safetyMarginPct;
  out.lightroomExePath = typeof out.lightroomExePath === 'string' ? out.lightroomExePath.trim() : '';
  return out;
}

function saveLrSettings(patch) {
  const cur = loadLrSettings();
  const next = Object.assign({}, cur, patch || {});
  if (!Array.isArray(next.rawDirs)) next.rawDirs = cur.rawDirs;
  next.rawDirs = next.rawDirs.filter((d) => typeof d === 'string' && d);
  if (['auto', 'catalog', 'xmp'].indexOf(next.channelPreference) < 0) next.channelPreference = 'auto';
  next.lightroomExePath = typeof next.lightroomExePath === 'string' ? next.lightroomExePath.trim() : '';
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'lightroomExePath')) {
    try { lrBridge.launcher.clearCache(); } catch {}
  }
  try { fs.mkdirSync(path.dirname(lrSettingsPath()), { recursive: true }); fs.writeFileSync(lrSettingsPath(), JSON.stringify(next, null, 2), 'utf8'); } catch {}
  return next;
}

function sendLr(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && rendererReady) {
    mainWindow.webContents.send(channel, payload);
  }
}

function waitForPlugin(timeoutMs) {
  return new Promise((resolve) => {
    if (!lrService) return resolve({ online: false, status: null });
    if (lrService.getStatus().pluginOnline) return resolve({ online: true, status: lrService.getStatus() });
    let done = false;
    const timer = setTimeout(finish, timeoutMs || 3000);
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { lrService.off('status', onStatus); } catch {}
      resolve({ online: !!(lrService && lrService.getStatus().pluginOnline), status: lrService ? lrService.getStatus() : null });
    }
    function onStatus(st) { if (st && st.pluginOnline) finish(); }
    lrService.on('status', onStatus);
  });
}

function decodeImageToRgba(filePath, maxEdge) {
  let img = nativeImage.createFromPath(filePath);
  if (!img || img.isEmpty()) throw new Error('image_decode_failed');
  const sz = img.getSize();
  const limit = Math.max(256, Number(maxEdge) || 1600);
  if (Math.max(sz.width, sz.height) > limit) {
    const scale = limit / Math.max(sz.width, sz.height);
    img = img.resize({ width: Math.max(1, Math.round(sz.width * scale)), height: Math.max(1, Math.round(sz.height * scale)), quality: 'best' });
  }
  const s = img.getSize();
  const bmp = img.toBitmap(); // BGRA
  const n = s.width * s.height;
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    data[o] = bmp[o + 2];
    data[o + 1] = bmp[o + 1];
    data[o + 2] = bmp[o];
    data[o + 3] = 255;
  }
  return { width: s.width, height: s.height, data: data };
}

async function fileToJpegDataUrl(filePath) {
  const buf = await fs.promises.readFile(filePath);
  return 'data:image/jpeg;base64,' + buf.toString('base64');
}

/* ---------- Lightroom geometry / lens-calibration helpers ---------- */

/** Options bundle for geoMapper: raw pixel dims (pixel-space crop straightening) + optional lens warp. */
function lrGeoOpts(session, lensModel) {
  const o = {};
  if (session && Number(session.rawWidth) > 0 && Number(session.rawHeight) > 0) {
    o.rawWidth = Number(session.rawWidth);
    o.rawHeight = Number(session.rawHeight);
  }
  if (lensModel && lensModel.a) o.lensModel = lensModel;
  return o;
}

function isLensCorrectionActive(ds) {
  if (!ds || typeof ds !== 'object') return false;
  const truthy = function (v) { return v === true || v === 1 || v === 'true'; };
  if (truthy(ds.EnableLensCorrections)) return true;
  if (Number(ds.LensProfileEnable) > 0) return true;
  if (Math.abs(Number(ds.LensManualDistortionAmount) || 0) > 0.0001) return true;
  return false;
}

const lrLensCache = new Map();

function lensCacheKey(session) {
  const s = session || {};
  const ds = s.developSettings || {};
  return [String(s.photoId || ''), String(s.rawPath || ''), String(ds.LensProfileDigest || ds.LensProfileName || ''),
    String(ds.EnableLensCorrections), String(ds.LensProfileEnable), String(ds.LensManualDistortionAmount),
    String(ds.CropLeft), String(ds.CropRight), String(ds.CropTop), String(ds.CropBottom), String(ds.CropAngle)].join('|');
}

/**
 * Fit the per-photo lens-correction warp: ask the plug-in for a preview with
 * lens corrections temporarily disabled (U), register the normal preview (C)
 * against U. Falls back to null (pure analytical geometry) on any failure.
 */
async function calibrateSessionLens(session, corrected, maxEdge) {
  const ds = (session && session.developSettings) || {};
  if (!isLensCorrectionActive(ds) || !lrService) return { ok: false, error: 'inactive' };
  const key = lensCacheKey(session);
  if (lrLensCache.has(key)) return lrLensCache.get(key);
  const t0 = Date.now();
  let result = { ok: false, error: 'no_reference' };
  try {
    const ref = await lrService.exportLensReference({ rawPath: session.rawPath || '', photoId: session.photoId || '', maxEdge: maxEdge, timeout: 90000 });
    if (!ref || !ref.ok) result = { ok: false, error: (ref && ref.error) || 'reference_failed' };
    else if (!ref.active || !ref.path || !fs.existsSync(ref.path)) result = { ok: false, error: 'inactive' };
    else {
      const und = decodeImageToRgba(ref.path, maxEdge);
      if (und.width !== corrected.width || und.height !== corrected.height) {
        result = { ok: false, error: 'size_mismatch' };
      } else {
        const geo = lrGeoOpts(session, null);
        const rawCenter = geoMapper.rawToViewNorm({ x: 0.5, y: 0.5 }, ds, null, geo);
        const fit = geoMapper.lensCalib.fitLensWarp(corrected, und, { cx: rawCenter.x, cy: rawCenter.y });
        if (fit && fit.ok && fit.model) {
          result = { ok: true, model: fit.model, ncc: fit.model.ncc, maxDispPx: fit.model.maxDispPx, rmsPx: fit.model.rmsPx, matches: fit.model.matches, inliers: fit.model.inliers, ms: Date.now() - t0 };
        } else {
          result = { ok: false, error: (fit && fit.error) || 'fit_failed', ncc: fit && fit.model ? fit.model.ncc : null, maxDispPx: fit && fit.model ? fit.model.maxDispPx : null, ms: Date.now() - t0 };
        }
      }
    }
  } catch (err) {
    result = { ok: false, error: err && err.message ? err.message : String(err), ms: Date.now() - t0 };
  }
  lrLensCache.set(key, result);
  if (lrLensCache.size > 24) { const first = lrLensCache.keys().next().value; lrLensCache.delete(first); }
  return result;
}

/* ---------- 工具函数 ---------- */
/* 启动 / 参数路径一律异步 stat（带 3s 超时）：命令行参数指向慢盘、故障 USB 盘或不可达网络路径时，
   同步 statSync 会卡死主进程事件循环，窗口永不出现。 */
const ARG_STAT_TIMEOUT_MS = startupUtils.DEFAULT_STAT_TIMEOUT_MS;

async function isSupportedImageAsync(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return false;
  try {
    return (await startupUtils.statWithTimeout(filePath, ARG_STAT_TIMEOUT_MS)).isFile();
  } catch (err) {
    bootLog(`skip image ${filePath}: ${err && err.message ? err.message : err}`);
    return false;
  }
}

function extractImageArgsAsync(argv) {
  return startupUtils.extractImageArgsAsync(argv, {
    isPackaged: app.isPackaged,
    timeoutMs: ARG_STAT_TIMEOUT_MS,
    log: bootLog
  });
}

/* 参数路径读取超时 / 不可用时给用户明确提示（ENOENT 维持原有静默跳过行为） */
let lastSkipNoticeKey = '';
function notifySkippedArgs(skipped) {
  if (!Array.isArray(skipped) || !skipped.length) return;
  const notable = skipped.filter((s) => s && s.code !== 'ENOENT');
  if (!notable.length) return;
  const key = notable.map((s) => `${s.path}|${s.reason}`).join('\n');
  if (key === lastSkipNoticeKey) return;
  lastSkipNoticeKey = key;
  const detail = notable.slice(0, 3).map((s) => `${s.path}\n  ${s.reason}`).join('\n');
  bootLog(`notify skipped args: ${notable.map((s) => `${s.path} (${s.reason})`).join(' ; ')}`);
  const opts = {
    type: 'warning',
    title: APP_NAME,
    message: '图片未能载入，已跳过',
    detail: `以下图片路径读取超时或不可用（磁盘 / 网络无响应），已跳过：\n${detail}`,
    buttons: ['知道了']
  };
  try {
    const p = (mainWindow && !mainWindow.isDestroyed())
      ? dialog.showMessageBox(mainWindow, opts)
      : dialog.showMessageBox(opts);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

function getIndexHtmlPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'index.html');
  }
  return path.resolve(__dirname, '..', 'jetphotos-tools', 'index.html');
}

function getVisionBinPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'jp-vision');
  }
  return path.resolve(__dirname, 'native', 'jp-vision');
}

let cachedOnnxVision = null;
function useOnnxVision() {
  if (process.env.JP_FORCE_ONNX === '1') return true;
  if (process.platform !== 'darwin') return true;
  return !fs.existsSync(getVisionBinPath());
}

function getOnnxVision() {
  if (!cachedOnnxVision) {
    cachedOnnxVision = require('./vision-onnx');
  }
  return cachedOnnxVision;
}

function getWinTitleBarOverlay(themeId) {
  if (themeId === 'clear-daylight') {
    return { color: '#e8eef6', symbolColor: '#0f172a', height: 38 };
  }
  return { color: '#1b1d20', symbolColor: '#e7eaed', height: 38 };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function readImageWithRetry(filePath) {
  // Lightroom 刚导出完瞬间可能仍在落盘，短暂重试避免读到 0 字节
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const st = await fs.promises.stat(filePath);
      if (st.isFile() && st.size > 0) {
        const buf = await fs.promises.readFile(filePath);
        if (buf.length > 0) return buf;
      }
    } catch {
      // retry
    }
    await sleep(120);
  }
  throw new Error('无法读取图片文件：' + filePath);
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
}

function updateWindowTitle(filePath) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!filePath) {
    mainWindow.setTitle(APP_NAME);
    return;
  }
  const base = path.basename(filePath);
  const suffix = recentFiles.length > 1 ? ` (${currentIndex + 1}/${recentFiles.length})` : '';
  mainWindow.setTitle(`${base}${suffix} — ${APP_NAME}`);
}

function openSettingsAbout() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (typeof mainWindow.isMinimized === 'function' && mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (rendererReady) {
    mainWindow.webContents.send('jp:open-about');
  } else {
    pendingOpenAbout = true;
  }
}

async function sendFileAtIndex(idx, fromExternal) {
  if (idx < 0 || idx >= recentFiles.length) return;
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) return;
  const filePath = recentFiles[idx];
  try {
    const buf = await readImageWithRetry(filePath);
    const ext = path.extname(filePath).toLowerCase();
    currentIndex = idx;
    mainWindow.webContents.send('jp:open-file', {
      name: path.basename(filePath),
      type: MIME_MAP[ext] || 'image/jpeg',
      data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      filePath,
      index: currentIndex,
      total: recentFiles.length,
      fromExternal: !!fromExternal
    });
    updateWindowTitle(filePath);
    rebuildMenu();
    focusMainWindow();
  } catch (err) {
    dialog.showErrorBox('图片载入失败', err && err.message ? err.message : String(err));
  }
}

async function enqueueFiles(paths, fromExternal) {
  if (!Array.isArray(paths) || !paths.length) return;
  const checks = await Promise.all(paths.map((p) => isSupportedImageAsync(p)));
  const valid = paths.filter((_, i) => checks[i]);
  if (!valid.length) return;

  for (const p of valid) {
    const existing = recentFiles.indexOf(p);
    if (existing >= 0) recentFiles.splice(existing, 1);
    recentFiles.push(p);
    if (recentFiles.length > 50) recentFiles.shift();
  }

  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    sendFileAtIndex(recentFiles.length - 1, fromExternal);
  } else {
    pendingFiles.push({ fromExternal: !!fromExternal });
  }
}

/* ---------- 菜单栏 ---------- */
function showLrGuide() {
  const isWin = process.platform === 'win32';
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'LR / PS 导出联动使用说明',
    message: '在 Lightroom / Photoshop 修图后快捷放入本软件检查',
    detail: (isWin ? [
      '【Lightroom Classic（推荐，一键联动）】',
      '1. 完成「图片试车台」安装，记住安装目录中的「图片试车台.exe」。',
      '2. 修图后按 Ctrl+Shift+E 导出：格式选 JPEG（sRGB），后期处理选「在其他应用程序中打开」→ 选择本软件，存为导出预设。',
      '3. 以后按 Ctrl+Alt+Shift+E（使用上一次导出设置），导出原 JPEG 后会自动唤起本软件载入。',
      '',
      '【Photoshop / ACR】',
      '1. 通过 Ctrl+Alt+Shift+W（导出为）或 Ctrl+Shift+S（存储副本）保存为 JPEG（sRGB）。',
      '2. 将 JPG 直接拖入本软件窗口，或右键「打开方式 → 图片试车台」。',
      '',
      '快捷操作：1–7 切工具 · Ctrl+[ / Ctrl+] 切换批量导出图 · 居中模式可直接拖动 4 个极值点。'
    ] : [
      '【Lightroom Classic（推荐，一键联动）】',
      '1. 将「图片试车台.app」放入 macOS「应用程序」文件夹。',
      '2. 修图后按 ⇧⌘E 导出：格式选 JPEG（sRGB），后期处理选「在其他应用程序中打开」→ 本软件，存为导出预设。',
      '3. 以后按 ⌥⇧⌘E（使用上一次导出设置），导出原 JPEG 后会自动唤起本软件载入。',
      '',
      '【Photoshop / ACR】',
      '1. 通过 ⌥⇧⌘W（导出为）或 ⇧⌘S（存储副本）保存为 JPEG（sRGB）。',
      '2. 将 JPG 拖到本软件窗口或 Dock 图标，或右键「打开方式 → 图片试车台」。',
      '',
      '快捷操作：1–7 切工具 · ⌘[ / ⌘] 切换批量导出图 · 居中模式可直接拖动 4 个极值点。'
    ]).join('\n'),
    buttons: ['知道了']
  });
}

async function openFileDialog() {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择要自检的图片',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '图片文件', extensions: ['jpg', 'jpeg', 'png', 'webp'] }
    ]
  });
  if (!res.canceled && res.filePaths && res.filePaths.length) {
    enqueueFiles(res.filePaths, false);
  }
}

function rebuildMenu() {
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < recentFiles.length - 1;
  const curPath = currentIndex >= 0 ? recentFiles[currentIndex] : null;

  const template = [
    ...(process.platform === 'darwin'
      ? [{
          label: APP_NAME,
          submenu: [
            { role: 'about', label: `关于 ${APP_NAME}` },
            { label: '检查更新…', click: () => openSettingsAbout() },
            { type: 'separator' },
            { role: 'services', label: '服务' },
            { type: 'separator' },
            { role: 'hide', label: `隐藏 ${APP_NAME}` },
            { role: 'hideOthers', label: '隐藏其他' },
            { role: 'unhide', label: '全部显示' },
            { type: 'separator' },
            { role: 'quit', label: `退出 ${APP_NAME}` }
          ]
        }]
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '打开图片…',
          accelerator: 'CmdOrCtrl+O',
          click: () => openFileDialog()
        },
        { type: 'separator' },
        {
          label: '上一张导入图片',
          accelerator: 'CmdOrCtrl+[',
          enabled: hasPrev,
          click: () => sendFileAtIndex(currentIndex - 1, false)
        },
        {
          label: '下一张导入图片',
          accelerator: 'CmdOrCtrl+]',
          enabled: hasNext,
          click: () => sendFileAtIndex(currentIndex + 1, false)
        },
        {
          label: process.platform === 'darwin' ? '在访达中显示当前图片' : '在资源管理器中显示当前图片',
          accelerator: 'Shift+CmdOrCtrl+R',
          enabled: !!curPath,
          click: () => { if (curPath) shell.showItemInFolder(curPath); }
        },
        { type: 'separator' },
        {
          label: '打开 JP 统计台',
          accelerator: 'Shift+CmdOrCtrl+T',
          click: () => jpStats.openStatsWindow()
        },
        {
          label: 'JP 统计台网络模式',
          submenu: [
            {
              label: '跟随系统代理（默认）',
              type: 'radio',
              checked: jpStats.getProxyMode() === 'system',
              click: () => { jpStats.setProxyMode('system', true); }
            },
            {
              label: '直连（忽略系统代理）',
              type: 'radio',
              checked: jpStats.getProxyMode() === 'direct',
              click: () => { jpStats.setProxyMode('direct', true); }
            }
          ]
        },
        {
          label: '上传浏览器 · 重新填入原文件',
          accelerator: 'Shift+CmdOrCtrl+U',
          click: () => { jpUpload.retryActiveUploadInjection(); }
        },
        {
          label: '上传浏览器网络模式',
          submenu: [
            {
              label: '跟随系统代理（默认）',
              type: 'radio',
              checked: jpUpload.getProxyMode() === 'system',
              click: () => { jpUpload.setProxyMode('system', true); }
            },
            {
              label: '直连（忽略系统代理）',
              type: 'radio',
              checked: jpUpload.getProxyMode() === 'direct',
              click: () => { jpUpload.setProxyMode('direct', true); }
            }
          ]
        },
        { type: 'separator' },
        { role: 'close', label: '关闭窗口' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新载入' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大界面' },
        { role: 'zoomOut', label: '缩小界面' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入/退出全屏' },
        { role: 'toggleDevTools', label: '开发者工具' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '检查更新…',
          click: () => openSettingsAbout()
        },
        { type: 'separator' },
        {
          label: 'Lightroom 导出联动设置指引',
          click: () => showLrGuide()
        }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- 应用主题状态同步（供主窗体、JP 统计台过渡页、上传浏览器工具栏共享） ---------- */
const VALID_APP_THEMES = new Set(['swiss-avionics', 'clear-daylight']);
let currentAppTheme = 'swiss-avionics';

function getAppThemeFile() {
  return path.join(app.getPath('userData'), 'jp-app-theme.json');
}

function loadSavedAppTheme() {
  try {
    const raw = fs.readFileSync(getAppThemeFile(), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && VALID_APP_THEMES.has(obj.theme)) {
      currentAppTheme = obj.theme;
    }
  } catch {}
  return currentAppTheme;
}

function applyAppTheme(themeId) {
  const valid = VALID_APP_THEMES.has(themeId) ? themeId : 'swiss-avionics';
  currentAppTheme = valid;
  try {
    fs.writeFileSync(getAppThemeFile(), JSON.stringify({ theme: valid }), 'utf8');
  } catch {}
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setBackgroundColor(valid === 'swiss-avionics' ? '#e7eaed' : '#e8eef6');
    } catch {}
    if (process.platform === 'win32' && typeof mainWindow.setTitleBarOverlay === 'function') {
      try { mainWindow.setTitleBarOverlay(getWinTitleBarOverlay(valid)); } catch {}
    }
  }
  if (typeof jpStats.setAppTheme === 'function') jpStats.setAppTheme(valid);
  if (typeof jpUpload.setAppTheme === 'function') jpUpload.setAppTheme(valid);
  return valid;
}

/* ---------- 窗口创建 ---------- */
function createWindow(opts) {
  const background = !!(opts && opts.background);
  rendererReady = false;
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: currentAppTheme === 'swiss-avionics' ? '#e7eaed' : '#e8eef6',
    ...(isMac ? {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 20, y: 20 },
      vibrancy: 'under-window',
      visualEffectState: 'active'
    } : isWin ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: getWinTitleBarOverlay(currentAppTheme),
      autoHideMenuBar: true,
      icon: app.isPackaged
        ? path.join(process.resourcesPath, 'icon.ico')
        : path.join(__dirname, 'build', 'icon.ico')
    } : {}),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !background) {
      mainWindow.show();
    }
  });

  // 所有外部 http/https 链接（含官方 histogram.php / showphotoinfo.php）一律交由系统默认浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (/^https?:\/\//i.test(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    rendererReady = false;
  });

  mainWindow.loadFile(getIndexHtmlPath());
  rebuildMenu();
}

/* ---------- IPC ---------- */
ipcMain.on('jp:renderer-ready', () => {
  rendererReady = true;
  if (pendingOpenAbout && mainWindow && !mainWindow.isDestroyed()) {
    pendingOpenAbout = false;
    mainWindow.webContents.send('jp:open-about');
  }
  if (recentFiles.length > 0 && pendingFiles.length > 0) {
    const last = pendingFiles[pendingFiles.length - 1];
    pendingFiles.length = 0;
    sendFileAtIndex(recentFiles.length - 1, last.fromExternal);
  }
});

ipcMain.on('jp:open-external', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    shell.openExternal(url);
  }
});

ipcMain.on('jp:show-in-folder', (_event, filePath) => {
  if (typeof filePath === 'string' && filePath && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
  }
});

ipcMain.on('jp:open-stats', () => {
  jpStats.openStatsWindow();
});

ipcMain.on('jp:set-theme', (_event, themeId) => {
  applyAppTheme(typeof themeId === 'string' ? themeId : 'swiss-avionics');
});

let cachedAppBundleBytes = -1;
function calcDirBytesSync(dirPath) {
  let total = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const stack = [dirPath];
    while (stack.length) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile()) {
          try { total += fs.statSync(full).size || 0; } catch {}
        }
      }
    }
  } catch {}
  return total;
}

function getAppBundleBytes() {
  if (cachedAppBundleBytes >= 0) return cachedAppBundleBytes;
  try {
    if (app.isPackaged) {
      // macOS: Contents/Resources -> AppName.app; Windows: resources -> install root
      const bundleDir = process.platform === 'darwin'
        ? path.resolve(process.resourcesPath, '..', '..')
        : path.resolve(process.resourcesPath, '..');
      cachedAppBundleBytes = calcDirBytesSync(bundleDir);
    } else {
      cachedAppBundleBytes = calcDirBytesSync(path.resolve(__dirname, 'native')) +
        calcDirBytesSync(path.resolve(__dirname, 'models-win')) +
        calcDirBytesSync(path.resolve(__dirname, 'data'));
    }
  } catch {
    cachedAppBundleBytes = 0;
  }
  return cachedAppBundleBytes;
}

function extractPhotoExifMeta(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return Promise.resolve({ ok: true, hasGps: false, lat: null, lon: null, shotDate: '', keywords: [] });
  }
  if (useOnnxVision()) {
    return getOnnxVision().extractMeta(filePath).catch(() => ({
      ok: true, hasGps: false, lat: null, lon: null, shotDate: '', keywords: []
    }));
  }
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) {
    return Promise.resolve({ ok: true, hasGps: false, lat: null, lon: null, shotDate: '', keywords: [] });
  }
  return new Promise((resolve) => {
    execFile(bin, ['--meta', filePath], { timeout: 6000 }, (err, stdout) => {
      if (err) {
        resolve({ ok: true, hasGps: false, lat: null, lon: null, shotDate: '', keywords: [] });
        return;
      }
      try {
        resolve(JSON.parse(String(stdout || '').trim()));
      } catch {
        resolve({ ok: true, hasGps: false, lat: null, lon: null, shotDate: '', keywords: [] });
      }
    });
  });
}

ipcMain.handle('jp:stats-cache-info', () => jpStats.getCacheInfo());
ipcMain.handle('jp:stats-engine-info', () => jpStats.getEngineInfo());
ipcMain.handle('jp:stats-cache-clear', () => jpStats.clearCache());
ipcMain.handle('jp:open-upload', (_event, siteId, filePath, opts) => {
  if (opts && opts.airport) {
    jpHistory.recordUploadLocation(opts.airport, opts.shotDate || '');
  }
  return jpUpload.openUploadWindow(siteId, filePath, opts);
});
ipcMain.handle('jp:upload-cache-info', () => jpUpload.getCacheInfo());
ipcMain.handle('jp:upload-cache-clear', () => jpUpload.clearCache());
ipcMain.handle('jp:history-cache-info', () => jpHistory.getCacheInfo());
ipcMain.handle('jp:history-cache-clear', () => jpHistory.clearCache());
ipcMain.handle('jp:resolve-photo-location', async (_event, filePath, fileName) => {
  const exifMeta = await extractPhotoExifMeta(filePath);
  const resolved = jpHistory.resolveAirportLocation({
    fileName: fileName || (filePath ? path.basename(filePath) : ''),
    exifMeta
  });
  return { ok: true, ...resolved, hasGps: !!exifMeta.hasGps };
});
ipcMain.handle('jp:storage-summary', async () => {
  const [statsInfo, uploadInfo, historyInfo] = await Promise.all([
    Promise.resolve(jpStats.getCacheInfo()).catch(() => ({ totalBytes: 0, savedAccounts: [] })),
    Promise.resolve(jpUpload.getCacheInfo()).catch(() => ({ totalBytes: 0, savedAccounts: [] })),
    Promise.resolve(jpHistory.getCacheInfo()).catch(() => ({ dateCount: 0, lastAirport: '', totalBytes: 0 }))
  ]);
  const appBundleBytes = getAppBundleBytes();
  const userDataTotalBytes = calcDirBytesSync(app.getPath('userData'));
  return {
    appBundleBytes,
    userDataTotalBytes,
    statsInfo,
    uploadInfo,
    historyInfo
  };
});

ipcMain.handle('jp:clear-subject-cache', () => {
  if (subjectService && typeof subjectService.clearCache === 'function') {
    subjectService.clearCache();
  }
  return { ok: true };
});

ipcMain.handle('jp:detect-fuselage', async (_event, dataUrl) => {
  const { subjectService: svc } = ensureAiServices();
  const parsed = parseDataUrlBytes(dataUrl);
  const res = await svc.detectSubject({
    dataUrl: typeof dataUrl === 'string' ? dataUrl : '',
    pngBuffer: parsed ? parsed.buffer : undefined,
    mime: parsed ? parsed.mime : undefined
  });
  if (!res || !res.ok) return res;
  // Strip raw full.mask base64 over IPC to keep renderer payload tiny; main cache retains it for dust
  return {
    ok: true,
    engine: res.engine,
    source: res.source,
    requestedMode: res.requestedMode || res.engine,
    providerId: res.providerId || '',
    providerName: res.providerName || '',
    extUsed: !!res.extUsed,
    extError: res.extError || '',
    top: res.top,
    bottom: res.bottom,
    left: res.left,
    right: res.right,
    points: res.points,
    aircraftBox: res.aircraftBox,
    fullContour: (res.full && res.full.contour) || [],
    coreContour: (res.core && res.core.contour) || [],
    excludeBoxes: res.excludeBoxes || [],
    extRaw: res.extRaw || null,
    qc: res.qc || null,
    cached: !!res.cached
  };
});

/* ---------- 脏点识别模型（与试车台「检查灰尘」同源：jp-dust CoreML / ONNX） ---------- */

/**
 * Build the two inputs the dust model expects from the decoded preview:
 * a 1024-wide un-equalised render and its per-channel equalised twin — the
 * same preprocessing the workbench uses for the "check for dust" scan.
 * Pure JS (Lanczos3 + PNG via zlib): macOS packages strip sharp/@img, so the
 * preprocessing must not depend on native image libraries.
 */
function buildDustModelInputs(orig, targetW) {
  return dustEngine.modelInput.buildModelInputs(orig, targetW || 1024);
}

async function runDustModelPng(origPng, eqPng, sensArg) {
  if (useOnnxVision()) return getOnnxVision().detectDust(origPng, eqPng, sensArg);
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  const tok = crypto.randomBytes(6).toString('hex');
  const tmpOrig = path.join(os.tmpdir(), 'jp-dust-o-' + tok + '.png');
  const tmpEq = path.join(os.tmpdir(), 'jp-dust-e-' + tok + '.png');
  try {
    await Promise.all([
      fs.promises.writeFile(tmpOrig, origPng),
      fs.promises.writeFile(tmpEq, eqPng)
    ]);
    const stdout = await new Promise((resolve, reject) => {
      execFile(bin, ['--dust', tmpOrig, tmpEq, sensArg], { timeout: 20000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err) reject(err);
        else resolve(String(out || '').trim());
      });
    });
    return JSON.parse(stdout);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    fs.promises.unlink(tmpOrig).catch(() => {});
    fs.promises.unlink(tmpEq).catch(() => {});
  }
}

ipcMain.handle('jp:detect-dust', async (_event, origDataUrl, eqDataUrl, sens) => {
  const sensArg = (sens === 'low' || sens === 'high') ? sens : 'std';
  if (useOnnxVision()) {
    return getOnnxVision().detectDust(origDataUrl, eqDataUrl, sensArg);
  }
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  const m1 = typeof origDataUrl === 'string' && /^data:image\/\w+;base64,(.+)$/.exec(origDataUrl);
  const m2 = typeof eqDataUrl === 'string' && /^data:image\/\w+;base64,(.+)$/.exec(eqDataUrl);
  if (!m1 || !m2) return { ok: false, error: 'invalid dust image data' };
  const tok = crypto.randomBytes(6).toString('hex');
  const tmpOrig = path.join(os.tmpdir(), 'jp-dust-o-' + tok + '.png');
  const tmpEq   = path.join(os.tmpdir(), 'jp-dust-e-' + tok + '.png');
  try {
    await Promise.all([
      fs.promises.writeFile(tmpOrig, Buffer.from(m1[1], 'base64')),
      fs.promises.writeFile(tmpEq,   Buffer.from(m2[1], 'base64'))
    ]);
    const stdout = await new Promise((resolve, reject) => {
      execFile(bin, ['--dust', tmpOrig, tmpEq, sensArg], { timeout: 15000 }, (err, out) => {
        if (err) reject(err);
        else resolve(String(out || '').trim());
      });
    });
    return JSON.parse(stdout);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    fs.promises.unlink(tmpOrig).catch(() => {});
    fs.promises.unlink(tmpEq).catch(() => {});
  }
});

ipcMain.handle('jp:detect-registration', async (_event, filePath, dataUrl) => {
  if (useOnnxVision()) {
    const src = (typeof filePath === 'string' && filePath && fs.existsSync(filePath)) ? filePath : dataUrl;
    if (!src) return { ok: false, error: 'missing image source' };
    const parsed = await getOnnxVision().detectRegistration(src);
    if (parsed && parsed.ok) parsed.source = parsed.reg ? 'vision' : '';
    return parsed || { ok: false, error: 'empty vision output' };
  }
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  let targetPath = '';
  let tmpFile = '';
  if (typeof filePath === 'string' && filePath && fs.existsSync(filePath)) {
    targetPath = filePath;
  } else if (typeof dataUrl === 'string') {
    const m = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
    if (!m) return { ok: false, error: 'invalid image data' };
    tmpFile = path.join(os.tmpdir(), 'jp-reg-' + crypto.randomBytes(6).toString('hex') + '.jpg');
    await fs.promises.writeFile(tmpFile, Buffer.from(m[1], 'base64'));
    targetPath = tmpFile;
  } else {
    return { ok: false, error: 'missing image source' };
  }
  try {
    const stdout = await new Promise((resolve, reject) => {
      execFile(bin, ['--reg', targetPath], { timeout: 20000 }, (err, out) => {
        if (err) reject(err);
        else resolve(String(out || '').trim());
      });
    });
    const parsed = JSON.parse(stdout);
    if (parsed && parsed.ok) {
      parsed.source = parsed.reg ? 'vision' : '';
      return parsed;
    }
    return parsed || { ok: false, error: 'empty vision output' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    if (tmpFile) fs.promises.unlink(tmpFile).catch(() => {});
  }
});

/* ---------- Lightroom 自动除尘联动 IPC ---------- */
/** Bit-pack the forbidden mask at <= maxW cells for the renderer's brush guard. */
function packForbiddenGrid(forbidden, w, h, maxW) {
  const gw = Math.max(1, Math.min(maxW || 256, w));
  const gh = Math.max(1, Math.round(gw * h / w));
  const bytes = new Uint8Array(Math.ceil(gw * gh / 8));
  let count = 0;
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor(gy * h / gh), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * h / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor(gx * w / gw), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * w / gw));
      let hit = false;
      for (let y = y0; y < y1 && !hit; y++) {
        for (let x = x0; x < x1; x++) {
          if (forbidden[y * w + x]) { hit = true; break; }
        }
      }
      if (hit) {
        const idx = gy * gw + gx;
        bytes[idx >> 3] |= (1 << (idx & 7));
        count++;
      }
    }
  }
  return { w: gw, h: gh, bits: Buffer.from(bytes).toString('base64'), ratio: count / (gw * gh) };
}

function diskHitsForbidden(forbidden, w, h, cx, cy, rad) {
  const r = Math.max(0.5, rad);
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(h - 1, Math.ceil(cy + r));
  const r2 = r * r;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy <= r2 && forbidden[y * w + x]) return true;
    }
  }
  return false;
}

/**
 * Second-line safety gate: re-check every requested spot in view coordinates
 * against the analysis forbidden mask (aircraft + structures + non-sky) before
 * it is mapped to LR develop space. Returns '' or a reason code.
 */
function checkSpotIntrusion(sp, analysis) {
  if (!analysis || !analysis.forbidden) return '';
  const { forbidden, width: w, height: h } = analysis;
  const t = (sp && sp.target) || {};
  const feather = Number(t.feather);
  const grow = 1 + 0.35 * (Number.isFinite(feather) ? feather : 0.6);
  const at = (nx, ny) => {
    const x = Math.round(nx * w), y = Math.round(ny * h);
    return x >= 0 && y >= 0 && x < w && y < h && forbidden[y * w + x] === 1;
  };
  if (t.shape === 'paint') {
    const dabs = Array.isArray(t.dabs) ? t.dabs : [];
    for (const d of dabs) {
      if (diskHitsForbidden(forbidden, w, h, d.x * w, d.y * h, Math.max(1, d.r * w) * grow)) return 'target_intrudes_subject';
    }
  } else {
    const rad = Math.max(1, (Number(t.radius) || 0) * w) * grow;
    if (diskHitsForbidden(forbidden, w, h, (Number(t.cx) || 0) * w, (Number(t.cy) || 0) * h, rad)) return 'target_intrudes_subject';
  }
  if (sp && sp.source && at(Number(sp.source.cx) || 0, Number(sp.source.cy) || 0)) return 'source_forbidden';
  return '';
}

ipcMain.handle('jp:lr-status', async () => {
  const detect = lrBridge.installer.detectPlugin();
  return {
    ok: true,
    status: lrService ? lrService.getStatus() : null,
    settings: loadLrSettings(),
    plugin: detect,
    platform: process.platform,
    statePath: lrBridge.defaultStatePath()
  };
});

ipcMain.handle('jp:lr-set-settings', async (_event, patch) => {
  return { ok: true, settings: saveLrSettings(patch || {}) };
});

ipcMain.handle('jp:lr-plugin-detect', async () => lrBridge.installer.detectPlugin());

ipcMain.handle('jp:lr-plugin-install', async () => {
  const res = lrBridge.installer.installPlugin({ force: true });
  return Object.assign({}, res, { detect: lrBridge.installer.detectPlugin() });
});

ipcMain.handle('jp:lr-plugin-reveal', async () => {
  const det = lrBridge.installer.detectPlugin();
  try {
    if (det.installed && fs.existsSync(det.pluginDir)) {
      shell.showItemInFolder(path.join(det.pluginDir, 'Info.lua'));
      return { ok: true, path: det.pluginDir };
    }
    if (fs.existsSync(det.modulesRoot)) {
      shell.openPath(det.modulesRoot);
      return { ok: true, path: det.modulesRoot };
    }
  } catch {}
  return { ok: false, error: 'not_found', path: det.modulesRoot };
});

ipcMain.handle('jp:lr-test-connection', async () => {
  const r = await waitForPlugin(3000);
  return { ok: !!r.online, online: !!r.online, status: r.status };
});

ipcMain.handle('jp:lr-consume-session', async () => {
  const session = lrSessionQueue.length ? lrSessionQueue.shift() : lrPendingSession;
  if (!lrSessionQueue.length) lrPendingSession = null;
  return { ok: true, session: session || null };
});

ipcMain.handle('jp:lr-session-close', async () => {
  lrPendingSession = null;
  lrSessionQueue.length = 0;
  return { ok: true };
});

ipcMain.handle('jp:lr-apply-offline', async (_event, payload) => {
  const p = payload || {};
  if (!p.plan || !p.rawPath) return { ok: false, error: 'missing_params' };
  try {
    const built = lrService ? lrService.buildRetouchPayload(p.plan, { spotIds: p.spotIds }) : null;
    if (!built || !built.addedCount) return { ok: false, error: 'no_spots_to_apply' };
    const xmpPath = lrBridge.matcher.sidecarPathFor(p.rawPath);
    if (!xmpPath) return { ok: false, error: 'dng_requires_channel1' };
    if (!fs.existsSync(xmpPath)) return { ok: false, error: 'xmp_missing' };
    const out = lrBridge.xmp.patchXmpFile(xmpPath, built.nodesXml, { allowDngEmbedded: false });
    if (!out.ok) return { ok: false, error: out.reason || 'xmp_patch_failed' };
    return {
      ok: true,
      info: {
        channel: 'xmp', from: 'xmp-offline', xmpPath: xmpPath, backupPath: out.backupPath,
        addedCount: out.added, historyTitle: built.historyTitle, canUndo: true
      }
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-undo-offline', async (_event, payload) => {
  const p = payload || {};
  const xmpPath = p.xmpPath || '';
  if (!xmpPath) return { ok: false, error: 'missing_xmp_path' };
  try {
    const res = lrBridge.xmp.restoreXmpBackup(xmpPath);
    return res && res.ok ? { ok: true, restoredFrom: res.restoredFrom } : { ok: false, error: (res && res.reason) || 'restore_failed' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-open-session', async (_event, payload) => {
  if (!lrService) return { ok: false, error: 'lr_service_unavailable' };
  const p = payload || {};
  if (!lrService.getStatus().pluginOnline) return { ok: false, error: 'plugin_offline' };
  try {
    const res = await lrService.prepareSessionFromPath(p.rawPath || '', p.photoId || '', { mode: p.mode });
    return { ok: true, result: res };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-analyze', async (_event, payload) => {
  const p = payload || {};
  const session = p.session || lrPendingSession || (lrService && lrService.getStatus().session) || null;
  const rawPath = p.rawPath || (session && session.rawPath) || '';
  const tempJpg = p.tempExportJpgPath || (session && session.tempExportJpgPath) || '';
  const dataUrl = typeof p.dataUrl === 'string' ? p.dataUrl : '';
  if ((!tempJpg || !fs.existsSync(tempJpg)) && !dataUrl) return { ok: false, error: 'preview_missing' };
  try {
    const settings = Object.assign({}, loadLrSettings(), p.options || {});
    const maxEdge = Math.max(600, Math.min(2400, Number(settings.previewMaxEdge) || 1600));
    let orig;
    if (tempJpg && fs.existsSync(tempJpg)) {
      orig = decodeImageToRgba(tempJpg, maxEdge);
    } else {
      const m = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
      if (!m) return { ok: false, error: 'invalid_image_data' };
      const buf = Buffer.from(m[1], 'base64');
      let img = nativeImage.createFromBuffer(buf);
      if (!img || img.isEmpty()) return { ok: false, error: 'image_decode_failed' };
      const sz = img.getSize();
      if (Math.max(sz.width, sz.height) > maxEdge) {
        const scale = maxEdge / Math.max(sz.width, sz.height);
        img = img.resize({ width: Math.max(1, Math.round(sz.width * scale)), height: Math.max(1, Math.round(sz.height * scale)), quality: 'best' });
      }
      const ss = img.getSize();
      const bmp = img.toBitmap();
      const n = ss.width * ss.height;
      const d = new Uint8ClampedArray(n * 4);
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        d[o] = bmp[o + 2]; d[o + 1] = bmp[o + 1]; d[o + 2] = bmp[o]; d[o + 3] = 255;
      }
      orig = { width: ss.width, height: ss.height, data: d };
    }
    let viewToRaw = null;
    let lensModel = null;
    let lensCalibInfo = { ok: false, applied: false, error: '' };
    try {
      const ds = session && session.developSettings;
      if (ds && typeof ds === 'object' && Object.keys(ds).length) {
        const geoBase = lrGeoOpts(session, null);
        if (rawPath && !session.offline && isLensCorrectionActive(ds)) {
          try {
            const cal = await calibrateSessionLens(session, orig, maxEdge);
            lensCalibInfo = {
              ok: !!cal.ok, applied: !!(cal.ok && cal.model), error: cal.error || '',
              ncc: cal.ncc == null ? null : cal.ncc, maxDispPx: cal.maxDispPx == null ? null : cal.maxDispPx,
              rmsPx: cal.rmsPx == null ? null : cal.rmsPx, matches: cal.matches == null ? null : cal.matches, inliers: cal.inliers == null ? null : cal.inliers,
              ms: cal.ms || 0
            };
            if (cal.ok && cal.model) lensModel = cal.model;
          } catch (e) { lensCalibInfo.error = String((e && e.message) || e); }
        } else {
          lensCalibInfo.error = 'inactive';
        }
        viewToRaw = geoMapper.composeMapping(Object.assign({ develop: ds, viewWidth: orig.width, viewHeight: orig.height }, geoBase));
      }
    } catch { viewToRaw = null; }
    /* 机身安全边距：百分比基准 = 检测预览缓冲区长边（与原图分辨率无关），
       换算成 px 传给引擎（segment/analyze 的 API 仍接收像素值） */
    const safetyMarginPct = Number(settings.safetyMarginPct);
    const safetyMarginPx = Math.max(0, Math.round(
      Math.max(orig.width, orig.height) * (Number.isFinite(safetyMarginPct) && safetyMarginPct >= 0 ? safetyMarginPct : 2) / 1000
    ));
    const allowBoundary = settings.detectEdges !== false;
    const { aiRouter: activeAi, subjectService: subjSvc } = ensureAiServices();
    const aiCfg = activeAi.getConfig();
    const splitKey = crypto.createHash('sha256').update(orig.data.subarray(0, Math.min(orig.data.length, 65536))).digest('hex');
    const acPng = dustTiler.encodeRgbaPng(orig.data, orig.width, orig.height);
    // Unified subject detection: single source of truth; dust module consumes pixel-accurate full.mask (+ excludeBoxes)
    const subjRes = await subjSvc.detectSubject({ orig, pngBuffer: acPng, imageKey: splitKey });
    let subjectAlpha = null;
    if (subjRes && subjRes.ok) {
      if (subjRes.full && subjRes.full.mask) {
        subjectAlpha = agentHarness.contourRefiner.rasterizeBitMaskToFloat(subjRes.full.mask, orig.width, orig.height, subjectAlpha);
      } else if (subjRes.aircraftBox) {
        subjectAlpha = stampBoxAlpha(subjectAlpha, orig.width, orig.height, subjRes.aircraftBox);
      }
      if (Array.isArray(subjRes.excludeBoxes)) {
        for (const ex of subjRes.excludeBoxes) {
          subjectAlpha = stampBoxAlpha(subjectAlpha, orig.width, orig.height, ex);
        }
      }
    }
    const seg = dustEngine.segmenter.segment({
      image: orig,
      subjectAlpha: subjectAlpha || undefined,
      safetyMarginPx: safetyMarginPx
    });

    // 主路径：直接复用试车台「检查灰尘」的脏点识别模型（jp-dust，CoreML/ONNX），
    // 或在用户于「02 · AI引擎」切换为混合/外部/双引擎模式时调用 agent-harness。
    let modelDetections = null;
    let detectorEngine = '';
    let modelError = '';
    const dustAiCfg = aiCfg.capabilities.dust || { mode: 'local' };
    /* P3：渲染端已用同一套检测（官方同款除尘图 + jp-dust 模型）跑出脏点结果时，
       联动直接复用这些检出生成修复方案，不再重复跑检测模型 */
    const pre = (Array.isArray(p.precomputed) && p.precomputed.length)
      ? p.precomputed.filter((sp) => sp && Number.isFinite(Number(sp.nx)) && Number.isFinite(Number(sp.ny)))
      : null;
    try {
      if (pre && pre.length) {
        const normed = pre.map((sp) => ({
          nx: Number(sp.nx),
          ny: Number(sp.ny),
          nr: Number(sp.nr) > 0 ? Number(sp.nr) : 0.005,
          score: Number.isFinite(Number(sp.score)) ? Number(sp.score) : 0.9,
          zone: sp.zone === 'cloud' ? 'cloud' : 'clear'
        }));
        modelDetections = dustEngine.fromModelSpots(normed, orig.width, orig.height, {
          forbidden: seg.forbidden,
          allowBoundary: allowBoundary
        });
        detectorEngine = 'dust-model-reused';
      } else {
        const inputs = await buildDustModelInputs(orig, 1024);
        const sensArg = (dustAiCfg.sensitivity === 'low' || dustAiCfg.sensitivity === 'high')
          ? dustAiCfg.sensitivity
          : ((settings.dustSens === 'low' || settings.dustSens === 'high') ? settings.dustSens : 'std');
        if (dustAiCfg.mode !== 'external') {
          const mres = await runDustModelPng(inputs.origPng, inputs.eqPng, sensArg);
          if (mres && mres.ok && Array.isArray(mres.spots)) {
            modelDetections = dustEngine.fromModelSpots(mres.spots, orig.width, orig.height, {
              forbidden: seg.forbidden,
              allowBoundary: allowBoundary
            });
            detectorEngine = 'dust-model-' + (mres.engine || 'v14');
          } else {
            modelError = (mres && mres.error) || 'model_failed';
          }
        }
        if (dustAiCfg.mode === 'external' || dustAiCfg.mode === 'hybrid' || dustAiCfg.mode === 'dual_fuse') {
          const eqImg = dustEngine.equalizeImage(orig);
          const extRes = await agentHarness.runExternalDust(activeAi, dustAiCfg, orig, eqImg, seg, {
            splitKey,
            weakSpots: modelDetections || []
          });
          if (extRes.ok) {
            const extDet = dustEngine.fromModelSpots(extRes.spots, orig.width, orig.height, {
              forbidden: seg.forbidden,
              allowBoundary: allowBoundary
            });
            if (dustAiCfg.mode === 'external' || !modelDetections) {
              modelDetections = extDet;
              detectorEngine = 'ai-external-' + dustAiCfg.strategy;
            } else {
              const fused = modelDetections.concat(extDet);
              modelDetections = fused;
              detectorEngine = detectorEngine + '+ai-' + dustAiCfg.strategy;
            }
          } else if (!aiCfg.fallbackToLocal && dustAiCfg.mode === 'external') {
            return { ok: false, error: extRes.error || 'external_dust_failed' };
          } else {
            modelError = modelError || extRes.error || '';
          }
        }
      }
    } catch (err) {
      modelError = err && err.message ? err.message : String(err);
    }

    const result = dustEngine.analyze({
      orig: orig,
      segmentation: seg,
      detections: modelDetections || undefined,
      viewToRaw: viewToRaw,
      safetyMarginPx: safetyMarginPx,
      engine: modelDetections ? { detector: detectorEngine } : undefined,
      detectorOptions: {
        allowBoundary: allowBoundary,
        threshold: Number(settings.detectThreshold) > 0 ? Number(settings.detectThreshold) : undefined
      },
      options: {
        /* Auto-cover: let spot-fit measure each blob and solve radius + feather
           so the opaque core covers the dust (see dust-engine/spot-fit.js). */
        coverMode: settings.coverMode === 'fixed' ? 'fixed' : 'auto',
        radiusGrow: Number(settings.radiusGrow) > 1.05 ? Number(settings.radiusGrow) : undefined,
        featherSky: Number.isFinite(Number(settings.featherSky)) ? Number(settings.featherSky) : 0.7,
        featherEdge: Number.isFinite(Number(settings.featherEdge)) ? Number(settings.featherEdge) : 0.55
      },
      exif: session ? { cameraModel: session.cameraModel || '', rawPath: rawPath } : null
    });
    let plan = result.plan;
    const verCfg = aiCfg.capabilities.verifier;
    if (verCfg && verCfg.enabled) {
      try {
        const verOut = await agentHarness.runVerifierLoop(plan, {
          maxRounds: verCfg.maxRounds,
          mode: verCfg.mode
        });
        plan = verOut.plan;
      } catch {}
    }
    let sky = 0;
    let subj = 0;
    const skyMask = seg.skyMask;
    const subjectMask = seg.subjectMask;
    if (skyMask) { for (let i = 0; i < skyMask.length; i++) if (skyMask[i]) sky++; }
    if (subjectMask) { for (let i = 0; i < subjectMask.length; i++) if (subjectMask[i]) subj++; }
    const total = orig.width * orig.height;
    let previewDataUrl = '';
    if (tempJpg && fs.existsSync(tempJpg)) {
      try { previewDataUrl = await fileToJpegDataUrl(tempJpg); } catch {}
    } else if (dataUrl) {
      previewDataUrl = dataUrl;
    }
    lrLastAnalysis = {
      sessionId: (session && session.id) || p.sessionId || '',
      rawPath: rawPath || '',
      width: orig.width,
      height: orig.height,
      rawWidth: session && Number(session.rawWidth) > 0 ? Number(session.rawWidth) : 0,
      rawHeight: session && Number(session.rawHeight) > 0 ? Number(session.rawHeight) : 0,
      lensModel: lensModel || null,
      forbidden: seg.forbidden || null
    };
    return {
      ok: true,
      plan: plan,
      previewDataUrl: previewDataUrl,
      forbiddenGrid: seg.forbidden ? packForbiddenGrid(seg.forbidden, orig.width, orig.height, 256) : null,
      stats: {
        width: orig.width,
        height: orig.height,
        spots: plan.spots.length,
        detector: detectorEngine || plan.engine.detector,
        modelError: modelError || '',
        skyRatio: total ? sky / total : 0,
        subjectRatio: total ? subj / total : 0,
        rawSize: (session && Number(session.rawWidth) > 0) ? { width: Number(session.rawWidth), height: Number(session.rawHeight) } : null,
        lensCalib: lensCalibInfo
      }
    };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-apply', async (_event, payload) => {
  const p = payload || {};
  if (!lrService) return { ok: false, error: 'lr_service_unavailable' };
  const session = p.session || lrService.getStatus().session || null;
  if (!session) return { ok: false, error: 'no_session' };
  if (!p.plan) return { ok: false, error: 'missing_plan' };
  const settings = loadLrSettings();
  const rawPath = session.rawPath || '';
  const xmpPath = lrBridge.matcher.sidecarPathFor(rawPath);
  try {
    // Second-line safety gate: reject any requested spot whose target disk
    // (or source point) lands on the forbidden mask (aircraft / structures /
    // non-sky), using the full-resolution mask kept from the last analysis.
    // The renderer passes skipForbidden=true when the user turned off body
    // protection (机身保护) — then spots inside the forbidden mask are allowed.
    let basePlan = p.plan;
    const skippedSpots = [];
    if (lrLastAnalysis && lrLastAnalysis.forbidden && p.skipForbidden !== true) {
      const wanted = Array.isArray(p.spotIds) && p.spotIds.length ? new Set(p.spotIds.map(String)) : null;
      const kept = [];
      for (const sp of (p.plan.spots || [])) {
        if (!sp || sp.enabled === false) continue;
        if (wanted && !wanted.has(String(sp.id))) continue;
        const reason = checkSpotIntrusion(sp, lrLastAnalysis);
        if (reason) skippedSpots.push({ id: sp.id, reason });
        else kept.push(sp);
      }
      const requested = wanted ? (p.plan.spots || []).filter((x) => wanted.has(String(x.id))) : (p.plan.spots || []).filter((x) => x.enabled !== false);
      if (!kept.length && requested.length) {
        return { ok: false, error: 'spots_intrude_subject', skippedSpots, status: lrService.getStatus() };
      }
      basePlan = Object.assign({}, p.plan, { spots: kept });
    }
    // View coordinates (cropped / rotated preview) -> LrC develop-space coordinates
    // (full uncropped oriented frame) before handing spots to the plugin/bridge.
    let lrPlan = basePlan;
    try {
      if (session.developSettings) {
        const la = lrLastAnalysis;
        const samePhoto = !!(la && (la.rawPath === rawPath || (la.sessionId && session.id && la.sessionId === session.id)));
        const lensModel = samePhoto && la.lensModel ? la.lensModel : null;
        const geo = lrGeoOpts(session, lensModel);
        lrPlan = geoMapper.mapPlanToLr(basePlan, session.developSettings, geo);
      }
    } catch (e) { lrPlan = basePlan; }
    const info = await lrService.applyRetouch(lrPlan, {
      sessionId: session.id,
      rawPath: rawPath,
      photoId: session.photoId,
      xmpPath: xmpPath,
      channelPreference: p.channelPreference || settings.channelPreference || 'auto',
      spotIds: p.spotIds,
      historyTitle: p.historyTitle,
      replaceExisting: p.replaceExisting === true
    });
    if (skippedSpots.length) info.skippedSpots = skippedSpots;
    let previewDataUrl = '';
    if (p.reexportPreview !== false) {
      try {
        const exported = await lrService.reexportPreview({ rawPath: rawPath, photoId: session.photoId, maxEdge: 1600 });
        if (exported && exported.path && fs.existsSync(exported.path)) {
          previewDataUrl = await fileToJpegDataUrl(exported.path);
        }
      } catch {}
    }
    return { ok: true, info: info, previewDataUrl: previewDataUrl, status: lrService.getStatus() };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err), status: lrService.getStatus() };
  }
});

ipcMain.handle('jp:lr-undo', async (_event, payload) => {
  if (!lrService) return { ok: false, error: 'lr_service_unavailable' };
  const p = payload || {};
  try {
    const res = await lrService.undoLast({ applied: p.applied, photoId: p.photoId });
    return Object.assign({ status: lrService.getStatus() }, res);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-reexport-preview', async (_event, payload) => {
  if (!lrService) return { ok: false, error: 'lr_service_unavailable' };
  const p = payload || {};
  try {
    const res = await lrService.reexportPreview({ rawPath: p.rawPath, photoId: p.photoId, maxEdge: p.maxEdge || 1600 });
    if (res && res.path && fs.existsSync(res.path)) {
      return { ok: true, path: res.path, dataUrl: await fileToJpegDataUrl(res.path) };
    }
    return { ok: false, error: 'export_failed' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-enhance', async (_event, payload) => {
  if (!lrService) return { ok: false, error: 'lr_service_unavailable' };
  const p = payload || {};
  try {
    const res = await lrService.enhanceView({
      rawPath: p.rawPath, photoId: p.photoId,
      on: p.on !== false, curves: p.curves || null, orig: p.orig || null,
      historyTitle: p.historyTitle || ''
    });
    return Object.assign({ status: lrService.getStatus() }, res);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('jp:lr-find-photo', async (_event, payload) => {
  const p = payload || {};
  const query = p.query || p;
  // Priority 1: exact photoId sidecar written next to the exported JPEG by
  // the plugin's "导出并附带 photoId" export action.
  const jpgPath = String(p.jpgPath || p.exportedPath || '');
  if (jpgPath) {
    const stem = jpgPath.replace(/\.[^.\\/]+$/, '');
    const sidecars = [jpgPath + '.jpa.json', stem + '.jpa.json'];
    for (const sc of sidecars) {
      try {
        if (!fs.existsSync(sc)) continue;
        const info = JSON.parse(fs.readFileSync(sc, 'utf8'));
        if (info && info.rawPath) {
          const best = {
            path: info.rawPath,
            fileName: path.basename(info.rawPath),
            photoId: info.photoId || '',
            captureTime: info.captureTime || '',
            cameraModel: info.cameraModel || ''
          };
          return {
            ok: true, source: 'jpa', query: query,
            jpa: Object.assign({ sidecarPath: sc }, info),
            match: { ok: true, ambiguous: false, best: best, matches: [best], source: 'jpa' }
          };
        }
      } catch {}
    }
  }
  if (lrService && lrService.getStatus().pluginOnline) {
    try {
      const res = await lrService.findPhotoInCatalog(query, { timeout: p.timeout || 12000 });
      return Object.assign({ ok: !!(res.match && res.match.ok), source: 'catalog' }, res);
    } catch (err) {
      if (!(p.fallbackLocal !== false)) return { ok: false, source: 'catalog', error: err && err.message ? err.message : String(err) };
    }
  }
  const settings = loadLrSettings();
  const dirs = Array.isArray(p.dirs) && p.dirs.length ? p.dirs : settings.rawDirs;
  if (lrService && dirs && dirs.length) {
    const res = lrService.scanLocalPhoto(query, dirs);
    return Object.assign({ ok: !!(res && res.ok), source: 'local' }, res);
  }
  return { ok: false, error: 'plugin_offline_and_no_raw_dirs' };
});

ipcMain.handle('jp:lr-launch', async () => {
  const settings = loadLrSettings();
  return lrBridge.launcher.launchLightroom({
    configuredPath: settings.lightroomExePath,
    readShortcutLink: (lnkPath) => shell.readShortcutLink(lnkPath),
    log: bootLog
  });
});

ipcMain.handle('jp:lr-browse-exe', async () => {
  const isWin = process.platform === 'win32';
  const settings = loadLrSettings();
  const defaultPath = settings.lightroomExePath && fs.existsSync(settings.lightroomExePath)
    ? path.dirname(settings.lightroomExePath)
    : undefined;
  const res = await dialog.showOpenDialog(mainWindow || undefined, {
    title: '选择 Lightroom Classic 可执行文件 (Lightroom.exe)',
    defaultPath,
    properties: ['openFile'],
    filters: isWin
      ? [
          { name: 'Lightroom Classic (Lightroom.exe)', extensions: ['exe'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      : undefined
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) {
    return { ok: false, canceled: true };
  }
  const chosen = String(res.filePaths[0] || '').trim();
  if (!chosen || !lrBridge.launcher.isExistingExe(chosen)) {
    return { ok: false, error: 'invalid_executable' };
  }
  const next = saveLrSettings({ lightroomExePath: chosen });
  bootLog('[lr-launch] user selected exe: ' + chosen);
  return { ok: true, executablePath: chosen, settings: next };
});

/* ---------- 检查更新 ---------- */
ipcMain.handle('jp:update-check', (_event, force) => jpUpdater.checkForUpdate({
  force: force === true,
  currentVersion: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  userDataDir: app.getPath('userData')
}));
ipcMain.handle('jp:update-state', () => jpUpdater.getUpdateState({
  currentVersion: app.getVersion(),
  userDataDir: app.getPath('userData')
}));

/* ---------- 单实例 & 启动事件 ---------- */
/* 插件通过 jptoolbox:// URL 拉起试车台（Lightroom Lua 沙箱无法直接 spawn 进程）：
   macOS 走 open-url，Windows / Linux 走 second-instance 命令行参数。 */
let pendingProtocolUrl = '';
function isProtocolUrl(s) { return /^jptoolbox:\/\//i.test(String(s || '')); }
function handleProtocolUrl(url) {
  if (!isProtocolUrl(url)) return false;
  if (!app.isReady()) { pendingProtocolUrl = url; return true; }
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  focusMainWindow();
  return true;
}
/* 单实例锁已在文件顶部（重模块 require 之前）获取；这里只负责挂接主实例事件 */
if (gotLock) {
  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleProtocolUrl(url);
  });

  app.on('second-instance', (_event, argv) => {
    bootLog(`second-instance argv=${JSON.stringify(argv || [])}`);
    const protoArg = (argv || []).find((a) => isProtocolUrl(a));
    if (protoArg) { handleProtocolUrl(protoArg); return; }
    if (!mainWindow) createWindow();
    // 参数校验异步执行，不阻塞主进程事件循环
    extractImageArgsAsync(argv).then((res) => {
      bootLog(`second-instance args files=${res.files.length} skipped=${res.skipped.length}`);
      notifySkippedArgs(res.skipped);
      if (res.files.length) {
        enqueueFiles(res.files, true);
      } else {
        focusMainWindow();
      }
    }).catch((err) => {
      bootLog(`second-instance args error: ${err && err.stack ? err.stack : err}`);
      focusMainWindow();
    });
  });

  // macOS：Lightroom 后期处理打开 / Finder 打开方式 / 拖到 Dock 图标
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (app.isReady() && !mainWindow) createWindow();
    enqueueFiles([filePath], true);
  });

  app.whenReady().then(() => {
    appReadyHandled = true;
    clearTimeout(bootWatchdog);
    bootLog(`ready v${app.getVersion()}`);
    app.setName(APP_NAME);
    loadSavedAppTheme();
    if (typeof jpStats.setAppTheme === 'function') jpStats.setAppTheme(currentAppTheme);
    if (typeof jpUpload.setAppTheme === 'function') jpUpload.setAppTheme(currentAppTheme);
    jpStats.onProxyModeChange(() => rebuildMenu());
    jpUpload.onProxyModeChange(() => rebuildMenu());
    jpUpload.onUploadStatus((payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('jp:upload-status', payload);
      }
    });
    try {
      lrService = lrBridge.createLrService({ verbose: false });
      lrService.on('status', (st) => sendLr('jp:lr-status', st));
      lrService.on('session', (session) => {
        lrPendingSession = session;
        lrSessionQueue.push(session);
        if (lrSessionQueue.length > 60) lrSessionQueue.shift();
        // 关闭窗口后 macOS 应用进程仍在后台运行：此时收到会话必须重建窗口，
        // 否则 sendLr 落到不存在的窗口、focusMainWindow 直接返回，用户只剩 Lightroom 弹窗。
        const hasWindow = !!(mainWindow && !mainWindow.isDestroyed());
        if (!hasWindow) createWindow({ background: session.mode === 'auto' });
        sendLr('jp:lr-session', session);
        // batch / auto sessions must not steal focus on every photo
        if (session.mode !== 'auto' && mainWindow && !mainWindow.isDestroyed()) focusMainWindow();
      });
      lrService.on('session-closed', (p) => {
        lrSessionQueue.length = 0;
        sendLr('jp:lr-event', { type: 'session.closed', payload: p });
      });
      lrService.on('plugin-event', (p) => sendLr('jp:lr-event', p));
      lrService.start().catch(() => {});
    } catch {
      lrService = null;
    }
    // 先建窗口，再异步校验命令行图片参数（慢盘 / 不可达网络路径最多等 3s 后跳过，不阻塞窗口出现）
    createWindow();
    bootLog('window-created');
    extractImageArgsAsync(process.argv).then((res) => {
      bootLog(`startup args files=${res.files.length} skipped=${res.skipped.length}`);
      if (res.files.length) enqueueFiles(res.files, true);
      notifySkippedArgs(res.skipped);
    }).catch((err) => {
      bootLog(`startup args error: ${err && err.stack ? err.stack : err}`);
    });
    try { app.setAsDefaultProtocolClient('jptoolbox'); } catch {}
    const startupProto = pendingProtocolUrl || (process.argv || []).find((a) => isProtocolUrl(a));
    if (startupProto) {
      pendingProtocolUrl = '';
      setTimeout(() => { try { focusMainWindow(); } catch {} }, 600);
    }

    // 启动后静默检查一次更新（24h 缓存生效时只是读本地文件，不发网络请求）
    setTimeout(() => {
      jpUpdater.checkForUpdate({
        force: false,
        currentVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        userDataDir: app.getPath('userData')
      }).then((result) => {
        if (result && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('jp:update-result', result);
        }
      }).catch(() => {});
    }, 2500);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else focusMainWindow();
    });
  }).catch((err) => {
    bootLog(`ready error: ${err && err.stack ? err.stack : err}`);
    try { app.exit(1); } catch { try { process.exit(1); } catch {} }
  });

  let flushingBeforeQuit = false;
  app.on('before-quit', (event) => {
    if (flushingBeforeQuit) return;
    flushingBeforeQuit = true;
    event.preventDefault();
    Promise.race([
      Promise.all([
        jpUpload.persistAllUploadCookies(),
        jpStats.persistAllStatsCookies(),
        lrService ? lrService.stop().catch(() => {}) : Promise.resolve()
      ]),
      sleep(1200)
    ]).finally(() => {
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
