'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jpStats = require('./jp-stats');
const jpUpload = require('./jp-upload');
const jpHistory = require('./jp-history');
const jpUpdater = require('./updater');

const APP_NAME = '图片试车台';
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.jpe', '.png', '.webp', '.gif', '.bmp']);
const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

let mainWindow = null;
let rendererReady = false;
let pendingOpenAbout = false;
const pendingFiles = [];
const recentFiles = [];
let currentIndex = -1;

/* ---------- 工具函数 ---------- */
function isSupportedImage(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function extractImageArgs(argv) {
  if (!Array.isArray(argv)) return [];
  const start = app.isPackaged ? 1 : 2;
  const out = [];
  for (let i = start; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg.startsWith('-')) continue;
    const resolved = path.resolve(arg);
    if (isSupportedImage(resolved)) out.push(resolved);
  }
  return out;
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

function enqueueFiles(paths, fromExternal) {
  const valid = paths.filter(isSupportedImage);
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
function createWindow() {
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
    if (mainWindow && !mainWindow.isDestroyed()) {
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

ipcMain.handle('jp:detect-fuselage', async (_event, dataUrl) => {
  if (useOnnxVision()) {
    return getOnnxVision().detectFuselage(dataUrl);
  }
  const bin = getVisionBinPath();
  if (!fs.existsSync(bin)) return { ok: false, error: 'vision binary missing' };
  const m = typeof dataUrl === 'string' && /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
  if (!m) return { ok: false, error: 'invalid image data' };
  const tmpFile = path.join(os.tmpdir(), 'jp-vis-' + crypto.randomBytes(6).toString('hex') + '.jpg');
  try {
    await fs.promises.writeFile(tmpFile, Buffer.from(m[1], 'base64'));
    const stdout = await new Promise((resolve, reject) => {
      execFile(bin, [tmpFile], { timeout: 15000 }, (err, out) => {
        if (err) reject(err);
        else resolve(String(out || '').trim());
      });
    });
    return JSON.parse(stdout);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    fs.promises.unlink(tmpFile).catch(() => {});
  }
});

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
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const imgs = extractImageArgs(argv);
    if (!mainWindow) createWindow();
    if (imgs.length) {
      enqueueFiles(imgs, true);
    } else {
      focusMainWindow();
    }
  });

  // macOS：Lightroom 后期处理打开 / Finder 打开方式 / 拖到 Dock 图标
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (app.isReady() && !mainWindow) createWindow();
    enqueueFiles([filePath], true);
  });

  app.whenReady().then(() => {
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
    const startupImgs = extractImageArgs(process.argv);
    if (startupImgs.length) enqueueFiles(startupImgs, true);
    createWindow();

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
    });
  });

  let flushingBeforeQuit = false;
  app.on('before-quit', (event) => {
    if (flushingBeforeQuit) return;
    flushingBeforeQuit = true;
    event.preventDefault();
    Promise.race([
      Promise.all([
        jpUpload.persistAllUploadCookies(),
        jpStats.persistAllStatsCookies()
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
