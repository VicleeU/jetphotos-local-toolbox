'use strict';

/**
 * 检查更新（GitHub Releases API → WorkBuddy 托管清单 → GitHub Pages 清单）
 *
 * 只做「查询版本 + 下载地址 + 更新日志」的归一化，不负责下载安装；
 * 请求全部在主进程发起（Electron net.fetch 会走系统代理），纯网络/纯数据逻辑。
 * 下载线路：如果 WorkBuddy 托管站 dl/ 上已有同名安装包（HEAD 探测 + 大小校验通过），
 * 无论版本信息来自哪条线路，都把托管镜像地址排到 asset.urls[0]；否则保留 GitHub 原链接。
 * 环境变量（用于自测/离线桩）：
 *   JP_UPDATE_ENDPOINT          覆盖 GitHub API 地址
 *   JP_UPDATE_WB_ENDPOINT       覆盖 WorkBuddy 清单地址
 *   JP_UPDATE_PAGES_ENDPOINT    覆盖 GitHub Pages 清单地址
 *   JP_UPDATE_TIMEOUT_MS        单次请求超时（毫秒）
 *   JP_UPDATE_ALLOW_INSECURE=1  允许清单里出现本机 http 地址（仅测试用）
 */

const fs = require('fs');
const path = require('path');

const REPO = 'VicleeU/jetphotos-local-toolbox';
const DEFAULT_GITHUB_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const WORKBUDDY_SHARECODE = 'N4SUKPRBYB';
const WORKBUDDY_HOST = 'jetphotos-toolbox.app.workbuddy.host';
const WORKBUDDY_DL_BASE = `https://${WORKBUDDY_HOST}/dl`;
const DEFAULT_WB_URLS = [
  `https://${WORKBUDDY_HOST}/update/latest.json?sharecode=${WORKBUDDY_SHARECODE}`
];
const DEFAULT_PAGES_URLS = [
  `https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json`
];

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4000;
const MIRROR_PROBE_TIMEOUT_MS = 2500;
const NOTES_MAX_CHARS = 8000;
const CACHE_FILE = 'update-cache.json';

const TRUSTED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
  'vicleeu.github.io',
  'jetphotos-toolbox.app.workbuddy.host'
]);

const PRERELEASE_RE = /-(alpha|beta|rc|pre|nightly|dev|canary)(\.|-|\d|$)/i;

/* ---------- 纯函数 ---------- */

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function isLocalHttpAllowed() {
  return process.env.JP_UPDATE_ALLOW_INSECURE === '1';
}

function isTrustedUrl(url, allowLocal) {
  if (typeof url !== 'string' || !url) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'https:' && TRUSTED_HOSTS.has(host)) return true;
  if ((allowLocal === true || isLocalHttpAllowed()) && (u.protocol === 'https:' || u.protocol === 'http:') && (host === '127.0.0.1' || host === 'localhost')) {
    return true;
  }
  return false;
}

function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^[vV]?\s*(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(raw.trim());
  if (!m) return null;
  return { major: parseInt(m[1], 10), minor: parseInt(m[2], 10), patch: parseInt(m[3], 10) };
}

function compareSemver(a, b) {
  const pa = parseVersion(a) || { major: 0, minor: 0, patch: 0 };
  const pb = parseVersion(b) || { major: 0, minor: 0, patch: 0 };
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

function cleanVersionTag(tag) {
  return String(tag == null ? '' : tag).trim().replace(/^[vV]\s*/, '');
}

function isPrereleaseVersion(v) {
  return PRERELEASE_RE.test(String(v || ''));
}

function truncateNotes(notes) {
  if (typeof notes !== 'string') return '';
  const s = notes.replace(/\r\n?/g, '\n').trim();
  if (s.length <= NOTES_MAX_CHARS) return s;
  return s.slice(0, NOTES_MAX_CHARS) + '\n…';
}

function assetPatternFor(platform, arch) {
  if (platform === 'darwin' && arch === 'arm64') return /-macOS-arm64\.dmg$/i;
  if (platform === 'win32' && (arch === 'x64' || arch === 'x86_64' || arch === 'amd64')) return /-Setup-win-x64\.exe$/i;
  return null;
}

function pickGithubAsset(assets, platform, arch, opts) {
  const re = assetPatternFor(platform, arch);
  if (!re || !Array.isArray(assets)) return null;
  const allowLocal = !!(opts && opts.allowLocal);
  const asset = assets.find((a) => a && typeof a.name === 'string' && re.test(a.name) && typeof a.browser_download_url === 'string');
  if (!asset || !isTrustedUrl(asset.browser_download_url, allowLocal)) return null;
  let sha256 = '';
  if (typeof asset.digest === 'string') {
    const m = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest.trim());
    if (m) sha256 = m[1].toLowerCase();
  }
  const shaAsset = assets.find((a) => a && a.name === asset.name + '.sha256');
  const sha256Url = shaAsset && typeof shaAsset.browser_download_url === 'string' && isTrustedUrl(shaAsset.browser_download_url, allowLocal)
    ? shaAsset.browser_download_url
    : '';
  return {
    name: asset.name,
    urls: [asset.browser_download_url],
    size: Number(asset.size) || 0,
    sha256: sha256 || '',
    sha256Url
  };
}

