'use strict';

/**
 * JP 统计台 · 完全独立的 Electron 子模块
 * ------------------------------------------------------------
 * 与「图片试车台」彻底解耦：
 *  - 独立窗口（BrowserWindow）与生命周期，关闭互不影响
 *  - 独立持久化会话分区（persist:jp-stats）+ 本地完整离线快照（jp-stats-snapshots/）
 *  - 有本地缓存时停在瑞士航电过渡页，用户可自由选择「加载已缓存页面（纯离线秒开）」或「继续在线连接」
 *  - 保持 Chromium 原生引擎能力（不注入 preload、默认不改动系统代理栈），但对外呈现为
 *    同版本 Microsoft Edge 的浏览器指纹（UA / UA-CH / 语言经 CDP 原生覆盖，HTTP 头由
 *    会话级钩子补齐），避免 Cloudflare 识别出 Electron 内置浏览器而反复风控
 *  - 内置版默认采用 FR24 主题；FR24 实时航班查询采用按需显隐的隐藏伴侣窗口
 */

const { app, BrowserWindow, safeStorage, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const jpAdBlock = require('../jp-adblock');

const STATS_PARTITION = 'persist:jp-stats';
const STATS_ORIGIN_URL = 'https://www.jetphotos.com/';
const STATS_WINDOW_TITLE = 'JP 统计台';
const SESSION_COOKIE_TTL_SEC = 30 * 24 * 60 * 60; // 30 天持久有效期

const STATS_AUTH_SITES = {
  jetphotos: {
    id: 'jetphotos',
    label: 'JetPhotos',
    hostRe: /(^|\.)jetphotos\.com$/i
  },
  flightradar24: {
    id: 'flightradar24',
    label: 'Flightradar24',
    hostRe: /(^|\.)flightradar24\.com$/i
  }
};

/* ---------- 内置浏览器指纹归一化（Chromium 引擎 → 同源 Microsoft Edge 指纹） ----------
 * 与 jp-upload 模块保持同一套策略：
 *   1) CDP Emulation.setUserAgentOverride 原生覆盖 navigator.userAgent / userAgentData /
 *      navigator.languages（不是页面内 JS 猴补丁，无痕、不会被 toString 检出）；
 *   2) 会话级 onBeforeSendHeaders 补齐 sec-ch-ua / sec-ch-ua-mobile / sec-ch-ua-platform
 *      并按真实浏览器顺序重排导航请求头。
 * 统计台与 FR24 伴侣窗口共用 persist:jp-stats 分区，因此同一个会话级钩子即可覆盖两者。
 */
const CHROME_VERSION = String(process.versions.chrome || '156.0.0.0'); // Electron 45 → 156.0.8078.129
const CHROMIUM_MAJOR = CHROME_VERSION.split('.')[0] || '156';
const EDGE_MAJOR = CHROMIUM_MAJOR;
const EDGE_BUILD_BY_MAJOR = { 134: '134.0.3124.72', 156: '156.0.0.0' };
const EDGE_FULL_VERSION = EDGE_BUILD_BY_MAJOR[EDGE_MAJOR] || (EDGE_MAJOR + '.0.0.0');
const IS_WIN = process.platform === 'win32';
const EDGE_UA = IS_WIN
  ? ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROMIUM_MAJOR + '.0.0.0 Safari/537.36 Edg/' + EDGE_MAJOR + '.0.0.0')
  : ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROMIUM_MAJOR + '.0.0.0 Safari/537.36 Edg/' + EDGE_MAJOR + '.0.0.0');
const EDGE_CH_PLATFORM = IS_WIN ? '"Windows"' : '"macOS"';
const EDGE_META_PLATFORM = IS_WIN ? 'Windows' : 'macOS';
const EDGE_NAV_PLATFORM = IS_WIN ? 'Win32' : 'MacIntel';
const EDGE_SEC_CH_UA = '"Chromium";v="' + CHROMIUM_MAJOR + '", "Not:A-Brand";v="24", "Microsoft Edge";v="' + EDGE_MAJOR + '"';
const EDGE_ACCEPT_LANGS = ['zh-Hans-CN', 'zh-CN', 'zh', 'en', 'en-GB', 'en-US'];
const EDGE_UA_BRANDS = [
  { brand: 'Chromium', version: CHROMIUM_MAJOR },
  { brand: 'Not:A-Brand', version: '24' },
  { brand: 'Microsoft Edge', version: EDGE_MAJOR }
];
const EDGE_UA_FULL_VERSIONS = [
  { brand: 'Chromium', version: CHROME_VERSION },
  { brand: 'Not:A-Brand', version: '24.0.0.0' },
  { brand: 'Microsoft Edge', version: EDGE_FULL_VERSION }
];
const NAV_HEADER_ORDER = [
  'upgrade-insecure-requests', 'user-agent', 'accept',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest',
  'accept-encoding', 'accept-language', 'priority'
];
const CH_HEADER_SKIP = new Set([
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
  'sec-ch-ua-full-version', 'sec-ch-ua-full-version-list', 'sec-ch-ua-arch',
  'sec-ch-ua-bitness', 'sec-ch-ua-model', 'sec-ch-ua-platform-version',
  'sec-ch-ua-wow64', 'sec-ch-ua-form-factors'
]);

let statsHeaderHookInstalled = false;

function installStatsHeaderHook(ses) {
  if (statsHeaderHookInstalled) return;
  statsHeaderHookInstalled = true;
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    try {
      if (!/^https?:\/\//i.test(details.url || '')) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      const orig = {};
      const src = details.requestHeaders || {};
      for (const k of Object.keys(src)) orig[k.toLowerCase()] = src[k];
      const out = {
        'sec-ch-ua': EDGE_SEC_CH_UA,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': EDGE_CH_PLATFORM
      };
      for (const k of NAV_HEADER_ORDER) {
        if (k === 'user-agent') out[k] = EDGE_UA;
        else if (orig[k] !== undefined) out[k] = orig[k];
      }
      for (const k of Object.keys(orig)) {
        if (!(k in out) && !CH_HEADER_SKIP.has(k)) out[k] = orig[k];
      }
      callback({ requestHeaders: out });
    } catch {
      callback({ requestHeaders: details.requestHeaders });
    }
  });
}

function buildEdgeUaMetadata() {
  let platformVersion = '';
  try { platformVersion = String(process.getSystemVersion() || '').split(' ')[0] || ''; } catch {}
  const architecture = process.arch === 'arm64' ? 'arm' : (process.arch === 'x64' ? 'x86' : String(process.arch || ''));
  return {
    brands: EDGE_UA_BRANDS,
    fullVersionList: EDGE_UA_FULL_VERSIONS,
    fullVersion: EDGE_FULL_VERSION,
    platform: EDGE_META_PLATFORM,
    platformVersion: platformVersion,
    architecture: architecture,
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false
  };
}

/**
 * 给窗口套上 Edge 品牌指纹（保持调试器常驻以维持覆盖；页面导航后覆盖依然生效）。
 * bootstrap=true 用于刚创建的空窗口：先载入 about:blank 让 CDP 目标就绪，再覆盖。
 */
async function applyEdgeProfile(win, opts) {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return false;
  const options = opts || {};
  if (options.bootstrap) {
    try { await win.loadURL('about:blank'); } catch {}
    if (win.isDestroyed() || wc.isDestroyed()) return false;
  }
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: EDGE_UA,
      acceptLanguage: EDGE_ACCEPT_LANGS.join(','),
      platform: EDGE_NAV_PLATFORM,
      userAgentMetadata: buildEdgeUaMetadata()
    });
    if (options.bootstrap) {
      try { wc.navigationHistory.clear(); } catch {}
    }
    return true;
  } catch {
    return false;
  }
}

function watchEdgeProfile(win) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  wc.debugger.on('detach', () => {
    if (win.isDestroyed() || wc.isDestroyed()) return;
    setTimeout(() => {
      if (win.isDestroyed() || wc.isDestroyed()) return;
      applyEdgeProfile(win).catch(() => {});
    }, 400);
  });
}

let statsWindow = null;
let fr24Window = null;
let cachedEngineCode = null;
let cachedDashHtml = null;
let prefsCache = null;
const modeListeners = new Set();

function getPrefsPath() {
  return path.join(app.getPath('userData'), 'jp-stats-prefs.json');
}

function getCredsPath() {
  return path.join(app.getPath('userData'), 'jp-stats-creds.json');
}

function getPartitionDir() {
  return path.join(app.getPath('userData'), 'Partitions', 'jp-stats');
}

/* ---------- 第一重：统计台会话 Cookie 自动转持久（JetPhotos & FR24）+ 退出强刷盘 ---------- */
let statsCookieHookInstalled = false;
const promotingStatsCookies = new Set();

/* ---------- Cookie 治理：白名单持久化 + 垃圾清理 + 请求头预算 ---------- */
const STATS_COOKIE_BUDGET_BYTES = 6144;      // 正常预算（nginx 默认 8KB，给其他请求头留 2KB）
const STATS_COOKIE_HARD_LIMIT_BYTES = 7680;   // 极端兜底硬上限
// 仅这些 Cookie 允许把 session Cookie 续期为 30 天持久；其余 session Cookie 交还 Chromium 自然回收
const STATS_PERSIST_COOKIE_RE = /^(?:JPSESSID|cf_clearance|__cf_bm)$/i;
// 广告 / 测试 / 追踪类 Cookie：出现即删，不区分 session 或持久
const STATS_JUNK_COOKIE_RE = /^(?:_gd\d+_33acrossId|_33across\w*|cw-test\S*|cookietest|test_cookie|_evidon\w*|_ga(?:_\w+)?|_gid|_gcl_au|_fbp|__cfduid)$/i;

function isJetphotosCookieHost(domain) {
  const h = String(domain || '').replace(/^\./, '').toLowerCase();
  return h === 'jetphotos.com' || h.endsWith('.jetphotos.com');
}

function statsCookieUrl(cookie) {
  const host = String(cookie.domain || '').replace(/^\./, '');
  const proto = cookie.secure ? 'https://' : 'http://';
  return proto + host + (cookie.path || '/');
}

function statsCookieBytes(cookie) {
  return Buffer.byteLength(String(cookie.name || '') + '=' + String(cookie.value || '') + '; ', 'utf8');
}

function shouldPersistStatsCookie(cookie) {
  return !!(cookie && cookie.session && isJetphotosCookieHost(cookie.domain) &&
    !STATS_JUNK_COOKIE_RE.test(cookie.name) && STATS_PERSIST_COOKIE_RE.test(cookie.name));
}

