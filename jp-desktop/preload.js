'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
let pkgVersion = '';
try { pkgVersion = String(require('./package.json').version || ''); } catch {}

contextBridge.exposeInMainWorld('__jpDesktop', {
  isDesktop: true,
  platform: process.platform,
  version: pkgVersion,
  ready: () => ipcRenderer.send('jp:renderer-ready'),
  setTheme: (themeId) => ipcRenderer.send('jp:set-theme', themeId),
  openExternal: (url) => ipcRenderer.send('jp:open-external', url),
  showInFolder: (filePath) => ipcRenderer.send('jp:show-in-folder', filePath),
  getPathForFile: (file) => {
    try {
      return (file && typeof webUtils.getPathForFile === 'function') ? (webUtils.getPathForFile(file) || '') : '';
    } catch {
      return '';
    }
  },
  openStats: () => ipcRenderer.send('jp:open-stats'),
  getStatsCacheInfo: () => ipcRenderer.invoke('jp:stats-cache-info'),
  getStatsEngineInfo: () => ipcRenderer.invoke('jp:stats-engine-info'),
  clearStatsCache: () => ipcRenderer.invoke('jp:stats-cache-clear'),
  openUpload: (siteId, filePath, opts) => ipcRenderer.invoke('jp:open-upload', siteId, filePath, opts),
  getUploadCacheInfo: () => ipcRenderer.invoke('jp:upload-cache-info'),
  clearUploadCache: () => ipcRenderer.invoke('jp:upload-cache-clear'),
  resolvePhotoLocation: (filePath, fileName) => ipcRenderer.invoke('jp:resolve-photo-location', filePath, fileName),
  getHistoryCacheInfo: () => ipcRenderer.invoke('jp:history-cache-info'),
  clearHistoryCache: () => ipcRenderer.invoke('jp:history-cache-clear'),
  getStorageSummary: () => ipcRenderer.invoke('jp:storage-summary'),
  checkForUpdates: (force) => ipcRenderer.invoke('jp:update-check', force === true),
  getUpdateState: () => ipcRenderer.invoke('jp:update-state'),
  onOpenAbout: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.removeAllListeners('jp:open-about');
    ipcRenderer.on('jp:open-about', () => {
      cb();
    });
  },
  onUpdateResult: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.removeAllListeners('jp:update-result');
    ipcRenderer.on('jp:update-result', (_event, payload) => {
      if (payload && typeof payload === 'object') cb(payload);
    });
  },
  onUploadStatus: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.removeAllListeners('jp:upload-status');
    ipcRenderer.on('jp:upload-status', (_event, payload) => {
      cb(payload);
    });
  },
  detectFuselage: (dataUrl) => ipcRenderer.invoke('jp:detect-fuselage', dataUrl),
  detectDust: (origDataUrl, eqDataUrl, sens) => ipcRenderer.invoke('jp:detect-dust', origDataUrl, eqDataUrl, sens),
  detectRegistration: (filePath, dataUrl) => ipcRenderer.invoke('jp:detect-registration', filePath, dataUrl),
  onOpenFile: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.removeAllListeners('jp:open-file');
    ipcRenderer.on('jp:open-file', (_event, payload) => {
      cb(payload);
    });
  }
});