function normalizeGithubRelease(release, ctx) {
  if (!release || typeof release !== 'object' || typeof release.tag_name !== 'string') {
    throw codeError('bad_response', 'GitHub 响应格式异常');
  }
  if (release.draft === true) throw codeError('bad_response', 'release is draft');
  const latest = cleanVersionTag(release.tag_name);
  if (!parseVersion(latest)) throw codeError('bad_response', '版本号无法解析');
  if (release.prerelease === true || isPrereleaseVersion(latest)) {
    // 稳定通道不推送预发布版本
    return {
      ok: true,
      source: 'github',
      current: ctx.current,
      latest: ctx.current,
      hasUpdate: false,
      releaseUrl: '',
      releasedAt: typeof release.published_at === 'string' ? release.published_at : '',
      notes: '',
      asset: null
    };
  }
  const hasUpdate = compareSemver(latest, ctx.current) > 0;
  const asset = pickGithubAsset(release.assets, ctx.platform, ctx.arch, { allowLocal: ctx.allowLocal });
  if (hasUpdate && !asset) throw codeError('no_asset', '新版本没有当前平台的安装包');
  let releaseUrl = '';
  if (typeof release.html_url === 'string' && /^https:\/\/github\.com\//i.test(release.html_url)) releaseUrl = release.html_url;
  return {
    ok: true,
    source: 'github',
    current: ctx.current,
    latest,
    hasUpdate,
    releaseUrl: releaseUrl || `https://github.com/${REPO}/releases/tag/v${latest}`,
    releasedAt: typeof release.published_at === 'string' ? release.published_at : '',
    notes: truncateNotes(release.body),
    asset: asset || null
  };
}

function manifestAssetKey(platform, arch) {
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac';
  if (platform === 'win32') return 'win-x64';
  return '';
}

function normalizeManifest(json, source, ctx) {
  if (!json || typeof json !== 'object') throw codeError('bad_response', '清单格式异常');
  const latest = cleanVersionTag(json.version || json.tag || '');
  if (!parseVersion(latest)) throw codeError('bad_response', '清单版本号无法解析');
  if (json.prerelease === true || isPrereleaseVersion(latest)) {
    return {
      ok: true, source, current: ctx.current, latest: ctx.current, hasUpdate: false,
      releaseUrl: '', releasedAt: '', notes: '', asset: null
    };
  }
  const hasUpdate = compareSemver(latest, ctx.current) > 0;
  const key = manifestAssetKey(ctx.platform, ctx.arch);
  const assets = json.assets && typeof json.assets === 'object' ? json.assets : {};
  const raw = assets[key] || null;
  let asset = null;
  if (raw && typeof raw === 'object') {
    const list = Array.isArray(raw.urls) ? raw.urls : (typeof raw.url === 'string' ? [raw.url] : []);
    const urls = list.filter((u) => isTrustedUrl(u, ctx.allowLocal));
    if (urls.length) {
      let name = typeof raw.name === 'string' && raw.name ? raw.name : '';
      if (!name) {
        try { name = path.basename(new URL(urls[0]).pathname); } catch { name = ''; }
      }
      const sha = typeof raw.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256.trim()) ? raw.sha256.trim().toLowerCase() : '';
      const shaUrl = typeof raw.sha256Url === 'string' && isTrustedUrl(raw.sha256Url, ctx.allowLocal) ? raw.sha256Url : '';
      asset = { name, urls, size: Number(raw.size) || 0, sha256: sha, sha256Url: shaUrl };
    }
  }
  if (hasUpdate && !asset) throw codeError('no_asset', '更新清单没有当前平台的安装包');
  let releaseUrl = '';
  if (typeof json.releaseUrl === 'string' && /^https:\/\/github\.com\//i.test(json.releaseUrl)) releaseUrl = json.releaseUrl;
  const notesRaw = json.notes != null ? json.notes : (json.changelog != null ? json.changelog : '');
  return {
    ok: true,
    source,
    current: ctx.current,
    latest,
    hasUpdate,
    releaseUrl: releaseUrl || `https://github.com/${REPO}/releases/tag/v${latest}`,
    releasedAt: typeof json.releasedAt === 'string' ? json.releasedAt : '',
    notes: truncateNotes(notesRaw),
    asset: asset || null
  };
}

/* ---------- WorkBuddy 托管镜像优先 ---------- */

function isWorkbuddyHostUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === WORKBUDDY_HOST;
  } catch {
    return false;
  }
}