function resolveStatsAuthSite(hostname) {
  const host = String(hostname || '').replace(/^\./, '').toLowerCase();
  if (!host) return null;
  for (const id of Object.keys(STATS_AUTH_SITES)) {
    if (STATS_AUTH_SITES[id].hostRe.test(host)) return STATS_AUTH_SITES[id];
  }
  return null;
}

function isStatsCookieHost(domain) {
  return !!resolveStatsAuthSite(domain);
}

async function promoteStatsSessionCookie(ses, cookie) {
  if (!ses || !cookie || !cookie.session) return false;
  if (!isJetphotosCookieHost(cookie.domain)) return false;
  if (!shouldPersistStatsCookie(cookie)) return false;   // 双重保险：调用方已过滤
  const key = `${cookie.domain}|${cookie.path || '/'}|${cookie.name}`;
  if (promotingStatsCookies.has(key)) return false;
  promotingStatsCookies.add(key);
  try {
    const cleanHost = String(cookie.domain || '').replace(/^\./, '');
    const cookiePath = cookie.path || '/';
    const url = (cookie.secure ? 'https://' : 'http://') + cleanHost + cookiePath;
    const details = {
      url,
      name: cookie.name,
      value: cookie.value,
      path: cookiePath,
      secure: !!cookie.secure,
      httpOnly: !!cookie.httpOnly,
      expirationDate: Math.floor(Date.now() / 1000) + SESSION_COOKIE_TTL_SEC
    };
    if (cookie.domain && cookie.domain.startsWith('.') && !String(cookie.name || '').startsWith('__Host-')) {
      details.domain = cookie.domain;
    }
    if (cookie.sameSite && cookie.sameSite !== 'unspecified') {
      details.sameSite = cookie.sameSite;
    }
    await ses.cookies.set(details);
    return true;
  } catch {
    return false;
  } finally {
    setTimeout(() => promotingStatsCookies.delete(key), 600);
  }
}

let statsSanitizeChain = Promise.resolve();

/**
 * 清理统计台 JetPhotos Cookie：
 *  1) 无条件删除垃圾名单；
 *  2) 剩余总量超过预算时，按「非白名单优先 → 体积降序」驱逐；
 *  3) 仍超硬上限时，连白名单一起清（用户需要重新登录，但避免永久 400）。
 * 串行化调用，避免并发 remove/set 互相踩踏。
 */
function sanitizeStatsCookies(ses, opts) {
  if (!ses) return Promise.resolve({ removed: 0, bytes: 0 });
  const budget = (opts && typeof opts.budget === 'number') ? opts.budget : STATS_COOKIE_BUDGET_BYTES;
  const task = async () => {
    let removed = 0;
    // 1) 垃圾名单：全域扫描（jetphotos 域）
    const all = await ses.cookies.get({});
    for (const c of all) {
      if (isJetphotosCookieHost(c.domain) && STATS_JUNK_COOKIE_RE.test(c.name)) {
        try { await ses.cookies.remove(statsCookieUrl(c), c.name); removed++; } catch {}
      }
    }
    // 2) 重新计量
    const live = (await ses.cookies.get({}))
      .filter(c => isJetphotosCookieHost(c.domain) && !STATS_JUNK_COOKIE_RE.test(c.name));
    let total = live.reduce((s, c) => s + statsCookieBytes(c), 0);
    // 3) 超预算 → 非白名单优先、体积大的先驱逐
    if (total > budget) {
      const ranked = live.slice().sort((a, b) => {
        const pa = STATS_PERSIST_COOKIE_RE.test(a.name) ? 1 : 0;
        const pb = STATS_PERSIST_COOKIE_RE.test(b.name) ? 1 : 0;
        return (pa - pb) || (statsCookieBytes(b) - statsCookieBytes(a));
      });
      for (const c of ranked) {
        if (total <= budget) break;
        if (STATS_PERSIST_COOKIE_RE.test(c.name)) continue;
        try {
          await ses.cookies.remove(statsCookieUrl(c), c.name);
          removed++; total -= statsCookieBytes(c);
        } catch {}
      }
    }
    // 4) 极端兜底：白名单自身把头上限撑爆（极少见）
    if (total > STATS_COOKIE_HARD_LIMIT_BYTES) {
      for (const c of live) {
        if (!STATS_PERSIST_COOKIE_RE.test(c.name)) continue;
        try {
          await ses.cookies.remove(statsCookieUrl(c), c.name);
          removed++; total -= statsCookieBytes(c);
        } catch {}
      }
    }
    if (removed) {
      try { await ses.cookies.flushStore(); } catch {}
      console.warn('[jp-stats][cookie-guard] cleaned', removed, 'restBytes=', total);
    }
    return { removed, bytes: total };
  };
  statsSanitizeChain = statsSanitizeChain.then(task, task);
  return statsSanitizeChain;
}

function installStatsCookiePersistence(ses) {
  if (statsCookieHookInstalled || !ses) return;
  statsCookieHookInstalled = true;
  let sweepTimer = null;
  const scheduleSweep = () => {
    if (sweepTimer) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      sanitizeStatsCookies(ses).catch(() => {});
    }, 600);
  };
  ses.cookies.on('changed', (_event, cookie, _cause, removed) => {
    if (removed || !cookie) return;
    // 垃圾 Cookie 写入即删（不等防抖，避免被同一批请求带出去）
    if (isJetphotosCookieHost(cookie.domain) && STATS_JUNK_COOKIE_RE.test(cookie.name)) {
      ses.cookies.remove(statsCookieUrl(cookie), cookie.name).catch(() => {});
      return;
    }
    // 只有白名单 session Cookie 才续期
    if (shouldPersistStatsCookie(cookie)) {
      promoteStatsSessionCookie(ses, cookie).catch(() => {});
    }
    // 其它未知 Cookie 累积也可能顶破预算 → 防抖巡检
    scheduleSweep();
  });
  scheduleSweep(); // 启动时先做一次存量体检
}

async function persistAllStatsCookies() {
  try {
    const ses = session.fromPartition(STATS_PARTITION);
    const all = await ses.cookies.get({});
    for (const c of all) {
      if (shouldPersistStatsCookie(c)) await promoteStatsSessionCookie(ses, c);
    }
    await sanitizeStatsCookies(ses);
    await ses.cookies.flushStore();
    ses.flushStorageData();
  } catch {
    // ignore
  }
}

async function clearStatsCookies() {
  const ses = session.fromPartition(STATS_PARTITION);
  const all = await ses.cookies.get({});
  for (const c of all) {
    if (isJetphotosCookieHost(c.domain)) {
      try { await ses.cookies.remove(statsCookieUrl(c), c.name); } catch {}
    }
  }
  await ses.cookies.flushStore();
  const res = await sanitizeStatsCookies(ses);
  return res;
}

/* ---------- 第二重：macOS 钥匙串（safeStorage）加密凭据保存与自动填充 ---------- */
function maskUsername(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  const at = s.indexOf('@');
  if (at > 0) {
    const local = s.slice(0, at);
    const dom = s.slice(at);
    return (local.length <= 2 ? local[0] + '*' : local.slice(0, 2) + '***') + dom;
  }
  if (s.length <= 2) return s[0] + '*';
  if (s.length <= 4) return s.slice(0, 1) + '**' + s.slice(-1);
  return s.slice(0, 2) + '***' + s.slice(-2);
}

function readCredsFile() {
  try {
    const raw = fs.readFileSync(getCredsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.v === 1 && parsed.sites && typeof parsed.sites === 'object') {
      return parsed;
    }
  } catch {}
  return { v: 1, sites: {} };
}

function writeCredsFile(doc) {
  try {
    const target = getCredsPath();
    fs.writeFileSync(target, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(target, 0o600); } catch {}
    return true;
  } catch {
    return false;
  }
}

function saveCredential(siteId, user, pass) {
  if (!siteId || !STATS_AUTH_SITES[siteId]) return false;
  const cleanUser = String(user || '').trim();
  const cleanPass = String(pass || '');
  if (!cleanUser || !cleanPass) return false;
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
  try {
    const encrypted = safeStorage.encryptString(JSON.stringify({ user: cleanUser, pass: cleanPass }));
    const doc = readCredsFile();
    doc.sites[siteId] = {
      cipher: encrypted.toString('base64'),
      maskedUser: maskUsername(cleanUser),
      updatedAt: new Date().toISOString()
    };
    return writeCredsFile(doc);
  } catch {
    return false;
  }
}

function loadCredential(siteId) {
  if (!siteId || !STATS_AUTH_SITES[siteId]) return null;
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) return null;
  const doc = readCredsFile();
  const slot = doc.sites && doc.sites[siteId];
  if (!slot || typeof slot.cipher !== 'string' || !slot.cipher) return null;
  try {
    const plain = safeStorage.decryptString(Buffer.from(slot.cipher, 'base64'));
    const obj = JSON.parse(plain);
    if (obj && typeof obj.user === 'string' && typeof obj.pass === 'string' && obj.user && obj.pass) {
      return { user: obj.user, pass: obj.pass, maskedUser: slot.maskedUser || maskUsername(obj.user) };
    }
  } catch {
    // 签名变动导致旧凭据不可解密时静默返回 null
  }
  return null;
}

function listSavedAccounts() {
  const doc = readCredsFile();
  const out = [];
  for (const id of Object.keys(STATS_AUTH_SITES)) {
    const slot = doc.sites && doc.sites[id];
    if (slot && slot.cipher) {
      out.push({
        siteId: id,
        label: STATS_AUTH_SITES[id].label,
        maskedUser: slot.maskedUser || '已保存',
        updatedAt: slot.updatedAt || ''
      });
    }
  }
  return out;
}

function clearCredentials() {
  try { fs.rmSync(getCredsPath(), { force: true }); } catch {}
}

const STATS_LOGIN_PROBE_SCRIPT = `(function(){
  try {
    var href = String(location.href || '');
    var title = String(document.title || '');
    var text = document.body ? String(document.body.innerText || '').slice(0, 1800) : '';
    var isChallenge = (
      /just a moment|attention required|checking your browser|verify you are human|正在进行安全验证|正在验证您是否是真人/i.test(title + '\\n' + text) ||
      !!document.querySelector('#challenge-form, #challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')
    );
    if (isChallenge) return { url: href, isChallenge: true };

    var pwds = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
    var pwd = pwds.find(function(el){ var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || null;
    var pending = null;
    if (pwd) {
      var form = pwd.form || pwd.closest('form') || document;
      function findUser(){
        var cands = Array.prototype.slice.call(form.querySelectorAll('input[type="email"], input[type="text"], input:not([type])'));
        var best = null;
        for (var i = 0; i < cands.length; i++) {
          var el = cands[i];
          if (el === pwd || el.disabled || el.readOnly) continue;
          var r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          var sig = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' + (el.autocomplete || '')).toLowerCase();
          if (/captcha|search|query|code|otp|2fa/.test(sig)) continue;
          best = el;
          if (/user|mail|login|account|name/.test(sig) || el.type === 'email') break;
        }
        return best;
      }
      function snap(){
        var uEl = findUser();
        if (!uEl || !pwd) return null;
        var u = String(uEl.value || '').trim();
        var p = String(pwd.value || '');
        if (u && p) window.__jpStatsPendingCred = { user: u, pass: p };
        return window.__jpStatsPendingCred || null;
      }
      if (!window.__jpStatsCredArmed) {
        window.__jpStatsCredArmed = true;
        document.addEventListener('input', snap, true);
        document.addEventListener('change', snap, true);
        document.addEventListener('submit', snap, true);
      }
      pending = snap();
    }
    var links = Array.prototype.slice.call(document.querySelectorAll('a[href], button'));
    var hasLogout = links.some(function(el){
      var h = String((el.getAttribute && el.getAttribute('href')) || '').toLowerCase();
      var t = String(el.textContent || '').trim().toLowerCase();
      return /logout|signout|sign-out|log-out/.test(h) || /\\b(log\\s*out|sign\\s*out)\\b/.test(t);
    });
    return {
      url: href,
      isChallenge: false,
      hasLoginForm: !!pwd,
      hasLogout: hasLogout,
      pending: pending
    };
  } catch (e) {
    return null;
  }
})()`;

function buildStatsAutofillScript(user, pass) {
  return `(function(U, P){
    try {
      var pwds = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
      var pwd = pwds.find(function(el){ var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || null;
      if (!pwd) return { filled: false };
      var form = pwd.form || pwd.closest('form') || document;
      var cands = Array.prototype.slice.call(form.querySelectorAll('input[type="email"], input[type="text"], input:not([type])'));
      var user = null;
      for (var i = 0; i < cands.length; i++) {
        var el = cands[i];
        if (el === pwd || el.disabled || el.readOnly) continue;
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        var sig = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' + (el.autocomplete || '')).toLowerCase();
        if (/captcha|search|query|code|otp|2fa/.test(sig)) continue;
        user = el;
        if (/user|mail|login|account|name/.test(sig) || el.type === 'email') break;
      }
      if (!user) return { filled: false };
      var nativeSet = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      function fillInput(el, val){
        if (nativeSet) nativeSet.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (!user.value) fillInput(user, U);
      if (!pwd.value) fillInput(pwd, P);
      var cbs = Array.prototype.slice.call(form.querySelectorAll('input[type="checkbox"]'));
      for (var j = 0; j < cbs.length; j++) {
        var cb = cbs[j];
        var lbl = (cb.id && document.querySelector('label[for="' + cb.id + '"]')) || cb.closest('label');
        var sig2 = ((cb.name || '') + ' ' + (cb.id || '') + ' ' + (lbl ? lbl.textContent : '')).toLowerCase();
        if (/remember|keep|stay|persist|auto/.test(sig2)) {
          if (!cb.checked) {
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
          }
          break;
        }
      }
      window.__jpStatsPendingCred = { user: U, pass: P };
      return { filled: true };
    } catch (e) {
      return { filled: false };
    }
  })(${JSON.stringify(user)}, ${JSON.stringify(pass)})`;
}

function attachStatsLoginAssist(win) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  const st = { sawLoginSite: '', autofilledKey: '', pendingCred: null, busy: false, timer: null };

  const tick = async () => {
    if (!win || win.isDestroyed() || wc.isDestroyed() || st.busy) return;
    const curUrl = wc.getURL() || '';
    if (!/^https?:\/\//i.test(curUrl)) return;
    let site = null;
    let urlKey = '';
    try {
      const u = new URL(curUrl);
      site = resolveStatsAuthSite(u.hostname);
      urlKey = (u.origin + u.pathname).replace(/\/+$/, '').toLowerCase();
    } catch {
      return;
    }
    if (!site) return;

    st.busy = true;
    try {
      const info = await wc.executeJavaScript(STATS_LOGIN_PROBE_SCRIPT, false).catch(() => null);
      if (!info || info.isChallenge) return;

      if (info.hasLoginForm) {
        st.sawLoginSite = site.id;
        if (st.autofilledKey !== urlKey) {
          st.autofilledKey = urlKey;
          const saved = loadCredential(site.id);
          if (saved && saved.user && saved.pass) {
            await wc.executeJavaScript(buildStatsAutofillScript(saved.user, saved.pass), false).catch(() => {});
          }
        }
        if (info.pending && info.pending.user && info.pending.pass) {
          st.pendingCred = { siteId: site.id, user: info.pending.user, pass: info.pending.pass };
        }
      } else if (st.sawLoginSite === site.id && st.pendingCred && st.pendingCred.siteId === site.id) {
        /* 离开登录表单且页面未再出现密码框 → 登录成功，安全加密保存并刷盘会话 Cookie */
        saveCredential(site.id, st.pendingCred.user, st.pendingCred.pass);
        st.pendingCred = null;
        st.sawLoginSite = '';
        st.autofilledKey = '';
        persistAllStatsCookies().catch(() => {});
      }
    } finally {
      st.busy = false;
    }
  };

  const schedule = () => { setTimeout(() => { tick(); }, 350); };
  wc.on('did-finish-load', schedule);
  wc.on('did-navigate', schedule);
  wc.on('did-navigate-in-page', schedule);
  st.timer = setInterval(() => { tick(); }, 1500);
  win.on('closed', () => {
    if (st.timer) { clearInterval(st.timer); st.timer = null; }
  });
}

function getSnapshotsDir() {
  return path.join(app.getPath('userData'), 'jp-stats-snapshots');
}

function getOfflineViewPath() {
  return path.join(app.getPath('userData'), 'jp-stats-offline-view.html');
}

function loadPrefs() {
  if (prefsCache) return prefsCache;
  let data = { proxyMode: 'system', lastPhotographerId: '', netRev: 3 };
  try {
    const raw = fs.readFileSync(getPrefsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const rev = typeof parsed.netRev === 'number' ? parsed.netRev : 0;
      if (rev >= 3 && (parsed.proxyMode === 'direct' || parsed.proxyMode === 'system')) {
        data.proxyMode = parsed.proxyMode;
      } else {
        data.proxyMode = 'system';
      }
      if (typeof parsed.lastPhotographerId === 'string' && /^\d{2,9}$/.test(parsed.lastPhotographerId.trim())) {
        data.lastPhotographerId = parsed.lastPhotographerId.trim();
      }
      data.netRev = Math.max(rev, 3);
    }
  } catch {
    // defaults
  }
  prefsCache = data;
  return prefsCache;
}

function writePrefs() {
  try {
    fs.writeFileSync(getPrefsPath(), JSON.stringify(loadPrefs(), null, 2), 'utf8');
  } catch {
    // ignore
  }
}

function getProxyMode() {
  return loadPrefs().proxyMode;
}

function getLastPhotographerId() {
  return loadPrefs().lastPhotographerId || '';
}

function savePhotographerId(id) {
  const clean = String(id || '').trim();
  if (!/^\d{2,9}$/.test(clean)) return getLastPhotographerId();
  loadPrefs().lastPhotographerId = clean;
  writePrefs();
  return clean;
}

function onProxyModeChange(fn) {
  if (typeof fn === 'function') modeListeners.add(fn);
}

/* ---------- 本地完整离线快照读写 ---------- */
function listSnapshots() {
  const dir = getSnapshotsDir();
  const list = [];
  try {
    if (!fs.existsSync(dir)) return list;
    const files = fs.readdirSync(dir);
    for (const fn of files) {
      if (!/^\d{2,9}\.json$/.test(fn)) continue;
      const full = path.join(dir, fn);
      try {
        const st = fs.statSync(full);
        const obj = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!obj || !obj.id || !Array.isArray(obj.base) || !obj.base.length) continue;
        const detCnt = obj.detail && typeof obj.detail === 'object' ? Object.keys(obj.detail).length : 0;
        list.push({
          id: String(obj.id),
          name: (obj.photographer && obj.photographer.name) ? String(obj.photographer.name) : ('摄影师 #' + obj.id),
          photoCount: obj.base.length,
          detailCount: detCnt,
          theme: obj.theme || 'fr24',
          updatedAt: String(obj.updatedAt || ''),
          mtimeMs: st.mtimeMs || 0,
          sizeBytes: st.size || 0
        });
      } catch {
        // ignore broken snapshot
      }
    }
  } catch {
    // ignore
  }
  list.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.updatedAt.localeCompare(a.updatedAt));
  return list;
}

function readSnapshot(id) {
  const clean = String(id || '').trim();
  if (!/^\d{2,9}$/.test(clean)) return null;
  const full = path.join(getSnapshotsDir(), clean + '.json');
  try {
    const obj = JSON.parse(fs.readFileSync(full, 'utf8'));
    if (obj && obj.id && Array.isArray(obj.base) && obj.base.length) return obj;
  } catch {
    // ignore
  }
  return null;
}

function writeSnapshot(snap) {
  if (!snap || !snap.id || !Array.isArray(snap.base) || !snap.base.length) return false;
  const cleanId = String(snap.id).trim();
  if (!/^\d{2,9}$/.test(cleanId)) return false;
  const dir = getSnapshotsDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, cleanId + '.json');
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
    fs.renameSync(tmp, target);
    savePhotographerId(cleanId);
    return true;
  } catch {
    return false;
  }
}

async function applyProxyModeIfNeeded(ses, forceApply) {
  if (!ses) return;
  const mode = getProxyMode();
  if (mode === 'direct') {
    await ses.setProxy({ mode: 'direct' });
    await ses.closeAllConnections();
  } else if (forceApply) {
    await ses.setProxy({ mode: 'system' });
    await ses.closeAllConnections();
  }
}