function workbuddyMirrorUrl(assetName) {
  if (typeof assetName !== 'string' || !assetName) return '';
  // 只接受纯文件名：避免把路径 / 查询串拼进镜像地址
  if (/[\\/?#\s]/.test(assetName) || assetName === '.' || assetName === '..') return '';
  return `${WORKBUDDY_DL_BASE}/${encodeURIComponent(assetName)}?sharecode=${WORKBUDDY_SHARECODE}`;
}

async function probeWorkbuddyMirror(url, opts = {}) {
  const f = opts.fetchImpl || getDefaultFetch();
  if (!f) return false;
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : MIRROR_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* ignore */ }
  }, timeout);
  try {
    const res = await f(url, {
      method: 'HEAD',
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': opts.userAgent || 'JP-Local-Toolbox',
        'Cache-Control': 'no-cache'
      }
    });
    if (!res || res.ok !== true) return false;
    let len = 0;
    try {
      if (res.headers && typeof res.headers.get === 'function') len = Number(res.headers.get('content-length'));
    } catch { len = 0; }
    // 托管的文件可能还是旧版 / 被截断：大小对不上就不要优先
    const expectSize = Number(opts.expectSize) || 0;
    if (expectSize > 0 && Number.isFinite(len) && len > 0 && len !== expectSize) return false;
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GitHub Release 为默认来源时，asset.urls 只有 GitHub 直链。
 * 若 WorkBuddy 托管站 dl/ 上存在同名且大小一致的安装包，则把它排到第一位；
 * 探测失败（404 / 超时 / 大小不符）保持原链接，不影响检查更新结果。
 */
async function preferWorkbuddyMirror(result, ctx, netOpts = {}) {
  if (!result || result.ok !== true || !result.hasUpdate || !result.asset) return result;
  const asset = result.asset;
  const urls = Array.isArray(asset.urls) ? asset.urls.slice() : [];
  if (!urls.length || isWorkbuddyHostUrl(urls[0])) return result;
  const mirror = workbuddyMirrorUrl(asset.name);
  if (!mirror || !isTrustedUrl(mirror, ctx.allowLocal)) return result;
  const timeout = Math.min(Number(netOpts.timeout) || DEFAULT_TIMEOUT_MS, MIRROR_PROBE_TIMEOUT_MS);
  const live = await probeWorkbuddyMirror(mirror, {
    fetchImpl: netOpts.fetchImpl,
    userAgent: netOpts.userAgent,
    timeout,
    expectSize: asset.size
  });
  if (!live) return result;
  return Object.assign({}, result, {
    asset: Object.assign({}, asset, {
      urls: [mirror].concat(urls.filter((u) => u !== mirror)),
      downloadHost: 'workbuddy'
    })
  });
}

/* ---------- 缓存 ---------- */

function cachePath(userDataDir) {
  return path.join(userDataDir, CACHE_FILE);
}