async function setProxyMode(mode, reloadIfOpen = true) {
  const next = mode === 'direct' ? 'direct' : 'system';
  loadPrefs().proxyMode = next;
  loadPrefs().netRev = 3;
  writePrefs();
  for (const fn of modeListeners) {
    try { fn(next); } catch { /* ignore */ }
  }
  const ses = session.fromPartition(STATS_PARTITION);
  await applyProxyModeIfNeeded(ses, true);
  if (reloadIfOpen && statsWindow && !statsWindow.isDestroyed()) {
    statsWindow.loadURL(STATS_ORIGIN_URL);
  }
  return next;
}

function dirSizeBytes(dirPath) {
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
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile()) {
          try { total += fs.statSync(full).size; } catch { /* ignore */ }
        }
      }
    }
  } catch {
    // ignore
  }
  return total;
}

async function syncFromOnlineWindow(win, lastSigRef) {
  if (!win || win.isDestroyed()) return;
  try {
    const url = win.webContents.getURL();
    if (!isJetPhotosHost(url)) return;
    const res = await win.webContents.executeJavaScript(`(() => {
      var out = { lastId: '', snap: null };
      try { out.lastId = localStorage.getItem('jpstats.lastId') || ''; } catch (e) {}
      try {
        var f = document.querySelector('.jpst-ov iframe');
        if (f && f.contentWindow && typeof f.contentWindow.__JP_EXPORT_SNAPSHOT__ === 'function') {
          out.snap = f.contentWindow.__JP_EXPORT_SNAPSHOT__();
        }
      } catch (e) {}
      return out;
    })()`, true);
    if (!res) return;
    if (res.lastId && /^\d{2,9}$/.test(String(res.lastId))) {
      savePhotographerId(res.lastId);
    }
    if (res.snap && Array.isArray(res.snap.base) && res.snap.base.length) {
      const detCnt = res.snap.detail ? Object.keys(res.snap.detail).length : 0;
      const sig = `${res.snap.id}:${res.snap.base.length}:${detCnt}:${res.snap.updatedAt || ''}:${res.snap.theme || ''}`;
      if (!lastSigRef || lastSigRef.value !== sig) {
        if (writeSnapshot(res.snap) && lastSigRef) {
          lastSigRef.value = sig;
        }
      }
    }
  } catch {
    // ignore
  }
}

async function getCacheInfo() {
  if (statsWindow && !statsWindow.isDestroyed()) {
    await syncFromOnlineWindow(statsWindow, null);
  }
  const snaps = listSnapshots();
  const lastId = getLastPhotographerId() || (snaps[0] ? snaps[0].id : '');
  const partDir = getPartitionDir();
  const lsBytes = dirSizeBytes(path.join(partDir, 'Local Storage'));
  const cacheBytes = dirSizeBytes(path.join(partDir, 'Cache')) + dirSizeBytes(path.join(partDir, 'Code Cache'));
  const idbBytes = dirSizeBytes(path.join(partDir, 'IndexedDB'));
  const snapBytes = dirSizeBytes(getSnapshotsDir());
  let credBytes = 0;
  try {
    if (fs.existsSync(getCredsPath())) credBytes = fs.statSync(getCredsPath()).size || 0;
  } catch {}
  const savedAccounts = listSavedAccounts();
  const totalBytes = lsBytes + cacheBytes + idbBytes + snapBytes + credBytes;
  return {
    lastPhotographerId: lastId,
    snapshotCount: snaps.length,
    proxyMode: getProxyMode(),
    totalBytes,
    savedAccounts,
    hasData: totalBytes > 0 || !!lastId || snaps.length > 0 || savedAccounts.length > 0
  };
}

async function clearCache() {
  if (fr24Window && !fr24Window.isDestroyed()) {
    try { fr24Window.destroy(); } catch { /* ignore */ }
    fr24Window = null;
  }
  clearCredentials();
  const ses = session.fromPartition(STATS_PARTITION);
  try {
    await ses.clearStorageData({
      storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers', 'websql']
    });
  } catch {
    // ignore
  }
  try {
    await ses.clearCache();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(getSnapshotsDir(), { recursive: true, force: true });
    fs.rmSync(getOfflineViewPath(), { force: true });
  } catch {
    // ignore
  }
  loadPrefs().lastPhotographerId = '';
  writePrefs();
  if (statsWindow && !statsWindow.isDestroyed()) {
    statsWindow.loadURL(STATS_ORIGIN_URL);
  }
  return getCacheInfo();
}

function getEnginePath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'jp-stats', 'jp-stats-engine.js');
  }
  return path.join(__dirname, 'engine', 'jp-stats-engine.js');
}

function loadEngineCode() {
  if (cachedEngineCode !== null) return cachedEngineCode;
  const p = getEnginePath();
  if (!fs.existsSync(p)) {
    throw new Error('缺少统计台引擎文件：' + p);
  }
  cachedEngineCode = fs.readFileSync(p, 'utf8');
  return cachedEngineCode;
}

function getEngineManifestPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'jp-stats', 'manifest.json');
  }
  return path.join(__dirname, 'engine', 'manifest.json');
}

/** 内置统计台引擎信息（版本 / 哈希 / 上游提交），供关于页与诊断使用 */
function getEngineInfo() {
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(getEngineManifestPath(), 'utf8'));
  } catch { /* 旧版安装包或开发环境缺少 manifest 时回退解析引擎内 VERSION */ }
  let version = manifest && manifest.engineVersion ? String(manifest.engineVersion) : '';
  if (!version) {
    try {
      const m = /var VERSION = '([^']+)';/.exec(loadEngineCode());
      if (m) version = m[1];
    } catch { /* ignore */ }
  }
  return {
    ok: !!version,
    version,
    sha256: manifest && manifest.sha256 ? String(manifest.sha256) : '',
    size: manifest && typeof manifest.size === 'number' ? manifest.size : 0,
    builtAt: manifest && manifest.builtAt ? String(manifest.builtAt) : '',
    upstream: manifest && manifest.upstream ? manifest.upstream : null,
    source: manifest ? 'manifest' : (version ? 'engine' : '')
  };
}

function extractDashHtmlFromEngine() {
  if (cachedDashHtml !== null) return cachedDashHtml;
  const code = loadEngineCode();
  const marker = 'var DASH_HTML = ';
  const idx = code.indexOf(marker);
  if (idx < 0) throw new Error('无法从统计台引擎提取仪表盘模板');
  const start = idx + marker.length;
  // DASH_HTML 为 build-dist.py 生成的单个 JSON 字符串字面量，解析到对应分号前的字符串结束引号
  let i = start;
  if (code[i] !== '"') throw new Error('DASH_HTML 格式异常');
  i++;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '"') { i++; break; }
    i++;
  }
  const rawJson = code.slice(start, i);
  cachedDashHtml = JSON.parse(rawJson);
  return cachedDashHtml;
}

function isJetPhotosHost(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase().replace(/^www\./, '');
    return (u.protocol === 'https:' || u.protocol === 'http:') && h === 'jetphotos.com';
  } catch {
    return false;
  }
}

function isFr24Host(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return (u.protocol === 'https:' || u.protocol === 'http:') && /(^|\.)flightradar24\.com$/i.test(h);
  } catch {
    return false;
  }
}

function isCloudflareChallengeHost(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return (u.protocol === 'https:' || u.protocol === 'http:') &&
      /(^|\.)challenges\.cloudflare\.com$/i.test(h);
  } catch {
    return false;
  }
}

function isFr24CompanionUrl(url) {
  try {
    const u = new URL(url);
    return isFr24Host(url) && /#.*jpfr24=[A-Za-z0-9_-]+/.test(u.hash || '');
  } catch {
    return false;
  }
}

function extractFr24Token(url) {
  const m = String(url || '').match(/jpfr24=([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

function escHtml(s) {
  return String(s || '').replace(/[<>&"]/g, (c) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]
  ));
}

/* ---------- 过渡页（支持随「图片试车台」主题在晴空琉璃与瑞士航电之间同步切换；JP 统计台本体不受影响） ---------- */
let currentAppTheme = 'swiss-avionics';

function setAppTheme(themeId) {
  currentAppTheme = (themeId === 'clear-daylight') ? 'clear-daylight' : 'swiss-avionics';
  if (statsWindow && !statsWindow.isDestroyed()) {
    try {
      const curUrl = statsWindow.webContents.getURL() || '';
      if (curUrl.startsWith('data:text/html')) {
        statsWindow.setBackgroundColor(currentAppTheme === 'swiss-avionics' ? '#e7eaed' : '#e8eef6');
        statsWindow.webContents.executeJavaScript(
          `document.documentElement.setAttribute('data-theme', ${JSON.stringify(currentAppTheme)});`,
          true
        ).catch(() => {});
      }
    } catch {}
  }
}

const TRANSITION_CLEAR_DAYLIGHT_CSS = `
  html[data-theme="clear-daylight"],
  html[data-theme="clear-daylight"] body{
    color:#0f172a;
    background:#e8eef6;
    background-image:radial-gradient(circle,rgba(15,23,42,.075) 1px,transparent 1px);
    background-size:18px 18px;
  }
  html[data-theme="clear-daylight"] .card{
    background:rgba(255,255,255,.76);
    border:1px solid rgba(255,255,255,.90);
    border-radius:20px;
    overflow:hidden;
    box-shadow:inset 0 1px .5px rgba(255,255,255,.96),0 18px 46px rgba(15,28,50,.13),0 2px 6px rgba(15,28,50,.06);
    backdrop-filter:blur(28px) saturate(195%);
    -webkit-backdrop-filter:blur(28px) saturate(195%);
  }
  html[data-theme="clear-daylight"] .hd{
    height:42px;
    padding:0 18px;
    background:rgba(255,255,255,.52);
    border-left:0;
    border-bottom:1px solid rgba(15,23,42,.08);
  }
  html[data-theme="clear-daylight"] .hd b{
    color:#0f172a;
    font-size:13px;
    letter-spacing:.02em;
  }
  html[data-theme="clear-daylight"] .hd span{
    color:#007aff;
    background:rgba(0,122,255,.11);
    border:1px solid rgba(0,122,255,.24);
    border-radius:999px;
    padding:3px 9px;
    font-size:9.5px;
  }
  html[data-theme="clear-daylight"] .hd span.err{
    color:#dc2626;
    background:rgba(239,68,68,.11);
    border-color:rgba(239,68,68,.24);
  }
  html[data-theme="clear-daylight"] .body{padding:20px 20px 18px}
  html[data-theme="clear-daylight"] .title{color:#0f172a;font-size:16px}
  html[data-theme="clear-daylight"] .sub{color:#475569}
  html[data-theme="clear-daylight"] .track{height:4px;border-radius:999px;background:rgba(15,23,42,.09)}
  html[data-theme="clear-daylight"] .bar{border-radius:999px;background:#007aff}
  html[data-theme="clear-daylight"] .sec-lbl{color:#64748b}
  html[data-theme="clear-daylight"] .snaps{
    border:1px solid rgba(15,23,42,.09);
    border-radius:12px;
    overflow:hidden;
    background:rgba(255,255,255,.68);
  }
  html[data-theme="clear-daylight"] .snap-row{border-bottom:1px solid rgba(15,23,42,.07)}
  html[data-theme="clear-daylight"] .snap-row:hover{background:rgba(0,122,255,.07)}
  html[data-theme="clear-daylight"] .snap-l b{color:#0f172a}
  html[data-theme="clear-daylight"] .snap-l i{color:#007aff}
  html[data-theme="clear-daylight"] .snap-r span{color:#334155}
  html[data-theme="clear-daylight"] .snap-r em{color:#64748b}
  html[data-theme="clear-daylight"] .actions{border:0;gap:8px}
  html[data-theme="clear-daylight"] .btn{
    border:1px solid rgba(15,23,42,.12);
    border-radius:8px;
    background:rgba(255,255,255,.90);
    color:#0f172a;
    font-weight:500;
    box-shadow:0 .5px 1px rgba(15,23,42,.06);
    transition:background .12s ease,border-color .12s ease;
  }
  html[data-theme="clear-daylight"] .btn:hover{background:#ffffff;border-color:rgba(15,23,42,.20)}
  html[data-theme="clear-daylight"] .btn:active{background:rgba(15,23,42,.07);border-color:rgba(15,23,42,.16);box-shadow:none}
  html[data-theme="clear-daylight"] .btn.pri{
    border-color:transparent;
    background:#007aff;
    color:#ffffff;
    font-weight:600;
    box-shadow:none;
  }
  html[data-theme="clear-daylight"] .btn.pri:hover{background:#006be0;box-shadow:none}
  html[data-theme="clear-daylight"] .btn.pri:active{background:#005ec9;box-shadow:none}
  html[data-theme="clear-daylight"] .kvlist{border-color:rgba(15,23,42,.09)}
  html[data-theme="clear-daylight"] .kv{border-bottom-color:rgba(15,23,42,.07)}
  html[data-theme="clear-daylight"] .kv span{color:#64748b}
  html[data-theme="clear-daylight"] .kv b{color:#0f172a}
`;

function buildBootHtml(curMode, savedId) {
  const modeText = curMode === 'direct' ? '直连（忽略系统代理）' : '跟随系统代理（默认）';
  const idRow = savedId
    ? `<div class="kv"><span>已记住摄影师</span><b>#${escHtml(savedId)}</b></div>`
    : `<div class="kv"><span>存储分区</span><b>persist:jp-stats · 长期持久缓存</b></div>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html lang="zh-CN" data-theme="${currentAppTheme}"><head><meta charset="utf-8"><title>${STATS_WINDOW_TITLE}</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;color:#181e26;
    font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;
    background:#e6e9ef;
    background-image:radial-gradient(rgba(24,30,38,.13) 1px,transparent 1px);
    background-size:18px 18px;
    display:flex;align-items:center;justify-content:center}
  .card{width:420px;max-width:calc(100vw - 40px);background:#ffffff;
    border:1px solid rgba(24,30,38,.18);box-shadow:0 12px 32px rgba(15,20,28,.12)}
  .hd{height:35px;display:flex;align-items:center;justify-content:space-between;padding:0 14px;
    background:#1d2228;border-left:3px solid #f5c518;border-bottom:1px solid rgba(255,255,255,.08)}
  .hd b{font-size:12px;font-weight:700;letter-spacing:.04em;color:#f5c518}
  .hd span{font:700 9.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;color:#9aa3ae}
  .body{padding:20px 18px 18px}
  .title{font-size:15px;font-weight:700;color:#181e26;margin:0 0 6px}
  .sub{font-size:12px;color:#5a6573;margin:0 0 16px;line-height:1.55}
  .track{position:relative;height:2px;background:#e4e8ee;overflow:hidden;margin-bottom:16px}
  .bar{position:absolute;top:0;left:-38%;width:38%;height:100%;background:#f5c518;
    animation:sweep 1.25s cubic-bezier(.4,0,.2,1) infinite}
  @keyframes sweep{0%{left:-38%}100%{left:100%}}
  .kvlist{border-top:1px solid rgba(24,30,38,.10)}
  .kv{display:flex;align-items:center;justify-content:space-between;padding:8px 0;
    border-bottom:1px solid rgba(24,30,38,.08);font-size:11.5px}
  .kv:last-child{border-bottom:0;padding-bottom:0}
  .kv span{color:#6d7784}
  .kv b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:600;color:#181e26}
  ${TRANSITION_CLEAR_DAYLIGHT_CSS}
</style></head><body>
  <div class="card">
    <div class="hd"><b>JP 统计台</b><span>LAUNCHING</span></div>
    <div class="body">
      <div class="title">正在进入 JP 统计台</div>
      <div class="sub">正在连接 JetPhotos.com 并加载独立统计台引擎，请稍候…</div>
      <div class="track"><div class="bar"></div></div>
      <div class="kvlist">
        <div class="kv"><span>网络模式</span><b>${modeText}</b></div>
        ${idRow}
      </div>
    </div>
  </div>
</body></html>`);
}

/**
 * 停留选择过渡页（本地已有离线快照时展示）：
 * 用户可自由选择「加载已缓存页面（纯离线秒开）」或「继续在线连接」。
 */
function buildChoiceBootHtml(curMode, snapshots) {
  const modeText = curMode === 'direct' ? '直连（忽略系统代理）' : '跟随系统代理（默认）';
  const primary = snapshots[0];
  const rowsHtml = snapshots.slice(0, 5).map((s) => `
    <a class="snap-row" href="jpstats-action://open-cache/${escHtml(s.id)}">
      <div class="snap-l">
        <b>${escHtml(s.name)}</b>
        <i>#${escHtml(s.id)}</i>
      </div>
      <div class="snap-r">
        <span>${s.photoCount} 张${s.detailCount ? ' · ' + s.detailCount + ' 详情' : ''}</span>
        <em>${escHtml(s.updatedAt || '本地快照')}</em>
      </div>
    </a>`).join('');

  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html lang="zh-CN" data-theme="${currentAppTheme}"><head><meta charset="utf-8"><title>${STATS_WINDOW_TITLE}</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;color:#181e26;
    font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;
    background:#e6e9ef;
    background-image:radial-gradient(rgba(24,30,38,.13) 1px,transparent 1px);
    background-size:18px 18px;
    display:flex;align-items:center;justify-content:center}
  .card{width:460px;max-width:calc(100vw - 40px);background:#ffffff;
    border:1px solid rgba(24,30,38,.18);box-shadow:0 12px 32px rgba(15,20,28,.12)}
  .hd{height:35px;display:flex;align-items:center;justify-content:space-between;padding:0 14px;
    background:#1d2228;border-left:3px solid #f5c518;border-bottom:1px solid rgba(255,255,255,.08)}
  .hd b{font-size:12px;font-weight:700;letter-spacing:.04em;color:#f5c518}
  .hd span{font:700 9.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;color:#9aa3ae}
  .body{padding:20px 18px 18px}
  .title{font-size:15px;font-weight:700;color:#181e26;margin:0 0 6px}
  .sub{font-size:12px;color:#5a6573;margin:0 0 14px;line-height:1.58}
  .sec-lbl{display:flex;align-items:center;justify-content:space-between;
    font:700 10px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em;
    color:#6d7784;margin-bottom:6px;text-transform:uppercase}
  .snaps{border:1px solid rgba(24,30,38,.14);margin-bottom:16px;background:#fafbfc}
  .snap-row{display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:9px 12px;text-decoration:none;color:inherit;
    border-bottom:1px solid rgba(24,30,38,.09);transition:background .15s}
  .snap-row:last-child{border-bottom:0}
  .snap-row:hover{background:#fffbeb}
  .snap-l{display:flex;align-items:baseline;gap:7px;min-width:0}
  .snap-l b{font-size:12.5px;font-weight:700;color:#181e26;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .snap-l i{font-style:normal;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#b08600}
  .snap-r{text-align:right;flex:none;display:flex;flex-direction:column;gap:2px}
  .snap-r span{font-size:11px;font-weight:600;color:#2c3540}
  .snap-r em{font-style:normal;font:10px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#7c8694}
  .actions{display:flex;border:1px solid rgba(24,30,38,.18);margin-bottom:14px}
  .btn{flex:1;height:36px;display:inline-flex;align-items:center;justify-content:center;
    text-decoration:none;border-right:1px solid rgba(24,30,38,.16);
    background:#ffffff;color:#181e26;font-size:12.5px;font-weight:600;cursor:pointer;
    transition:background .15s}
  .btn:last-child{border-right:0}
  .btn:hover{background:#f2f5f9}
  .btn.pri{background:#f5c518;color:#161a1f;font-weight:700}
  .btn.pri:hover{background:#ffd230}
  .kvlist{border-top:1px solid rgba(24,30,38,.10)}
  .kv{display:flex;align-items:center;justify-content:space-between;padding:8px 0 0;font-size:11.5px}
  .kv span{color:#6d7784}
  .kv b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:600;color:#181e26}
  ${TRANSITION_CLEAR_DAYLIGHT_CSS}
</style></head><body>
  <div class="card">
    <div class="hd"><b>JP 统计台</b><span>READY</span></div>
    <div class="body">
      <div class="title">选择进入方式</div>
      <div class="sub">检测到本地已保存统计台数据快照：可直接离线秒开查看历史图表，或继续在线连接 JetPhotos 更新最新照片与使用 FR24 实时查询。</div>
      <div class="sec-lbl"><span>已缓存快照 · 点击可直接打开</span><span>${snapshots.length} 份</span></div>
      <div class="snaps">${rowsHtml}</div>
      <div class="actions">
        <a class="btn pri" id="btnLoadCache" href="jpstats-action://open-cache/${escHtml(primary.id)}">加载已缓存页面</a>
        <a class="btn" id="btnGoOnline" href="jpstats-action://go-online">继续在线连接</a>
      </div>
      <div class="kvlist">
        <div class="kv"><span>当前网络模式</span><b>${modeText}</b></div>
      </div>
    </div>
  </div>
</body></html>`);
}

function buildErrorHtml(desc, code, curMode, snapshots) {
  const safeDesc = escHtml(desc || '无法连接到 JetPhotos.com');
  const safeCode = escHtml(code || '');
  const curText = curMode === 'direct' ? '直连（忽略系统代理）' : '跟随系统代理（默认）';
  const cacheBtn = (snapshots && snapshots.length)
    ? `<a class="btn" href="jpstats-action://open-cache/${escHtml(snapshots[0].id)}">改用已缓存页面</a>`
    : '';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<html lang="zh-CN" data-theme="${currentAppTheme}"><head><meta charset="utf-8"><title>${STATS_WINDOW_TITLE}</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;color:#181e26;
    font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;
    background:#e6e9ef;
    background-image:radial-gradient(rgba(24,30,38,.13) 1px,transparent 1px);
    background-size:18px 18px;
    display:flex;align-items:center;justify-content:center}
  .card{width:440px;max-width:calc(100vw - 40px);background:#ffffff;
    border:1px solid rgba(24,30,38,.18);box-shadow:0 12px 32px rgba(15,20,28,.12)}
  .hd{height:35px;display:flex;align-items:center;justify-content:space-between;padding:0 14px;
    background:#1d2228;border-left:3px solid #f5c518;border-bottom:1px solid rgba(255,255,255,.08)}
  .hd b{font-size:12px;font-weight:700;letter-spacing:.04em;color:#f5c518}
  .hd span{font:700 9.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;color:#e06c75}
  .body{padding:18px}
  .title{font-size:15px;font-weight:700;margin:0 0 6px}
  .sub{font-size:12px;color:#5a6573;margin:0 0 14px;line-height:1.6}
  .kvlist{border-top:1px solid rgba(24,30,38,.12);border-bottom:1px solid rgba(24,30,38,.12);margin-bottom:14px}
  .kv{display:flex;align-items:center;justify-content:space-between;padding:8px 0;
    border-bottom:1px solid rgba(24,30,38,.08);font-size:11.5px;gap:12px}
  .kv:last-child{border-bottom:0}
  .kv span{color:#6d7784;flex:none}
  .kv b{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:600;color:#181e26;text-align:right;word-break:break-all}
  .actions{display:flex;border:1px solid rgba(24,30,38,.16)}
  .btn{flex:1;height:34px;display:inline-flex;align-items:center;justify-content:center;
    text-decoration:none;border-right:1px solid rgba(24,30,38,.14);background:#ffffff;
    color:#181e26;font:600 12px/1 inherit;cursor:pointer}
  .btn:last-child{border-right:0}
  .btn:hover{background:#f2f5f9}
  .btn.pri{background:#f5c518;color:#161a1f;font-weight:700}
  .btn.pri:hover{background:#ffd230}
  ${TRANSITION_CLEAR_DAYLIGHT_CSS}
</style></head><body>
  <div class="card">
    <div class="hd"><b>JP 统计台 · 连接失败</b><span class="err">NETWORK ERROR</span></div>
    <div class="body">
      <div class="title">无法连接到 JetPhotos.com</div>
      <div class="sub">请检查网络连接，或通过顶部菜单「文件 → JP 统计台网络模式」切换网络后重试。</div>
      <div class="kvlist">
        <div class="kv"><span>当前网络模式</span><b>${curText}</b></div>
        <div class="kv"><span>错误详情</span><b>${safeDesc}${safeCode ? ' (' + safeCode + ')' : ''}</b></div>
      </div>
      <div class="actions">
        <a class="btn pri" href="jpstats-action://go-online">重新连接</a>
        ${cacheBtn}
      </div>
    </div>
  </div>
</body></html>`);
}

function openOfflineSnapshot(win, id) {
  if (!win || win.isDestroyed()) return false;
  const snap = readSnapshot(id);
  if (!snap) return false;
  const dashTemplate = extractDashHtmlFromEngine();
  const dashHtml = dashTemplate.split('__JP_ID__').join(String(snap.id));
  const safeSnapJson = JSON.stringify(snap).replace(/</g, '\\u003c');
  const safeDashJson = JSON.stringify(dashHtml).replace(/</g, '\\u003c');
  const defTheme = (snap.theme === 'yellow' || snap.theme === 'green' || snap.theme === 'fr24') ? snap.theme : 'fr24';

  const hostHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${STATS_WINDOW_TITLE} · 离线缓存</title>
<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;background:#eef1f4;display:block}</style>
</head><body>
<iframe id="offFrame" allow="clipboard-write"></iframe>
<script>
window.__JP_STATS_MODE__ = 'userscript';
window.__JP_DEFAULT_THEME__ = ${JSON.stringify(defTheme)};
window.__JP_OFFLINE_SNAPSHOT__ = ${safeSnapJson};
window.__JP_CLOSE = function () { location.href = 'jpstats-action://back-to-boot'; };
window.__JP_OPEN_PANEL = function () { location.href = 'jpstats-action://back-to-boot'; };
document.getElementById('offFrame').srcdoc = ${safeDashJson};
</script>
</body></html>`;

  const outPath = getOfflineViewPath();
  fs.writeFileSync(outPath, hostHtml, 'utf8');
  win.setTitle(`${STATS_WINDOW_TITLE} · 离线缓存 (${snap.photographer && snap.photographer.name ? snap.photographer.name : '#' + snap.id})`);
  win.loadFile(outPath);
  return true;
}

/**
 * 纯只读页面探针（绝不向 Cloudflare 验证页注入任何 DOM/CSS）。
 */
const READONLY_PROBE_SCRIPT = `(() => {
  if (window.__JP_STATS_DESKTOP_SHELL__) {
    return { status: 'already-mounted' };
  }
  var title = document.title || '';
  var bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 1200);
  var combined = title + ' ' + bodyText;

  if (/Request Header Or Cookie Too Large|400 Bad Request/i.test(combined)) {
    return { status: 'cookie-overflow' };
  }
  if (/Sorry,\\s*you have been blocked|You are unable to access|Error\\s*1020|Access denied/i.test(combined)) {
    return { status: 'blocked' };
  }
  if (/__cf_chl/i.test(location.href) ||
      /Just a moment|请稍候|請稍候|正在进行安全验证|正在進行安全驗證|正在验证您是否是真人|正在驗證您是否是真人|Enable JavaScript|Checking your browser|Attention Required/i.test(combined) ||
      !!document.querySelector('#challenge-running, #challenge-stage, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')) {
    return { status: 'challenge' };
  }
  return { status: 'ready' };
})()`;

const DEFAULT_FR24_THEME_SCRIPT = `(() => {
  try {
    if (!localStorage.getItem('jpstats.theme')) {
      localStorage.setItem('jpstats.theme', 'fr24');
    }
  } catch (e) {}
})()`;

function buildMode1MountScript(savedId) {
  const safeSavedId = /^\d{2,9}$/.test(String(savedId || '')) ? String(savedId) : '';
  return `(() => {
  if (window.__JP_STATS_DESKTOP_SHELL__) {
    if (typeof window.__JP_OPEN_PANEL === 'function' && !document.querySelector('.jpst-ov')) {
      window.__JP_OPEN_PANEL();
    }
    return;
  }
  window.__JP_STATS_DESKTOP_SHELL__ = true;
  var SAVED_ID_FROM_MAIN = '${safeSavedId}';

  function getSavedLastId() {
    try {
      var ls = localStorage.getItem('jpstats.lastId') || '';
      if (/^\\d{2,9}$/.test(ls)) return ls;
    } catch (e) {}
    return SAVED_ID_FROM_MAIN;
  }

  function rememberId(raw) {
    var s = String(raw || '').trim();
    var m = s.match(/photographer\\/(\\d+)/) || s.match(/photog_id=(\\d+)/) || s.match(/^(\\d{2,9})$/);
    if (!m) return;
    var id = m[1];
    SAVED_ID_FROM_MAIN = id;
    try { localStorage.setItem('jpstats.lastId', id); } catch (e) {}
  }

  function getTheme() {
    try {
      var t = localStorage.getItem('jpstats.theme');
      if (t === 'green' || t === 'fr24' || t === 'yellow') return t;
    } catch (e) {}
    return 'fr24';
  }

  var style = document.createElement('style');
  style.id = 'jpstDeskStyle';
  style.textContent =
    'html,body{overflow:hidden !important;background:#eef1f4 !important}' +
    '#jpstDeskStage{position:fixed;inset:0;z-index:2147483644;display:flex;flex-direction:column;' +
    'align-items:center;justify-content:center;padding:24px;' +
    'background:radial-gradient(ellipse 70% 55% at 50% 42%,rgba(245,197,24,.07),transparent 70%),' +
    'linear-gradient(rgba(255,255,255,.025) 1px,transparent 1px) 0 0/32px 32px,' +
    'linear-gradient(90deg,rgba(255,255,255,.025) 1px,transparent 1px) 0 0/32px 32px,#0b0d10;' +
    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}' +
    '#jpstDeskStage.jpst-green{background:radial-gradient(ellipse 70% 55% at 50% 42%,rgba(211,243,107,.07),transparent 70%),' +
    'linear-gradient(rgba(255,255,255,.025) 1px,transparent 1px) 0 0/32px 32px,' +
    'linear-gradient(90deg,rgba(255,255,255,.025) 1px,transparent 1px) 0 0/32px 32px,#0b0d10}' +
    '#jpstDeskStage.jpst-fr24{background:radial-gradient(ellipse 70% 55% at 50% 42%,rgba(245,197,24,.09),transparent 70%),' +
    'linear-gradient(rgba(27,31,35,.04) 1px,transparent 1px) 0 0/28px 28px,' +
    'linear-gradient(90deg,rgba(27,31,35,.04) 1px,transparent 1px) 0 0/28px 28px,#eef1f4}' +
    '.jpst-pill{display:none !important}' +
    '.jpst-panel{position:fixed !important;left:50% !important;top:50% !important;right:auto !important;bottom:auto !important;' +
    'z-index:2147483646 !important;transform:translate(-50%,-50%) !important;width:392px !important;max-width:calc(100vw - 36px) !important;' +
    'animation:jpst-desk-in .2s ease-out !important}' +
    '@keyframes jpst-desk-in{from{opacity:0;transform:translate(-50%,-47%) scale(.98)}to{opacity:1;transform:translate(-50%,-50%) scale(1)}}' +
    '.jpst-panel .jpst-x{display:none !important}' +
    '.jpst-panel h3{padding-right:0 !important}' +
    '.jpst-fr24.jpst-panel h3{padding-right:18px !important}' +
    '.jpst-panel .jpst-recents{margin-top:12px;padding-top:11px;border-top:1px solid rgba(255,255,255,.09);' +
    'display:flex;flex-direction:column;gap:7px}' +
    '.jpst-panel .jpst-recents:empty{display:none}' +
    '.jpst-fr24.jpst-panel .jpst-recents{border-top-color:#e6e9ee}' +
    '.jpst-panel .jpst-rc-hd{font-size:11px;font-weight:600;color:#8a9299;letter-spacing:.02em}' +
    '.jpst-fr24.jpst-panel .jpst-rc-hd{color:#66707a}' +
    '.jpst-panel .jpst-rc-list{display:flex;flex-wrap:wrap;gap:6px}' +
    '.jpst-panel .jpst-rc-btn{border:1px solid #2e343b;background:#1b1f25;color:#dce0dc;' +
    'border-radius:8px;padding:5px 10px;font-size:11.5px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;' +
    'transition:border-color .16s,color .16s,background .16s}' +
    '.jpst-panel .jpst-rc-btn b{font-family:ui-monospace,Menlo,monospace;font-size:10.5px;color:#f5c518;font-weight:600}' +
    '.jpst-green.jpst-panel .jpst-rc-btn b{color:#d3f36b}' +
    '.jpst-panel .jpst-rc-btn:hover{border-color:rgba(245,197,24,.55);color:#fff;background:#232830}' +
    '.jpst-green.jpst-panel .jpst-rc-btn:hover{border-color:rgba(211,243,107,.55)}' +
    '.jpst-fr24.jpst-panel .jpst-rc-btn{background:#f7f8fa;border-color:#d7dbe0;color:#1b1f23}' +
    '.jpst-fr24.jpst-panel .jpst-rc-btn b{color:#b98800}' +
    '.jpst-fr24.jpst-panel .jpst-rc-btn:hover{border-color:#f5c518;background:#fffbeb}';
  (document.head || document.documentElement).appendChild(style);

  var stage = document.createElement('div');
  stage.id = 'jpstDeskStage';
  document.body.appendChild(stage);

  function syncTheme() {
    stage.className = 'jpst-' + getTheme();
  }
  syncTheme();

  function bindPanelPersistence(panel) {
    if (!panel || panel.dataset.jpstBound === '1') return;
    panel.dataset.jpstBound = '1';
    var inp = panel.querySelector('input');
    var goBtn = panel.querySelector('.jpst-go');
    var err = panel.querySelector('.jpst-err');
    var saved = getSavedLastId();
    if (inp && !inp.value.trim() && saved) {
      inp.value = saved;
      if (err && !err.textContent.trim()) {
        err.textContent = '已自动载入上次摄影师编号：' + saved;
        err.className = 'jpst-err ok';
      }
    }
    if (goBtn && inp) {
      goBtn.addEventListener('click', function () { rememberId(inp.value); }, true);
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') rememberId(inp.value);
      }, true);
    }
  }

  function renderPanelRecents() {
    var ovOpen = !!document.querySelector('.jpst-ov');
    var panel = document.querySelector('.jpst-panel');
    if (ovOpen || !panel) return;
    bindPanelPersistence(panel);

    var box = panel.querySelector('.jpst-recents');
    if (!box) {
      box = document.createElement('div');
      box.className = 'jpst-recents';
      panel.appendChild(box);
    }

    var items = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k || k.indexOf('jpstats.v1.') !== 0) continue;
        var obj = JSON.parse(localStorage.getItem(k) || 'null');
        if (obj && obj.id) {
          items.push({
            id: String(obj.id),
            name: (obj.photographer && obj.photographer.name) ? String(obj.photographer.name) : '',
            updatedAt: String(obj.updatedAt || '')
          });
        }
      }
    } catch (e) {}
    items.sort(function (a, b) { return b.updatedAt.localeCompare(a.updatedAt); });
    items = items.slice(0, 6);

    box.innerHTML = '';
    if (!items.length) return;

    var hd = document.createElement('div');
    hd.className = 'jpst-rc-hd';
    hd.textContent = '已长期缓存（点击直接进入）';
    box.appendChild(hd);

    var list = document.createElement('div');
    list.className = 'jpst-rc-list';
    items.forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'jpst-rc-btn';
      var nameSpan = document.createElement('span');
      nameSpan.textContent = it.name || ('摄影师 #' + it.id);
      var idEl = document.createElement('b');
      idEl.textContent = '#' + it.id;
      b.appendChild(nameSpan);
      b.appendChild(idEl);
      b.addEventListener('click', function () {
        rememberId(it.id);
        var inp = panel.querySelector('input');
        var goBtn = panel.querySelector('.jpst-go');
        if (inp && goBtn) {
          inp.value = it.id;
          goBtn.click();
        }
      });
      list.appendChild(b);
    });
    box.appendChild(list);
  }

  var origClose = window.__JP_CLOSE;
  var origOpenPanel = window.__JP_OPEN_PANEL;
  window.__JP_CLOSE = function () {
    if (typeof origClose === 'function') origClose();
    if (typeof origOpenPanel === 'function') {
      origOpenPanel();
      syncTheme();
      setTimeout(renderPanelRecents, 30);
    }
  };
  window.__JP_OPEN_PANEL = function () {
    if (typeof origOpenPanel === 'function') origOpenPanel();
    syncTheme();
    setTimeout(renderPanelRecents, 30);
  };

  var mo = new MutationObserver(function () {
    if (!document.querySelector('.jpst-ov') && !document.querySelector('.jpst-panel') && typeof origOpenPanel === 'function') {
      origOpenPanel();
    }
    syncTheme();
    renderPanelRecents();
  });
  mo.observe(document.body, { childList: true });
  window.addEventListener('storage', syncTheme);

  if (typeof window.__JP_OPEN_PANEL === 'function') {
    window.__JP_OPEN_PANEL();
  }
  setTimeout(renderPanelRecents, 80);
})()`;
}

/* ---------- FR24 隐藏伴侣窗口：静默后台查询；遇人机验证自动弹出，通过后自动隐藏 ---------- */
const FR24_TITLE_SHOW = '__JPFR24_SHOW__';
const FR24_TITLE_HIDE = '__JPFR24_HIDE__';

const FR24_PROBE_SCRIPT = `(() => {
  var title = document.title || '';
  var bodyText = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 1200);
  var combined = title + ' ' + bodyText;
  if (/Sorry,\\s*you have been blocked|You are unable to access|Error\\s*1020|Access denied/i.test(combined)) {
    return { status: 'blocked', active: !!window.__JP_FR24_COMPANION__ };
  }
  if (/__cf_chl/i.test(location.href) ||
      /Just a moment|请稍候|請稍候|正在进行安全验证|正在進行安全驗證|正在验证您是否是真人|正在驗證您是否是真人|Enable JavaScript|Checking your browser|Attention Required/i.test(combined) ||
      !!document.querySelector('#challenge-running, #challenge-stage, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]')) {
    return { status: 'challenge', active: !!window.__JP_FR24_COMPANION__ };
  }
  return { status: 'ready', active: !!window.__JP_FR24_COMPANION__ };
})()`;

function buildFr24BootstrapPrepScript(token) {
  const safeTok = String(token || '').replace(/[^A-Za-z0-9_-]/g, '');
  return `(() => {
    var tok = '${safeTok}';
    if (tok && (!location.hash || location.hash.indexOf('jpfr24=') < 0)) {
      try {
        history.replaceState(null, '', location.pathname + location.search + '#jpfr24=' + tok);
      } catch (e) {}
    }
    if (typeof window.GM_xmlhttpRequest !== 'function') {
      window.GM_xmlhttpRequest = function (opts) {
        if (!opts || typeof opts.url !== 'string') return;
        fetch(opts.url, { credentials: 'omit' }).then(function (r) {
          return r.text().then(function (txt) {
            if (typeof opts.onload === 'function') opts.onload({ status: r.status, responseText: txt });
          });
        }).catch(function (err) {
          if (typeof opts.onerror === 'function') opts.onerror(err);
        });
      };
    }
    if (!window.__JP_FR24_VIS_HOOK__) {
      window.__JP_FR24_VIS_HOOK__ = true;
      var origFocus = window.focus;
      window.focus = function () {
        try { document.title = '${FR24_TITLE_SHOW}'; } catch (e) {}
        try { if (typeof origFocus === 'function') origFocus.call(window); } catch (e) {}
      };
      window.addEventListener('message', function (ev) {
        var d = ev.data || {};
        if (!d || d.jpfr24 !== tok) return;
        if (d.type === 'focus') {
          try { document.title = '${FR24_TITLE_SHOW}'; } catch (e) {}
        }
      });
    }
  })()`;
}

function attachFr24CompanionWindow(childWin, initialUrl) {
  if (!childWin || childWin.isDestroyed()) return;
  if (fr24Window && fr24Window !== childWin && !fr24Window.isDestroyed()) {
    try { fr24Window.destroy(); } catch { /* ignore */ }
  }
  fr24Window = childWin;
  const fr24Token = extractFr24Token(initialUrl);
  const cwc = childWin.webContents;
  installStatsCookiePersistence(cwc.session);
  attachStatsLoginAssist(childWin);
  watchEdgeProfile(childWin);
  applyEdgeProfile(childWin).catch(() => {});
  cwc.once('dom-ready', () => { applyEdgeProfile(childWin).catch(() => {}); });
  let pollTimer = null;

  const stopPoll = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  };

  const revealForChallenge = (reasonTitle) => {
    if (!childWin || childWin.isDestroyed()) return;
    childWin.setTitle(reasonTitle || 'FR24 安全验证 · 通过后自动隐藏');
    if (!childWin.isVisible()) {
      childWin.center();
      childWin.show();
    }
    childWin.focus();
  };

  const hideSilently = () => {
    if (!childWin || childWin.isDestroyed()) return;
    const wasVisible = childWin.isVisible();
    childWin.setTitle('FR24 伴侣窗口 · ' + STATS_WINDOW_TITLE);
    if (wasVisible) {
      childWin.hide();
      if (statsWindow && !statsWindow.isDestroyed()) {
        statsWindow.focus();
      }
    }
  };

  const checkAndMountFr24 = async () => {
    if (!childWin || childWin.isDestroyed()) { stopPoll(); return; }
    const curUrl = cwc.getURL();
    if (!isFr24Host(curUrl) && !isCloudflareChallengeHost(curUrl)) return;

    try {
      const probe = await cwc.executeJavaScript(FR24_PROBE_SCRIPT, true);
      if (!probe) return;
      if (probe.status === 'challenge') {
        revealForChallenge('FR24 安全验证 · 请完成人机验证（通过后自动隐藏）');
        if (!pollTimer) {
          pollTimer = setInterval(() => { checkAndMountFr24(); }, 1200);
        }
        return;
      }
      if (probe.status === 'blocked') {
        stopPoll();
        hideSilently();
        return;
      }
      if (probe.status === 'ready') {
        stopPoll();
        if (!probe.active && isFr24Host(curUrl)) {
          await cwc.executeJavaScript(buildFr24BootstrapPrepScript(fr24Token), true);
          await cwc.executeJavaScript(loadEngineCode(), true);
        }
        hideSilently();
      }
    } catch {
      // ignore during navigation
    }
  };

  cwc.on('dom-ready', () => { checkAndMountFr24(); });
  cwc.on('did-finish-load', () => { checkAndMountFr24(); });
  if (!cwc.isLoading() && cwc.getURL()) checkAndMountFr24();

  cwc.on('page-title-updated', (event, title) => {
    if (title === FR24_TITLE_SHOW) {
      event.preventDefault();
      revealForChallenge('FR24 伴侣窗口 · ' + STATS_WINDOW_TITLE);
    } else if (title === FR24_TITLE_HIDE) {
      event.preventDefault();
      hideSilently();
    }
  });

  cwc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  childWin.on('closed', () => {
    stopPoll();
    persistAllStatsCookies().catch(() => {});
    if (fr24Window === childWin) fr24Window = null;
  });
}

let statsOverflowRetries = 0;

async function mountStatsOnPage(win) {
  if (!win || win.isDestroyed()) return;
  const currentUrl = win.webContents.getURL();
  if (!isJetPhotosHost(currentUrl)) return;

  try {
    const probe = await win.webContents.executeJavaScript(READONLY_PROBE_SCRIPT, true);
    if (!probe || probe.status === 'already-mounted') {
      win.setTitle(STATS_WINDOW_TITLE);
      return;
    }
    if (probe.status === 'blocked') {
      win.setTitle(STATS_WINDOW_TITLE + ' · 当前网络被 Cloudflare 拦截');
      return;
    }
    if (probe.status === 'challenge') {
      win.setTitle(STATS_WINDOW_TITLE + ' · 请完成安全验证');
      return;
    }

    if (probe.status === 'cookie-overflow') {
      if (statsOverflowRetries < 2) {
        statsOverflowRetries++;
        win.setTitle(STATS_WINDOW_TITLE + ' · 正在修复 Cookie 溢出');
        console.warn('[jp-stats] JetPhotos 400 Cookie 溢出，自动清理后重载（第 ' + statsOverflowRetries + ' 次）');
        await sanitizeStatsCookies(win.webContents.session).catch(() => {});
        if (!win.isDestroyed()) win.loadURL(STATS_ORIGIN_URL);
        return;
      }
      win.setTitle(STATS_WINDOW_TITLE + ' · Cookie 溢出');
      win.loadURL(buildErrorHtml('Cookie 请求头超过站点上限，自动清理后仍失败', 'cookie-overflow', getProxyMode(), listSnapshots()));
      return;
    }

    if (probe.status === 'ready') {
      statsOverflowRetries = 0;
      await win.webContents.executeJavaScript(DEFAULT_FR24_THEME_SCRIPT, true);
      const engineCode = loadEngineCode();
      await win.webContents.executeJavaScript(engineCode, true);
      await win.webContents.executeJavaScript(buildMode1MountScript(getLastPhotographerId()), true);
      win.setTitle(STATS_WINDOW_TITLE);
    }
  } catch (err) {
    console.error('[jp-stats] mount failed:', err);
  }
}

function focusStatsWindow() {
  if (!statsWindow || statsWindow.isDestroyed()) return;
  if (statsWindow.isMinimized()) statsWindow.restore();
  statsWindow.show();
  statsWindow.focus();
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
}

function startOnlineNavigation(win, ses) {
  if (!win || win.isDestroyed()) return;
  statsOverflowRetries = 0;
  sanitizeStatsCookies(ses).catch(() => {}).then(() => {
    if (!win || win.isDestroyed()) return;
    const bootHtml = buildBootHtml(getProxyMode(), getLastPhotographerId());
    return Promise.all([
      applyProxyModeIfNeeded(ses, false),
      win.loadURL(bootHtml)
    ]).then(() => {
      if (win && !win.isDestroyed()) win.loadURL(STATS_ORIGIN_URL);
    }).catch(() => {});
  });
}

function openStatsWindow() {
  if (statsWindow && !statsWindow.isDestroyed()) {
    focusStatsWindow();
    return statsWindow;
  }

  statsWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 960,
    minHeight: 620,
    title: STATS_WINDOW_TITLE,
    backgroundColor: currentAppTheme === 'swiss-avionics' ? '#e7eaed' : '#e8eef6',
    show: false,
    webPreferences: {
      partition: STATS_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  });

  const wc = statsWindow.webContents;
  const ses = wc.session;
  installStatsHeaderHook(ses);
  installStatsCookiePersistence(ses);
  jpAdBlock.installAdBlock(ses);
  jpAdBlock.attachAdBlock(wc);
  attachStatsLoginAssist(statsWindow);
  watchEdgeProfile(statsWindow);
  let pendingFr24Url = '';
  const lastSnapSig = { value: '' };

  // 在线使用时定时静默落盘完整快照（BASE + DETAIL + PHOTOGRAPHER），供离线秒开
  const snapTimer = setInterval(() => {
    syncFromOnlineWindow(statsWindow, lastSnapSig);
  }, 8000);

  let statsRevealed = false;
  const revealStatsWindow = () => {
    if (statsRevealed || !statsWindow || statsWindow.isDestroyed()) return;
    const cur = statsWindow.webContents.getURL();
    if (!cur || cur === 'about:blank') return;
    statsRevealed = true;
    statsWindow.show();
    statsWindow.focus();
  };
  statsWindow.once('ready-to-show', revealStatsWindow);
  wc.on('did-finish-load', revealStatsWindow);

  wc.on('dom-ready', async () => {
    await mountStatsOnPage(statsWindow);
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (validatedURL && (validatedURL.startsWith('data:') || validatedURL.startsWith('file:'))) return;
    if (statsWindow && !statsWindow.isDestroyed()) {
      statsWindow.setTitle(STATS_WINDOW_TITLE + ' · 连接失败');
      statsWindow.loadURL(buildErrorHtml(errorDescription, errorCode, getProxyMode(), listSnapshots()));
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (isFr24CompanionUrl(url)) {
      pendingFr24Url = url;
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 480,
          show: false,
          title: 'FR24 伴侣窗口 · ' + STATS_WINDOW_TITLE,
          backgroundColor: '#0b0d10',
          webPreferences: {
            partition: STATS_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false
          }
        }
      };
    }
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  wc.on('did-create-window', (childWin, details) => {
    const targetUrl = isFr24CompanionUrl(details.url) ? details.url : pendingFr24Url;
    pendingFr24Url = '';
    if (!isFr24CompanionUrl(targetUrl)) return;
    attachFr24CompanionWindow(childWin, targetUrl);
  });

  wc.on('will-navigate', (event, url) => {
    // 处理过渡页与离线页的内部动作路由（零 preload 污染）
    if (url.startsWith('jpstats-action://')) {
      event.preventDefault();
      if (url === 'jpstats-action://go-online') {
        startOnlineNavigation(statsWindow, ses);
        return;
      }
      if (url === 'jpstats-action://back-to-boot') {
        const snaps = listSnapshots();
        if (snaps.length) {
          statsWindow.setTitle(STATS_WINDOW_TITLE);
          statsWindow.loadURL(buildChoiceBootHtml(getProxyMode(), snaps));
        } else {
          startOnlineNavigation(statsWindow, ses);
        }
        return;
      }
      const m = url.match(/^jpstats-action:\/\/open-cache\/(\d{2,9})$/);
      if (m) {
        if (!openOfflineSnapshot(statsWindow, m[1])) {
          startOnlineNavigation(statsWindow, ses);
        }
        return;
      }
      return;
    }
    if (url.startsWith('data:') || url.startsWith('file:') || isJetPhotosHost(url) || isCloudflareChallengeHost(url)) return;
    if (/^https?:\/\//i.test(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  statsWindow.on('close', () => {
    clearInterval(snapTimer);
    syncFromOnlineWindow(statsWindow, lastSnapSig);
    persistAllStatsCookies().catch(() => {});
    if (fr24Window && !fr24Window.isDestroyed()) {
      try { fr24Window.destroy(); } catch { /* ignore */ }
      fr24Window = null;
    }
  });

  statsWindow.on('closed', () => {
    clearInterval(snapTimer);
    statsWindow = null;
  });

  // 启动策略：先把指纹对齐到同内核 Edge（避免首个请求带 Electron UA 被 Cloudflare 标记），
  // 再决定：若本地已有完整缓存快照则停在瑞士航电过渡页供选择；无缓存时直接在线连接
  (async () => {
    await applyEdgeProfile(statsWindow, { bootstrap: true });
    if (!statsWindow || statsWindow.isDestroyed()) return;
    const snaps = listSnapshots();
    if (snaps.length > 0) {
      statsWindow.loadURL(buildChoiceBootHtml(getProxyMode(), snaps));
    } else {
      startOnlineNavigation(statsWindow, ses);
    }
  })();

  return statsWindow;
}

function closeStatsWindow() {
  if (fr24Window && !fr24Window.isDestroyed()) {
    try { fr24Window.destroy(); } catch { /* ignore */ }
    fr24Window = null;
  }
  if (statsWindow && !statsWindow.isDestroyed()) {
    statsWindow.close();
  }
}

function isStatsWindowOpen() {
  return !!(statsWindow && !statsWindow.isDestroyed());
}

module.exports = {
  STATS_PARTITION,
  STATS_AUTH_SITES,
  openStatsWindow,
  closeStatsWindow,
  isStatsWindowOpen,
  setAppTheme,
  getEngineInfo,
  persistAllStatsCookies,
  clearStatsCookies,
  sanitizeStatsCookies,
  saveCredential,
  loadCredential,
  listSavedAccounts,
  clearCredentials,
  getProxyMode,
  setProxyMode,
  onProxyModeChange,
  getLastPhotographerId,
  savePhotographerId,
  listSnapshots,
  writeSnapshot,
  getCacheInfo,
  clearCache
};