function readCache(userDataDir) {
  if (!userDataDir) return null;
  try {
    const raw = fs.readFileSync(cachePath(userDataDir), 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || data.ok !== true || typeof data.checkedAt !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

function writeCache(userDataDir, payload) {
  if (!userDataDir) return;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(cachePath(userDataDir), JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    /* 缓存写失败不影响检查结果 */
  }
}

/* ---------- 网络 ---------- */

function getDefaultFetch() {
  try {
    // eslint-disable-next-line global-require
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return (url, init) => electron.net.fetch(url, init);
    }
  } catch {
    /* 非 Electron 环境（单测）使用全局 fetch */
  }
  if (typeof globalThis.fetch === 'function') return (url, init) => globalThis.fetch(url, init);
  return null;
}

function envUrls(name, defaults) {
  const v = process.env[name];
  if (typeof v === 'string' && v.trim()) {
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return defaults;
}

function githubApiUrl() {
  return process.env.JP_UPDATE_ENDPOINT || DEFAULT_GITHUB_URL;
}

function wbManifestUrls() {
  return envUrls('JP_UPDATE_WB_ENDPOINT', DEFAULT_WB_URLS);
}

function pagesManifestUrls() {
  return envUrls('JP_UPDATE_PAGES_ENDPOINT', DEFAULT_PAGES_URLS);
}

function timeoutMs() {
  const n = Number(process.env.JP_UPDATE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

async function fetchJson(url, { timeout, fetchImpl, userAgent }) {
  const f = fetchImpl || getDefaultFetch();
  if (!f) throw codeError('network', '没有可用的网络实现');
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* ignore */ }
  }, timeout);
  const isApi = /^https?:\/\/api\.github\.com\//i.test(url) || process.env.JP_UPDATE_ENDPOINT === url;
  const headers = {
    'User-Agent': userAgent || 'JP-Local-Toolbox',
    'Cache-Control': 'no-cache',
    Accept: 'application/json'
  };
  if (isApi) {
    headers.Accept = 'application/vnd.github+json';
    headers['X-GitHub-Api-Version'] = '2022-11-28';
  }
  try {
    const res = await f(url, { method: 'GET', signal: controller.signal, redirect: 'follow', headers });
    if (!res || typeof res.ok !== 'boolean') throw codeError('bad_response', 'empty response');
    if (!res.ok) {
      const err = codeError('http_' + res.status, `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    let text = '';
    try {
      text = await res.text();
    } catch (err) {
      if (controller.signal.aborted) throw codeError('timeout', 'timeout');
      throw codeError('network', String(err && err.message || err));
    }
    try {
      return JSON.parse(text);
    } catch {
      throw codeError('bad_response', 'invalid json');
    }
  } catch (err) {
    if (err && err.code) throw err;
    if (controller.signal.aborted || (err && (err.name === 'AbortError' || err.name === 'TimeoutError'))) {
      throw codeError('timeout', 'timeout');
    }
    const msg = String(err && err.message || err || '');
    if (/abort|timeout|timed out/i.test(msg)) throw codeError('timeout', 'timeout');
    throw codeError('network', msg);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 对外接口 ---------- */

async function checkForUpdate(opts = {}) {
  const current = cleanVersionTag(opts.currentVersion || '0.0.0') || '0.0.0';
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const userDataDir = opts.userDataDir || '';
  const force = opts.force === true;
  const fetchImpl = opts.fetchImpl || null;
  const allowLocal = opts.allowLocal === true;
  const ctx = { current, platform, arch, allowLocal };
  const t = timeoutMs();
  const userAgent = `JP-Local-Toolbox/${current}`;

  if (!force && userDataDir) {
    const cached = readCache(userDataDir);
    if (cached && cached.checkedAt) {
      const age = Date.now() - Date.parse(cached.checkedAt);
      if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS) {
        return Object.assign({}, cached, { fromCache: true });
      }
    }
  }

  const attempts = [];
  const steps = [];
  steps.push({
    source: 'github',
    run: async () => normalizeGithubRelease(await fetchJson(githubApiUrl(), { timeout: t, fetchImpl, userAgent }), ctx)
  });
  for (const url of wbManifestUrls()) {
    steps.push({
      source: 'workbuddy',
      run: async () => normalizeManifest(await fetchJson(url, { timeout: t, fetchImpl, userAgent }), 'workbuddy', ctx)
    });
  }
  for (const url of pagesManifestUrls()) {
    steps.push({
      source: 'gpages',
      run: async () => normalizeManifest(await fetchJson(url, { timeout: t, fetchImpl, userAgent }), 'gpages', ctx)
    });
  }

  for (const step of steps) {
    try {
      let result = await step.run();
      result = await preferWorkbuddyMirror(result, ctx, { timeout: t, fetchImpl, userAgent });
      result.checkedAt = new Date().toISOString();
      if (userDataDir) writeCache(userDataDir, result);
      return result;
    } catch (err) {
      attempts.push({ source: step.source, error: (err && err.code) || 'network' });
    }
  }

  // 全部线路失败：如果存在旧缓存（即便过期），不用它冒充成功结果，直接上报失败
  const firstError = attempts.length ? attempts[0].error : 'network';
  return {
    ok: false,
    source: '',
    current,
    latest: '',
    hasUpdate: false,
    releaseUrl: '',
    releasedAt: '',
    notes: '',
    asset: null,
    error: firstError,
    attempts,
    checkedAt: new Date().toISOString()
  };
}

function getUpdateState(opts = {}) {
  const current = cleanVersionTag(opts.currentVersion || '0.0.0') || '0.0.0';
  const userDataDir = opts.userDataDir || '';
  const cached = readCache(userDataDir);
  if (!cached) {
    return { ok: false, checkedAt: null, fromCache: true, current, hasUpdate: false, error: 'no_cache' };
  }
  return Object.assign({}, cached, { fromCache: true });
}

module.exports = {
  checkForUpdate,
  getUpdateState,
  // 纯函数（单测用）
  parseVersion,
  compareSemver,
  isPrereleaseVersion,
  isTrustedUrl,
  truncateNotes,
  pickGithubAsset,
  normalizeGithubRelease,
  normalizeManifest,
  manifestAssetKey,
  isWorkbuddyHostUrl,
  workbuddyMirrorUrl,
  probeWorkbuddyMirror,
  preferWorkbuddyMirror,
  CACHE_TTL_MS
};
