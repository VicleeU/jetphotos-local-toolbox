'use strict';

/**
 * 原文件直传上传模块 · 完全独立的 Electron 子模块
 * ------------------------------------------------------------
 * 与「图片试车台」审图逻辑及「JP 统计台」完全解耦：
 *  - 支持 JetPhotos（jetphotos.com）、Planespotters.net（planespotters.net）、Airplane-Pictures（airplane-pictures.net）、
 *    TOGAphotos（togaphotos.com）与 XZphotos（xzphotos.cn），站点清单见 ./sites.js
 *  - 独立持久化会话分区（persist:jp-upload），一次登录长期保持
 *  - 内置窗口沿用 Chromium 引擎，但对外呈现为同版本 Microsoft Edge 的正常浏览器指纹
 *    （UA / UA-CH / Accept-Language 经 CDP 原生覆盖，HTTP 头由会话级钩子补齐），
 *    避免 Cloudflare 识别出 Electron 内置浏览器而反复风控
 *  - 自动检测登录态与上传页路由（内置候选路由 + 实时 DOM 导航发现），登录后自动跳转上传页
 *  - 通过 Chromium 原生 CDP DOM.setFileInputFiles 直接挂载本地磁盘原文件路径：
 *    0 压缩、0 重编码、0 裁切，EXIF / ICC / 字节流 100% 逐字节原样上传
 */

const { app, BrowserWindow, WebContentsView, Menu, safeStorage, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const jpAdBlock = require('../jp-adblock');

const UPLOAD_PARTITION = 'persist:jp-upload';
const TOOLBAR_H = 44;
const SESSION_COOKIE_TTL_SEC = 30 * 24 * 60 * 60; // 30 天持久有效期

/* ---------- 内置浏览器指纹归一化（Chromium 引擎 → 同源 Microsoft Edge 指纹） ----------
 * Electron 默认 UA 带 Electron/xx 且默认不发送 sec-ch-ua 请求头，Cloudflare 会直接判定为
 * 内置浏览器/自动化环境并持续风控。这里不换引擎（保证页面能力与 Chromium 134 一致），
 * 只把品牌层指纹对齐到同一 Chromium 版本的 Edge：
 *   1) CDP Emulation.setUserAgentOverride 原生覆盖 navigator.userAgent / userAgentData /
 *      navigator.languages（不是页面内 JS 猴补丁，无痕、不会被 toString 检出）；
 *   2) 会话级 onBeforeSendHeaders 补齐 sec-ch-ua / sec-ch-ua-mobile / sec-ch-ua-platform
 *      并按真实浏览器顺序重排导航请求头。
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

let uploadHeaderHookInstalled = false;

function installUploadHeaderHook(ses) {
  if (uploadHeaderHookInstalled) return;
  uploadHeaderHookInstalled = true;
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
 * 给上传窗口套上 Edge 品牌指纹（保持调试器常驻以维持覆盖；页面导航后覆盖依然生效）。
 * bootstrap=true 用于刚创建的空窗口：先载入 about:blank 让 CDP 目标就绪，再覆盖。
 */
async function applyEdgeProfile(target, opts) {
  const wc = target && target.webContents ? target.webContents : target;
  if (!wc || wc.isDestroyed()) return false;
  const options = opts || {};
  if (options.bootstrap) {
    try { await wc.loadURL('about:blank'); } catch {}
    if (wc.isDestroyed()) return false;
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

const { SITES } = require('./sites');

const uploadWindows = new Map(); // siteId -> { win, state }
let prefsCache = null;
const modeListeners = new Set();
const statusListeners = new Set();
let lastActiveSiteId = null;

function getPrefsPath() {
  return path.join(app.getPath('userData'), 'jp-upload-prefs.json');
}

function getCredsPath() {
  return path.join(app.getPath('userData'), 'jp-upload-creds.json');
}

function getPartitionDir() {
  return path.join(app.getPath('userData'), 'Partitions', 'jp-upload');
}

/* ---------- 第一重：白名单站点会话 Cookie 自动转持久 + 强制刷盘 ---------- */
let cookieHookInstalled = false;
const promotingCookies = new Set();

function isUploadCookieHost(domain) {
  const host = String(domain || '').replace(/^\./, '').toLowerCase();
  if (!host) return false;
  return Object.values(SITES).some((s) => s.hostRe.test(host));
}

async function promoteSessionCookie(ses, cookie) {
  if (!ses || !cookie || !cookie.session || !isUploadCookieHost(cookie.domain)) return false;
  const key = `${cookie.domain}|${cookie.path || '/'}|${cookie.name}`;
  if (promotingCookies.has(key)) return false;
  promotingCookies.add(key);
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
    setTimeout(() => promotingCookies.delete(key), 600);
  }
}

function installSessionCookiePersistence(ses) {
  if (cookieHookInstalled || !ses) return;
  cookieHookInstalled = true;
  ses.cookies.on('changed', (_event, cookie, _cause, removed) => {
    if (removed || !cookie || !cookie.session) return;
    if (!isUploadCookieHost(cookie.domain)) return;
    promoteSessionCookie(ses, cookie).catch(() => {});
  });
}

async function persistAllUploadCookies() {
  try {
    const ses = session.fromPartition(UPLOAD_PARTITION);
    const all = await ses.cookies.get({});
    for (const c of all) {
      if (c && c.session && isUploadCookieHost(c.domain)) {
        await promoteSessionCookie(ses, c);
      }
    }
    await ses.cookies.flushStore();
    ses.flushStorageData();
  } catch {
    // ignore
  }
}

/* ---------- 第二重：macOS 钥匙串（safeStorage）加密凭据存储 ---------- */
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
  if (!siteId || !SITES[siteId]) return false;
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
  if (!siteId || !SITES[siteId]) return null;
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
    // 临时签名变化导致钥匙串无法解密时静默返回 null，待用户重新登录后自动覆盖
  }
  return null;
}

function listSavedAccounts() {
  const doc = readCredsFile();
  const out = [];
  for (const id of Object.keys(SITES)) {
    const slot = doc.sites && doc.sites[id];
    if (slot && slot.cipher) {
      out.push({
        siteId: id,
        label: SITES[id].label,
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

/* 登录页凭据监听（只读页面用户输入，在登录成功后由主进程加密保存） */
const ARM_LOGIN_CAPTURE_SCRIPT = `(function(){
  try {
    function findLoginFields(){
      var pwds = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
      var pwd = pwds.find(function(el){ var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || pwds[0] || null;
      if (!pwd) return null;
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
      return { user: user, pwd: pwd, form: form };
    }
    function snapshot(){
      var f = findLoginFields();
      if (!f || !f.user || !f.pwd) return null;
      var u = String(f.user.value || '').trim();
      var p = String(f.pwd.value || '');
      if (u && p) window.__jpPendingCred = { user: u, pass: p };
      return window.__jpPendingCred || null;
    }
    if (!window.__jpCredCaptureArmed) {
      window.__jpCredCaptureArmed = true;
      document.addEventListener('input', snapshot, true);
      document.addEventListener('change', snapshot, true);
      document.addEventListener('submit', snapshot, true);
    }
    return snapshot();
  } catch (e) {
    return null;
  }
})()`;

/* 上传页注册号 & 机场 ICAO 四字代码自动填充（不覆盖用户已手填的内容） */
function buildUploadMetaAutofillScript(reg, airport) {
  return `(function(REG, APT){
    try {
      function isVisibleTextInput(el){
        if (!el || el.disabled || el.readOnly) return false;
        var t = String(el.type || 'text').toLowerCase();
        if (t !== 'text' && t !== 'search' && t !== '') return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      function contextText(el){
        var parts = [
          el.name || '', el.id || '', el.placeholder || '',
          el.getAttribute('aria-label') || '', el.title || ''
        ];
        if (el.id) {
          var l = document.querySelector('label[for="' + el.id.replace(/"/g, '\\\\"') + '"]');
          if (l) parts.push(l.textContent || '');
        }
        var lbl = el.closest('label');
        if (lbl) parts.push(lbl.textContent || '');
        var cell = el.closest('td, th, .form-group, .field, .input-group, div');
        if (cell) {
          var ct = String(cell.textContent || '').replace(/\\s+/g, ' ').trim();
          if (ct.length <= 120) parts.push(ct);
          var prev = cell.previousElementSibling;
          if (prev) {
            var pt = String(prev.textContent || '').replace(/\\s+/g, ' ').trim();
            if (pt.length <= 120) parts.push(pt);
          }
        }
        /* Element Plus / Ant Design 等组件库：label 与输入框不在同一层，需回溯表单项容器取标签文字 */
        var formItem = el.closest('.el-form-item, .form-item, .ant-form-item, .layui-form-item');
        if (formItem) {
          var fiLabel = formItem.querySelector('label, .el-form-item__label, .form-label');
          if (fiLabel) parts.push(fiLabel.textContent || '');
          var fiAria = formItem.querySelector('[aria-label]');
          if (fiAria) parts.push(fiAria.getAttribute('aria-label') || '');
        }
        return parts.join(' ').toLowerCase();
      }
      var inputs = Array.prototype.slice.call(document.querySelectorAll('input')).filter(isVisibleTextInput);
      var nativeSet = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      function fill(el, val){
        if (nativeSet) nativeSet.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      var regEl = null, regScore = 0;
      var aptEl = null, aptScore = 0;
      for (var i = 0; i < inputs.length; i++) {
        var el = inputs[i];
        var sig = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '')).toLowerCase();
        var ctx = contextText(el);
        if (/search|filter|query|email|user|pass|captcha|date|serial|cn|msn|remark|comment|caption|搜索|关键词|筛选|查找/.test(sig)) continue;
        /* 按非字母数字切词：autofill_registration / ac_reg 这类带下划线的 name 在 \\b 边界下匹配不到 */
        var toks = ' ' + sig.replace(/[^a-z0-9]+/g, ' ') + ' ';
        var isAutofill = toks.indexOf(' autofill ') >= 0;

        if (REG) {
          var rs = 0;
          if (/\\breg(istration)?\\b|ac_?reg|photo_?reg|tail/.test(sig) ||
              toks.indexOf(' reg ') >= 0 || toks.indexOf(' registration ') >= 0 || toks.indexOf(' tail ') >= 0) rs += 30;
          else if (/registration|注册号/.test(ctx)) rs += 20;
          if (/airport|icao|iata|location/.test(sig)) rs = 0;
          /* 站点自带的「自动填充」行（如 Airplane-Pictures 的 autofill_registration / autofill_airport）
             优先于下方详情表单里的同名字段（详情里的 registration 是给 Get details 回填用的） */
          if (isAutofill && rs > 0) rs += 20;
          if (rs > regScore) { regScore = rs; regEl = el; }
        }
        if (APT) {
          var as = 0;
          if (/airport|icao|iata|loc_?code|location/.test(sig) || toks.indexOf(' airport ') >= 0) as += 30;
          else if (/airport\\s*code|3 or 4 letter airport|\\bicao\\b|\\bairport\\b|\\blocation\\b/.test(ctx)) as += 20;
          if (/\\breg(istration)?\\b/.test(sig)) as = 0;
          if (isAutofill && as > 0) as += 20;
          if (as > aptScore) { aptScore = as; aptEl = el; }
        }
      }

      var regFilled = false, aptFilled = false;
      if (REG && regEl && !String(regEl.value || '').trim()) {
        fill(regEl, REG);
        regFilled = true;
      }
      if (APT && aptEl && aptEl !== regEl && !String(aptEl.value || '').trim()) {
        fill(aptEl, APT);
        aptFilled = true;
      }
      return {
        regFound: !!regEl,
        aptFound: !!aptEl,
        regFilled: regFilled,
        aptFilled: aptFilled
      };
    } catch (e) {
      return { regFound: false, aptFound: false, regFilled: false, aptFilled: false };
    }
  })(${JSON.stringify(reg || '')}, ${JSON.stringify(airport || '')})`;
}

/* 按按钮文字匹配并点击页面上的站点自带按钮（如 TOGAphotos 的「自动填充」） */
function buildClickByTextScript(reSrc) {
  return `(function(){
    try {
      var re = new RegExp(${JSON.stringify(reSrc)}, 'i');
      var btns = Array.prototype.slice.call(document.querySelectorAll('button, a, input[type="button"], input[type="submit"]'));
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.disabled) continue;
        var r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        var txt = String(b.tagName === 'INPUT' ? (b.value || '') : (b.textContent || '')).replace(/\\s+/g, ' ').trim();
        if (!re.test(txt)) continue;
        b.scrollIntoView({ block: 'center' });
        b.click();
        return true;
      }
      return false;
    } catch (e) { return false; }
  })()`;
}

async function tryAutofillUploadMeta(entry, currentUrl, force) {
  if (!entry || !entry.state) return null;
  const { state } = entry;
  if (!state.registration && !state.airport) return null;
  const wc = getEntryWc(entry);
  if (!wc) return null;
  const urlKey = normalizeUrlKey(currentUrl || wc.getURL(), true);
  if (!force && state.metaFilledUrls && state.metaFilledUrls.has(urlKey)) return null;
  const res = await wc.executeJavaScript(
    buildUploadMetaAutofillScript(state.registration, state.airport),
    false
  ).catch(() => null);
  if (res && (res.regFilled || res.aptFilled || res.regFound || res.aptFound)) {
    if (state.metaFilledUrls) state.metaFilledUrls.add(urlKey);
  }
  /* 部分站点（如 TOGAphotos）填完注册号后需点击站点自带「自动填充」才会补全机型/航司/MSN */
  const site = SITES[state.siteId];
  if (res && res.regFilled && site && site.afterMetaFillClickRe) {
    const clicked = await wc.executeJavaScript(buildClickByTextScript(site.afterMetaFillClickRe), false).catch(() => false);
    if (clicked) res.siteAutofillClicked = true;
  }
  return res;
}

/* 登录页自动填充（填充账号、密码并勾选 Remember me，不自动点提交，兼容验证码/2FA） */
function buildAutofillScript(user, pass) {
  return `(function(U, P){
    try {
      var pwds = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
      var pwd = pwds.find(function(el){ var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || pwds[0] || null;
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
      var rememberChecked = false;
      for (var j = 0; j < cbs.length; j++) {
        var cb = cbs[j];
        var lbl = (cb.id && document.querySelector('label[for="' + cb.id + '"]')) || cb.closest('label');
        var sig2 = ((cb.name || '') + ' ' + (cb.id || '') + ' ' + (lbl ? lbl.textContent : '')).toLowerCase();
        if (/remember|keep|stay|persist|auto/.test(sig2)) {
          if (!cb.checked) {
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
          }
          rememberChecked = true;
          break;
        }
      }
      window.__jpPendingCred = { user: U, pass: P };
      return { filled: true, rememberChecked: rememberChecked };
    } catch (e) {
      return { filled: false };
    }
  })(${JSON.stringify(user)}, ${JSON.stringify(pass)})`;
}

function loadPrefs() {
  if (prefsCache) return prefsCache;
  const data = { proxyMode: 'system' };
  try {
    const raw = fs.readFileSync(getPrefsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.proxyMode === 'direct' || parsed.proxyMode === 'system')) {
      data.proxyMode = parsed.proxyMode;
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

function onProxyModeChange(fn) {
  if (typeof fn === 'function') modeListeners.add(fn);
}

function onUploadStatus(fn) {
  if (typeof fn === 'function') statusListeners.add(fn);
}

function emitStatus(payload) {
  for (const fn of statusListeners) {
    try { fn(payload); } catch {}
  }
}

function formatBytes(b) {
  const n = Number(b) || 0;
  if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function getDirSizeBytes(dirPath) {
  let total = 0;
  try {
    if (!fs.existsSync(dirPath)) return 0;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      try {
        if (ent.isDirectory()) total += getDirSizeBytes(full);
        else if (ent.isFile()) total += fs.statSync(full).size || 0;
      } catch {}
    }
  } catch {}
  return total;
}

async function applyProxyConfig(ses, forceResetSystem) {
  const mode = getProxyMode();
  if (mode === 'direct') {
    await ses.setProxy({ mode: 'direct' });
  } else if (forceResetSystem) {
    await ses.setProxy({ mode: 'system' });
  }
}

function getEntryWc(entry) {
  if (!entry) return null;
  if (entry.view && entry.view.webContents && !entry.view.webContents.isDestroyed()) {
    return entry.view.webContents;
  }
  if (entry.win && !entry.win.isDestroyed() && entry.win.webContents && !entry.win.webContents.isDestroyed()) {
    return entry.win.webContents;
  }
  return null;
}

let currentAppTheme = 'swiss-avionics';

function setAppTheme(themeId) {
  currentAppTheme = (themeId === 'clear-daylight') ? 'clear-daylight' : 'swiss-avionics';
  for (const entry of uploadWindows.values()) {
    if (!entry || !entry.win || entry.win.isDestroyed()) continue;
    try {
      entry.win.setBackgroundColor(currentAppTheme === 'swiss-avionics' ? '#1b212a' : '#eef3fa');
      entry.win.webContents.executeJavaScript(
        `document.documentElement.setAttribute('data-theme', ${JSON.stringify(currentAppTheme)});`,
        true
      ).catch(() => {});
    } catch {}
  }
}

function buildToolbarHtml(siteLabel, fileName) {
  const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html data-theme="${currentAppTheme}"><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0;user-select:none;-webkit-user-select:none}
html,body{width:100%;height:${TOOLBAR_H}px;overflow:hidden;background:#1b212a;color:#e6ecf2;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;-webkit-font-smoothing:antialiased}
.bar{position:relative;display:flex;align-items:center;gap:12px;height:${TOOLBAR_H}px;padding:0 14px 0 11px;border-left:3px solid #f5c518;border-bottom:1px solid rgba(255,255,255,.09);background:linear-gradient(180deg,#202731 0%,#191f28 100%)}
.navgrp{display:flex;align-items:center;gap:6px;flex:none}
.navpair{display:inline-flex;align-items:center;height:28px;border-radius:6px;background:rgba(255,255,255,.055);border:1px solid rgba(255,255,255,.10);overflow:hidden}
.nbtn{width:32px;height:26px;border:0;background:transparent;color:#dde5ee;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background .15s ease,color .15s ease,transform .12s ease}
.navpair .nbtn:first-child{border-right:1px solid rgba(255,255,255,.08)}
.nbtn-r{width:30px;height:28px;border-radius:6px;background:rgba(255,255,255,.055);border:1px solid rgba(255,255,255,.10)}
.nbtn:hover:not(:disabled){background:rgba(255,255,255,.12);color:#ffffff}
.nbtn-r:hover:not(:disabled){border-color:rgba(245,197,24,.45);color:#f5c518}
.nbtn:active:not(:disabled){background:rgba(255,255,255,.18)}
.nbtn:active:not(:disabled) svg{transform:scale(.88)}
.nbtn:disabled{opacity:.28;cursor:default}
.nbtn svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:1.85;stroke-linecap:round;stroke-linejoin:round;transition:transform .14s ease}
.nbtn-r.loading svg{animation:spin .85s linear infinite}
@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
.urlbox{flex:1;min-width:160px;height:28px;padding:0 11px;background:rgba(10,13,18,.34);border:1px solid rgba(255,255,255,.09);border-radius:6px;display:flex;align-items:center;gap:7px;overflow:hidden}
.url-ico{width:12px;height:12px;flex:none;color:#7e8b9a;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.url-ico.sec{color:#34d399}
.url-txt{flex:1;min-width:0;font-size:12px;line-height:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#8e9baa}
.url-txt .uh{color:#e6ecf2;font-weight:500}
.url-txt .up{color:#8b98a8}
.meta{flex:none;max-width:290px;height:28px;padding:0 10px 0 9px;border-radius:6px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09);display:inline-flex;align-items:center;gap:7px;font-size:11.5px;overflow:hidden;white-space:nowrap}
.meta-dot{width:6px;height:6px;border-radius:50%;flex:none;background:#f5c518}
.meta.done .meta-dot{background:#22c55e}
.meta-site{color:#f5c518;font-weight:700;flex:none}
.meta.done .meta-site{color:#4ade80}
.meta-sep{color:rgba(255,255,255,.25);flex:none}
.meta-file{color:#cbd5e1;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.loadbar{position:absolute;left:0;right:0;bottom:0;height:2px;background:transparent;overflow:hidden;pointer-events:none}
.loadbar i{display:block;height:100%;width:36%;background:#f5c518;opacity:0;transform:translateX(-100%)}
.loadbar.on i{opacity:.9;animation:indet 1.15s ease-in-out infinite}
@keyframes indet{0%{transform:translateX(-110%)}100%{transform:translateX(380%)}}
/* ── 晴空琉璃 (Clear Daylight) 液态玻璃工具栏 ── */
html[data-theme="clear-daylight"],html[data-theme="clear-daylight"] body{background:#eef3fa;color:#0f172a}
html[data-theme="clear-daylight"] .bar{
  padding:0 14px;border-left:0;
  border-bottom:1px solid rgba(15,23,42,.10);
  background:linear-gradient(180deg,rgba(248,251,255,.98) 0%,rgba(235,241,249,.98) 100%);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.92);
}
html[data-theme="clear-daylight"] .navpair,
html[data-theme="clear-daylight"] .nbtn-r{
  border-radius:999px;
  background:rgba(255,255,255,.88);
  border:1px solid rgba(15,23,42,.12);
  box-shadow:0 .5px 1px rgba(15,23,42,.06);
}
html[data-theme="clear-daylight"] .nbtn{color:#3c4a5e}
html[data-theme="clear-daylight"] .navpair .nbtn:first-child{border-right:1px solid rgba(15,23,42,.09)}
html[data-theme="clear-daylight"] .nbtn:hover:not(:disabled){background:rgba(15,23,42,.07);color:#0f172a}
html[data-theme="clear-daylight"] .nbtn-r:hover:not(:disabled){background:#ffffff;border-color:rgba(15,23,42,.20);color:#0f172a}
html[data-theme="clear-daylight"] .nbtn:active:not(:disabled){background:rgba(15,23,42,.12)}
html[data-theme="clear-daylight"] .urlbox{
  border-radius:999px;padding:0 13px;
  background:rgba(255,255,255,.88);
  border:1px solid rgba(15,23,42,.11);
  box-shadow:none;
}
html[data-theme="clear-daylight"] .url-ico{color:#6d7b90}
html[data-theme="clear-daylight"] .url-ico.sec{color:#15803d}
html[data-theme="clear-daylight"] .url-txt{color:#6d7b90}
html[data-theme="clear-daylight"] .url-txt .uh{color:#0f172a;font-weight:600}
html[data-theme="clear-daylight"] .url-txt .up{color:#64748b}
html[data-theme="clear-daylight"] .meta{
  border-radius:999px;padding:0 11px 0 9px;
  background:rgba(255,255,255,.88);
  border:1px solid rgba(15,23,42,.11);
  box-shadow:0 .5px 1px rgba(15,23,42,.05);
}
html[data-theme="clear-daylight"] .meta-dot{background:#007aff}
html[data-theme="clear-daylight"] .meta.done .meta-dot{background:#16a34a}
html[data-theme="clear-daylight"] .meta-site{color:#007aff}
html[data-theme="clear-daylight"] .meta.done .meta-site{color:#15803d}
html[data-theme="clear-daylight"] .meta-sep{color:rgba(15,23,42,.22)}
html[data-theme="clear-daylight"] .meta-file{color:#3c4a5e}
html[data-theme="clear-daylight"] .loadbar i{background:#007aff}
</style></head><body>
<div class="bar">
  <div class="navgrp">
    <div class="navpair">
      <button class="nbtn" id="btnBack" title="返回上一页 (${IS_WIN ? 'Ctrl+[' : '⌘['})" disabled><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></button>
      <button class="nbtn" id="btnFwd" title="前进下一页 (${IS_WIN ? 'Ctrl+]' : '⌘]'})" disabled><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg></button>
    </div>
    <button class="nbtn nbtn-r" id="btnReload" title="刷新当前页面 (${IS_WIN ? 'Ctrl+R' : '⌘R'})"><svg viewBox="0 0 24 24"><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6.02"/><path d="M20.5 3.5v5.5h-5.5"/></svg></button>
  </div>
  <div class="urlbox" id="urlBox">
    <svg class="url-ico" id="urlIco" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
    <div class="url-txt" id="navUrl">正在连接…</div>
  </div>
  <div class="meta" id="navMetaBox">
    <i class="meta-dot"></i>
    <span class="meta-site" id="navSite">${escHtml(siteLabel)}</span>
    <span class="meta-sep">·</span>
    <span class="meta-file" id="navFile">${escHtml(fileName)}</span>
  </div>
  <div class="loadbar" id="loadBar"><i></i></div>
</div>
<script>
function go(act){ window.location.href = 'https://jpnav.local/' + act; }
document.getElementById('btnBack').addEventListener('click', function(){ if(!this.disabled) go('back'); });
document.getElementById('btnFwd').addEventListener('click', function(){ if(!this.disabled) go('forward'); });
document.getElementById('btnReload').addEventListener('click', function(){ go('reload'); });
window.__setNav = function(st){
  if(!st) return;
  var b = document.getElementById('btnBack');
  var f = document.getElementById('btnFwd');
  var r = document.getElementById('btnReload');
  var u = document.getElementById('navUrl');
  var ico = document.getElementById('urlIco');
  var lb = document.getElementById('loadBar');
  var mb = document.getElementById('navMetaBox');
  var ms = document.getElementById('navSite');
  var mf = document.getElementById('navFile');
  if(b) b.disabled = !st.canBack;
  if(f) f.disabled = !st.canForward;
  if(r) r.classList.toggle('loading', !!st.loading);
  if(lb) lb.classList.toggle('on', !!st.loading);
  if(u && typeof st.url === 'string'){
    var raw = st.url || '';
    u.title = raw;
    try{
      var p = new URL(raw);
      if(ico) ico.classList.toggle('sec', p.protocol === 'https:');
      var tail = (p.pathname === '/' ? '' : p.pathname) + p.search;
      u.innerHTML = '';
      var s1 = document.createElement('span'); s1.className = 'uh'; s1.textContent = p.host;
      var s2 = document.createElement('span'); s2.className = 'up'; s2.textContent = tail;
      u.appendChild(s1); u.appendChild(s2);
    }catch(_e){
      if(ico) ico.classList.remove('sec');
      u.textContent = raw || '正在连接…';
    }
  }
  if(mb) mb.classList.toggle('done', !!st.injected);
  if(ms && typeof st.site === 'string') ms.textContent = st.injected ? ('已填入 · ' + st.site) : st.site;
  if(mf && typeof st.file === 'string'){ mf.textContent = st.file; mf.title = st.file; }
};
</script></body></html>`;
}

function canNavigateBack(wc) {
  if (!wc || wc.isDestroyed()) return false;
  if (wc.navigationHistory) {
    const idx = wc.navigationHistory.getActiveIndex();
    if (idx <= 0) return false;
    const prev = wc.navigationHistory.getEntryAtIndex(idx - 1);
    return !!(prev && prev.url && prev.url !== 'about:blank');
  }
  return !!wc.canGoBack();
}

function syncToolbar(entry) {
  if (!entry || !entry.win || entry.win.isDestroyed()) return;
  const wc = getEntryWc(entry);
  if (!wc) return;
  const site = SITES[entry.state.siteId];
  const canBack = canNavigateBack(wc);
  const canForward = wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
  const loading = typeof wc.isLoading === 'function' ? wc.isLoading() : false;
  const rawUrl = wc.getURL() || '';
  const displayUrl = rawUrl && rawUrl !== 'about:blank' ? rawUrl : '正在连接…';
  const payload = JSON.stringify({
    canBack: !!canBack,
    canForward: !!canForward,
    loading: !!loading,
    url: displayUrl,
    site: site ? site.label : '',
    file: entry.state.fileName || '',
    injected: !!entry.state.injected
  });
  entry.win.webContents.executeJavaScript(`window.__setNav && window.__setNav(${payload});`, false).catch(() => {});
}

function layoutUploadView(entry) {
  if (!entry || !entry.win || entry.win.isDestroyed() || !entry.view) return;
  const b = entry.win.getContentBounds();
  const w = Math.max(200, b.width);
  const h = Math.max(120, b.height - TOOLBAR_H);
  entry.view.setBounds({ x: 0, y: TOOLBAR_H, width: w, height: h });
}

async function setProxyMode(mode, reloadOpen) {
  const next = mode === 'direct' ? 'direct' : 'system';
  const prev = getProxyMode();
  loadPrefs().proxyMode = next;
  writePrefs();
  if (next !== prev || reloadOpen) {
    try {
      const ses = session.fromPartition(UPLOAD_PARTITION);
      await applyProxyConfig(ses, true);
    } catch {}
    if (reloadOpen) {
      for (const entry of uploadWindows.values()) {
        const wc = getEntryWc(entry);
        if (wc) {
          try { wc.reloadIgnoringCache(); } catch {}
        }
      }
    }
  }
  for (const fn of modeListeners) {
    try { fn(next); } catch {}
  }
  return next;
}

function validateOriginalFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, error: '当前照片缺少本地原文件路径，请打开本地原图后再上传' };
  }
  const resolved = path.resolve(filePath);
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 0) {
      return { ok: false, error: '本地原文件不存在或为空：' + path.basename(resolved) };
    }
    return {
      ok: true,
      filePath: resolved,
      fileName: path.basename(resolved),
      sizeBytes: st.size
    };
  } catch {
    return { ok: false, error: '无法读取本地原文件，可能已被移动或删除' };
  }
}

/* ---------- 页面只读探测脚本（不修改任何 DOM，兼容 Cloudflare） ---------- */
function buildInspectScript(site) {
  const uploadPathReSrc = site.uploadPathRe.source;
  const loginPathReSrc = site.loginPathRe.source;
  const hostReSrc = site.hostRe.source;
  return `(function(){
    try {
      var href = String(location.href || '');
      var pathname = String(location.pathname || '');
      var title = String(document.title || '');
      var body = document.body;
      var text = body ? String(body.innerText || '').slice(0, 2600) : '';
      var isChallenge = (
        /just a moment|attention required|checking your browser|security check|verify you are human|please wait|ddos-guard|access denied|you have been blocked/i.test(title + '\\n' + text) ||
        /正在进行安全验证|正在验证您是否是真人|安全检查|请稍候/.test(title + '\\n' + text) ||
        !!document.querySelector('#challenge-form, #challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"], script[src*="/cdn-cgi/challenge-platform/"]')
      );
      if (isChallenge) {
        return { url: href, pathname: pathname, title: title, readyState: document.readyState, isChallenge: true };
      }

      var uploadPathRe = new RegExp(${JSON.stringify(uploadPathReSrc)}, 'i');
      var loginPathRe = new RegExp(${JSON.stringify(loginPathReSrc)}, 'i');
      var hostRe = new RegExp(${JSON.stringify(hostReSrc)}, 'i');

      var h1 = document.querySelector('h1');
      var h1Text = h1 ? String(h1.innerText || '') : '';
      var is404 = /\\b404\\b|page not found|not found/i.test(title) || /^\\s*404\\b|page not found/i.test(h1Text);

      var pwdInputs = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
      var hasVisiblePwd = pwdInputs.some(function(el){
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      var isLogin = loginPathRe.test(pathname) || hasVisiblePwd;

      /* 查找页面中可用于照片上传的 <input type="file">（支持普通与 Dropzone 隐藏上传框）
       * 2026-12 JetPhotos 改版：页面同时存在两个 file input——
       *   a) 拖拽区真实输入框 input[aria-label="Choose a photo"].sr-only（React onChange 驱动挂载、预检、预约与直传）
       *   b) 隐藏的表单占位 input#uploadFormPhoto[hidden][name=photo]（仅提交占位，页面状态不认）
       * 旧的按 name/id 打分把隐藏占位排到最前，导致文件挂上去页面毫无反应；这里优先可见/带无障碍标签的输入框，
       * 对 hidden / 无渲染盒的占位输入框大幅降分。 */
      var fileInputs = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
      var scored = [];
      for (var i = 0; i < fileInputs.length; i++) {
        var inp = fileInputs[i];
        if (inp.disabled) continue;
        var sig = ((inp.name || '') + ' ' + (inp.id || '') + ' ' + (inp.className || '') + ' ' + (inp.accept || '')).toLowerCase();
        if (/avatar|profile|icon|banner|cover/.test(sig)) continue;
        var score = 10;
        if (/image|jpg|jpeg/.test((inp.accept || '').toLowerCase())) score += 20;
        if (/dz-hidden-input|dropzone|photo|upload|file/.test(sig)) score += 15;
        var aria = String(inp.getAttribute('aria-label') || '').toLowerCase();
        if (/photo|image|picture|upload|choose|select/.test(aria)) score += 25;
        var hiddenAttr = !!(inp.hidden || inp.hasAttribute('hidden'));
        var rects = 0;
        try { rects = inp.getClientRects ? inp.getClientRects().length : 0; } catch (e) {}
        if (hiddenAttr || (!rects && inp.offsetParent === null)) score -= 60;
        if (uploadPathRe.test(pathname)) score += 20;
        scored.push({ el: inp, score: score, count: (inp.files && inp.files.length) || 0 });
      }
      scored.sort(function(a, b){ return b.score - a.score; });
      var best = scored.length ? scored[0] : null;

      /* 检测上传前须知页的确认/下一步按钮（如 Airplane-Pictures 底部的 "Go to the photo upload page"） */
      var continueUploadUrl = '';
      var hasContinueUploadBtn = false;
      var ctaRe = /go\\s+to\\s+(the\\s+)?photo\\s+upload\\s+page|continue\\s+to\\s+(the\\s+)?upload|proceed\\s+to\\s+upload/i;
      var ctas = Array.prototype.slice.call(document.querySelectorAll('a, button, input[type="submit"], input[type="button"]'));
      for (var k = 0; k < ctas.length; k++) {
        var el = ctas[k];
        if (el.disabled) continue;
        var label = String(el.tagName === 'INPUT' ? (el.value || '') : (el.textContent || '')).replace(/\\s+/g, ' ').trim();
        if (!ctaRe.test(label)) continue;
        if (el.tagName === 'A') {
          var chref = el.getAttribute('href') || '';
          if (chref && !chref.startsWith('#') && !chref.startsWith('javascript:')) {
            try {
              var cabs = new URL(chref, href).href;
              var cu = new URL(cabs);
              if (hostRe.test(cu.hostname)) {
                continueUploadUrl = cabs;
                break;
              }
            } catch {}
          }
        }
        hasContinueUploadBtn = true;
        break;
      }

      /* 判断登录态并从当前页面导航动态发现上传入口链接 */
      var links = Array.prototype.slice.call(document.querySelectorAll('a[href]'));
      var isLoggedIn = false;
      var discoveredUploadUrl = '';
      for (var j = 0; j < links.length; j++) {
        var a = links[j];
        var rawHref = a.getAttribute('href') || '';
        if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('#')) continue;
        var abs = '';
        try { abs = new URL(rawHref, href).href; } catch { continue; }
        var u = null;
        try { u = new URL(abs); } catch { continue; }
        if (!hostRe.test(u.hostname)) continue;
        var lp = (u.pathname + u.search).toLowerCase();
        var lt = String(a.textContent || '').trim().toLowerCase();
        if (/logout|signout|sign-out|log-out/.test(lp) || /\\b(log\\s*out|sign\\s*out)\\b/.test(lt)) {
          isLoggedIn = true;
        }
        if (!discoveredUploadUrl) {
          var isUploadHref = /\\/(addphotos|upload|upload[-_]?photo|photo[-_]?upload|photos\\/upload|user\\/upload)(\\/|\\.php|$|\\?)/.test(lp);
          var isUploadText = /upload\\s*(your\\s*)?photo|add\\s*photo/.test(lt);
          var isNoise = /guideline|faq|help|queue|rule|term|reject|forum|blog/.test(lp + ' ' + lt);
          if ((isUploadHref || isUploadText) && !isNoise) {
            discoveredUploadUrl = abs;
          }
        }
      }

      /* Airplane-Pictures 专属：检测 Auto-fill 的 "Get details" 按钮并在点击后再自动挂载原图 */
      var hasGetDetailsBtn = false;
      var apDetailsFromReload = false;
      var apDetailsClickedInPage = false;
      var apDetailsClickTs = 0;
      var apDetailsPopulated = false;
      if (${site.waitForGetDetails ? 'true' : 'false'}) {
        var gdRe = /get\\s+details?/i;
        var gdBtns = Array.prototype.slice.call(document.querySelectorAll('button, input[type="submit"], input[type="button"], a'));
        var gdEl = null;
        for (var g = 0; g < gdBtns.length; g++) {
          var b = gdBtns[g];
          var txt = String(b.tagName === 'INPUT' ? (b.value || '') : (b.textContent || '')).replace(/\\s+/g, ' ').trim();
          if (gdRe.test(txt)) { gdEl = b; hasGetDetailsBtn = true; break; }
        }
        if (gdEl && !window.__jpApGetDetailsArmed) {
          window.__jpApGetDetailsArmed = true;
          var markClick = function(){
            var ts = Date.now();
            window.__jpApDetailsClicked = true;
            window.__jpApDetailsClickTs = ts;
            try { sessionStorage.setItem('__jpApDetailsTs', String(ts)); } catch {}
          };
          gdEl.addEventListener('click', markClick, true);
          var gdForm = gdEl.form || gdEl.closest('form');
          if (gdForm) gdForm.addEventListener('submit', markClick, true);
        }
        apDetailsClickedInPage = !!window.__jpApDetailsClicked;
        apDetailsClickTs = Number(window.__jpApDetailsClickTs || 0);
        try {
          var savedTs = Number(sessionStorage.getItem('__jpApDetailsTs') || 0);
          if (savedTs > 0 && (Date.now() - savedTs) < 120000 && !apDetailsClickedInPage) {
            apDetailsFromReload = true;
          }
        } catch {}
        /* 检查表单里的下拉框（如 Manufacturer / Type / Airline）是否已有自动填充值 */
        var sels = Array.prototype.slice.call(document.querySelectorAll('select'));
        for (var s = 0; s < sels.length; s++) {
          var sel = sels[s];
          var sv = String(sel.value || '').trim();
          var stxt = (sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex])
            ? String(sel.options[sel.selectedIndex].text || '').trim() : '';
          if (sv && sv !== '0' && sv !== '-1' && sv !== '-' && stxt && stxt !== '-' && !/^select/i.test(stxt)) {
            apDetailsPopulated = true;
            break;
          }
        }
      }

      return {
        url: href,
        pathname: pathname,
        title: title,
        readyState: document.readyState,
        isChallenge: false,
        is404: is404,
        isLogin: isLogin,
        isUploadUrl: uploadPathRe.test(pathname),
        isLoggedIn: isLoggedIn,
        hasFileInput: !!best,
        fileInputHasFiles: best ? best.count > 0 : false,
        hasGetDetailsBtn: hasGetDetailsBtn,
        apDetailsFromReload: apDetailsFromReload,
        apDetailsClickedInPage: apDetailsClickedInPage,
        apDetailsClickTs: apDetailsClickTs,
        apDetailsPopulated: apDetailsPopulated,
        continueUploadUrl: continueUploadUrl,
        hasContinueUploadBtn: hasContinueUploadBtn,
        discoveredUploadUrl: discoveredUploadUrl
      };
    } catch (e) {
      return { error: String(e && e.message || e) };
    }
  })()`;
}

/* ---------- CDP 查找最佳 <input type="file"> 节点表达式 ---------- */
const FIND_BEST_FILE_INPUT_EXPR = `(function(){
  var list = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
  var best = null, bestScore = -Infinity;
  for (var i = 0; i < list.length; i++) {
    var inp = list[i];
    if (inp.disabled) continue;
    var sig = ((inp.name || '') + ' ' + (inp.id || '') + ' ' + (inp.className || '') + ' ' + (inp.accept || '')).toLowerCase();
    if (/avatar|profile|icon|banner|cover/.test(sig)) continue;
    var score = 10;
    if (/image|jpg|jpeg/.test((inp.accept || '').toLowerCase())) score += 20;
    if (/dz-hidden-input|dropzone|photo|upload|file/.test(sig)) score += 15;
    /* 2026-12 JetPhotos 改版：真实入口是带 aria-label="Choose a photo" 的拖拽区输入框；
     * 隐藏的 #uploadFormPhoto 只是表单占位（挂上去页面状态不认、还会污染后续提交）。 */
    var aria = String(inp.getAttribute ? (inp.getAttribute('aria-label') || '') : '').toLowerCase();
    if (/photo|image|picture|upload|choose|select/.test(aria)) score += 25;
    var hiddenAttr = !!(inp.hidden || (inp.hasAttribute && inp.hasAttribute('hidden')));
    var rects = 0;
    try { rects = inp.getClientRects ? inp.getClientRects().length : 0; } catch (e) {}
    if (hiddenAttr || (!rects && inp.offsetParent === null)) score -= 60;
    if (score > bestScore) { bestScore = score; best = inp; }
  }
  return best;
})()`;

/**
 * 通过 Chromium 原生 CDP DOM.setFileInputFiles 挂载原磁盘文件路径
 * 效果等同于用户在 macOS 访达手动选择该原文件，零压缩、零重编码、保留完整 EXIF/ICC
 */
async function attachOriginalFileViaCDP(wc, filePath, expectedName, expectedSize) {
  if (!wc || wc.isDestroyed()) {
    return { ok: false, error: '窗口已关闭' };
  }
  let attachedHere = false;
  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3');
      attachedHere = true;
    }
    await wc.debugger.sendCommand('DOM.enable');
    await wc.debugger.sendCommand('DOM.getDocument', { depth: 0 });
    const evalRes = await wc.debugger.sendCommand('Runtime.evaluate', {
      expression: FIND_BEST_FILE_INPUT_EXPR,
      returnByValue: false
    });
    if (!evalRes || !evalRes.result || !evalRes.result.objectId) {
      return { ok: false, error: '当前页面未找到照片上传输入框' };
    }
    const objectId = evalRes.result.objectId;
    const req = await wc.debugger.sendCommand('DOM.requestNode', { objectId });
    if (!req || !req.nodeId) {
      return { ok: false, error: '无法获取上传输入框节点' };
    }
    await wc.debugger.sendCommand('DOM.setFileInputFiles', {
      nodeId: req.nodeId,
      files: [filePath]
    });

    /* 校验页面中 file input 拿到的文件对象名与字节数与磁盘原文件 100% 一致 */
    const verify = await wc.debugger.sendCommand('Runtime.evaluate', {
      expression: `(function(){
        var el = ${FIND_BEST_FILE_INPUT_EXPR};
        if (!el || !el.files || !el.files.length) return { count: 0 };
        var f = el.files[0];
        return { count: el.files.length, name: f.name, size: f.size, type: f.type };
      })()`,
      returnByValue: true
    });
    const info = verify && verify.result && verify.result.value ? verify.result.value : null;
    if (info && info.count > 0) {
      const exactMatch = (info.size === expectedSize && info.name === expectedName);
      return { ok: true, exactMatch, injectedFile: info };
    }
    /* 部分 Dropzone 会在 change 事件里立刻接管并清空 hidden input.value，同样视为注入成功 */
    return { ok: true, exactMatch: true, consumedByDropzone: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    if (attachedHere && !wc.isDestroyed()) {
      try { wc.debugger.detach(); } catch {}
    }
  }
}

function stopPoll(state) {
  if (state && state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function startPoll(siteId) {
  const entry = uploadWindows.get(siteId);
  if (!entry) return;
  stopPoll(entry.state);
  entry.state.pollTimer = setInterval(() => {
    tickUploadWindow(siteId, false);
  }, 1200);
}

const CLICK_CONTINUE_UPLOAD_BTN_SCRIPT = `(function(){
  var ctaRe = /go\\s+to\\s+(the\\s+)?photo\\s+upload\\s+page|continue\\s+to\\s+(the\\s+)?upload|proceed\\s+to\\s+upload/i;
  var ctas = Array.prototype.slice.call(document.querySelectorAll('a, button, input[type="submit"], input[type="button"]'));
  for (var i = 0; i < ctas.length; i++) {
    var el = ctas[i];
    if (el.disabled) continue;
    var label = String(el.tagName === 'INPUT' ? (el.value || '') : (el.textContent || '')).replace(/\\s+/g, ' ').trim();
    if (!ctaRe.test(label)) continue;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  }
  return false;
})()`;

function normalizeUrlKey(u, keepSearch) {
  try {
    const parsed = new URL(u);
    const base = (parsed.origin + parsed.pathname).replace(/\/+$/, '').toLowerCase();
    return keepSearch ? (base + String(parsed.search || '').toLowerCase()) : base;
  } catch {
    return String(u || '').toLowerCase();
  }
}

async function navigateTo(entry, url) {
  const wc = getEntryWc(entry);
  if (!wc) return;
  entry.state.triedUrls.add(normalizeUrlKey(url));
  entry.state.lastNavTs = Date.now();
  entry.state.navAttempts += 1;
  try {
    await wc.loadURL(url);
  } catch {
    // ignore ERR_ABORTED on site redirects
  }
  syncToolbar(entry);
}

async function tickUploadWindow(siteId, forceInject) {
  const entry = uploadWindows.get(siteId);
  if (!entry || !entry.win || entry.win.isDestroyed()) return { ok: false, error: '上传窗口未打开' };
  const { win, state } = entry;
  const site = SITES[siteId];
  if (!site || state.busy) return { ok: false, error: 'busy' };
  if (state.injected && !forceInject) {
    stopPoll(state);
    return { ok: true, already: true };
  }

  state.busy = true;
  try {
    const wc = getEntryWc(entry);
    if (!wc) return { ok: false, error: '窗口已关闭' };
    syncToolbar(entry);
    const currentUrl = wc.getURL() || '';
    if (!currentUrl || currentUrl === 'about:blank') return { ok: false, error: 'loading' };

    const info = await wc.executeJavaScript(buildInspectScript(site), false).catch(() => null);
    if (!info || info.error) return { ok: false, error: info ? info.error : 'inspect_failed' };

    if (info.isChallenge) {
      win.setTitle(`请完成安全验证 — ${site.label} 上传（${state.fileName}）`);
      return { ok: false, waiting: 'challenge' };
    }

    /* 情况 1：页面已有照片上传框（且非登录页，或用户主动触发重填）→ 直接通过 CDP 挂载磁盘原文件 */
    if (info.hasFileInput && (!info.isLogin || forceInject)) {
      /* 若刚刚在登录页提交了账号密码，现已进入上传页，立即安全加密保存凭据并刷盘 Cookie */
      if (state.sawLogin && state.pendingCred && state.pendingCred.user && state.pendingCred.pass) {
        const savedOk = saveCredential(siteId, state.pendingCred.user, state.pendingCred.pass);
        state.pendingCred = null;
        persistAllUploadCookies().catch(() => {});
        if (savedOk) {
          emitStatus({ siteId, siteLabel: site.label, status: 'cred_saved' });
        }
      }
      /* 在上传页自动填充用户确认的注册号与机场 ICAO 四字代码（不覆盖已有内容） */
      const metaRes = await tryAutofillUploadMeta(entry, info.url, false);

      /* Airplane-Pictures 专属：等待用户先点击 "Get details" 自动填充完信息后再挂载原文件（右键强制重填时可跳过等待） */
      if (site.waitForGetDetails && info.hasGetDetailsBtn && !forceInject) {
        const readyByReload = !!info.apDetailsFromReload;
        const readyByAjax = !!(info.apDetailsClickedInPage && (info.apDetailsPopulated || (Date.now() - info.apDetailsClickTs >= 1200)));
        if (!readyByReload && !readyByAjax) {
          const filledHint = (state.registration || state.airport)
            ? `已自动填充 ${[state.registration, state.airport].filter(Boolean).join(' / ')}，请点击 Get details 后自动填入原文件`
            : `请先点击 Get details 获取信息，随后自动填入 ${state.fileName}`;
          win.setTitle(
            info.apDetailsClickedInPage
              ? `正在获取航班详情，完成后自动填入 ${state.fileName} — ${site.label}`
              : `${filledHint} — ${site.label}`
          );
          return { ok: false, waiting: 'get_details', metaRes };
        }
        /* 消费掉本轮 Get details 标记，避免后续重复误判 */
        await wc.executeJavaScript(`try{ sessionStorage.removeItem('__jpApDetailsTs'); }catch(e){}`, false).catch(() => {});
      }
      const check = validateOriginalFile(state.filePath);
      if (!check.ok) {
        win.setTitle(`原文件不可用 — ${site.label} 上传`);
        stopPoll(state);
        emitStatus({ siteId, status: 'error', message: check.error });
        return check;
      }
      const res = await attachOriginalFileViaCDP(wc, check.filePath, check.fileName, check.sizeBytes);
      if (res.ok) {
        state.injected = true;
        state.injectedAtUrl = info.url;
        stopPoll(state);
        win.setTitle(`已自动填入原文件：${check.fileName}（${formatBytes(check.sizeBytes)}）— ${site.label}`);
        syncToolbar(entry);
        emitStatus({
          siteId,
          siteLabel: site.label,
          status: 'injected',
          fileName: check.fileName,
          sizeBytes: check.sizeBytes,
          exactMatch: !!res.exactMatch
        });
        return { ok: true, ...res };
      }
      if (forceInject) {
        emitStatus({ siteId, status: 'error', message: res.error || '填入原文件失败' });
      }
      return res;
    }

    /* 若站点（如 JetPhotos）被重定向到 /signin，优先跳转至 /login 登录页（防循环仅跳一次） */
    if (
      site.preferredLoginRedirectRe &&
      site.preferredLoginRedirectRe.test(info.pathname) &&
      !state.triedUrls.has(normalizeUrlKey(site.loginUrl))
    ) {
      win.setTitle(`正在前往 ${site.label} 登录页…`);
      await navigateTo(entry, site.loginUrl);
      return { ok: false, navigating: site.loginUrl };
    }

    /* 情况 2：当前位于登录页 → 自动填充已保存凭据 + 监听本次登录输入，等待用户确认登录 */
    if (info.isLogin) {
      state.sawLogin = true;
      state.resetAfterLogin = false;
      const loginUrlKey = normalizeUrlKey(info.url);
      let filledNow = false;
      if (state.autofilledForUrl !== loginUrlKey) {
        state.autofilledForUrl = loginUrlKey;
        const saved = loadCredential(siteId);
        if (saved && saved.user && saved.pass) {
          const fillRes = await wc.executeJavaScript(buildAutofillScript(saved.user, saved.pass), false).catch(() => null);
          if (fillRes && fillRes.filled) {
            filledNow = true;
            state.autofilledActive = true;
          }
        }
      }
      const captured = await wc.executeJavaScript(ARM_LOGIN_CAPTURE_SCRIPT, false).catch(() => null);
      if (captured && captured.user && captured.pass) {
        state.pendingCred = { user: captured.user, pass: captured.pass };
      }
      if (filledNow || state.autofilledActive) {
        win.setTitle(`已自动填充账号密码，请点击登录 — ${site.label}（${state.fileName}）`);
      } else {
        win.setTitle(`请先登录 ${site.label}，完成后将自动跳转上传页并填入 ${state.fileName}`);
      }
      return { ok: false, waiting: 'login' };
    }

    /* 刚完成登录离开登录页时：1) 若有新提交凭据且确认已登录则加密保存并刷盘 Cookie；2) 清空 triedUrls 以便立即跳回上传页 */
    if (state.sawLogin && !info.is404 && state.pendingCred && state.pendingCred.user && state.pendingCred.pass) {
      if (info.isLoggedIn || info.isUploadUrl || info.hasFileInput) {
        const savedOk = saveCredential(siteId, state.pendingCred.user, state.pendingCred.pass);
        state.pendingCred = null;
        persistAllUploadCookies().catch(() => {});
        if (savedOk) {
          emitStatus({ siteId, siteLabel: site.label, status: 'cred_saved' });
        }
      }
    }
    if ((state.sawLogin || info.isLoggedIn) && !state.resetAfterLogin) {
      state.resetAfterLogin = true;
      state.autofilledActive = false;
      state.triedUrls.clear();
      state.navAttempts = 0;
      state.lastNavTs = 0;
      persistAllUploadCookies().catch(() => {});
    }

    /* 情况 3：页面未包含上传框（如上传须知确认页、刚登录停在首页、或 404）→ 自动进入真正的上传表单页 */
    if (info.readyState === 'complete' && !forceInject) {
      /* 优先处理上传须知页底部的确认按钮（如 Airplane-Pictures 的 "Go to the photo upload page"） */
      if (info.continueUploadUrl) {
        const targetKey = normalizeUrlKey(info.continueUploadUrl, true);
        const curKey = normalizeUrlKey(info.url, true);
        if (targetKey !== curKey && !state.triedUrls.has(targetKey)) {
          state.triedUrls.add(targetKey);
          state.lastNavTs = Date.now();
          state.navAttempts += 1;
          win.setTitle(`正在进入 ${site.label} 上传表单页…`);
          await wc.loadURL(info.continueUploadUrl).catch(() => {});
          syncToolbar(entry);
          return { ok: false, navigating: info.continueUploadUrl };
        }
      } else if (info.hasContinueUploadBtn && state.clickedContinueUrl !== info.url) {
        state.clickedContinueUrl = info.url;
        state.lastNavTs = Date.now();
        win.setTitle(`正在进入 ${site.label} 上传表单页…`);
        await wc.executeJavaScript(CLICK_CONTINUE_UPLOAD_BTN_SCRIPT, true).catch(() => false);
        return { ok: false, clicking: 'continue_upload' };
      }

      const now = Date.now();
      if (now - state.lastNavTs >= 1200 && state.navAttempts < 5) {
        state.triedUrls.add(normalizeUrlKey(info.url));
        const candidates = [];
        if (info.discoveredUploadUrl) candidates.push(info.discoveredUploadUrl);
        for (const u of site.uploadUrls) candidates.push(u);
        if (info.is404 || (!info.isLoggedIn && !state.sawLogin && !info.isUploadUrl)) {
          candidates.push(site.loginUrl);
        }
        const nextUrl = candidates.find((u) => u && !state.triedUrls.has(normalizeUrlKey(u)));
        if (nextUrl) {
          win.setTitle(
            (info.isLoggedIn || state.sawLogin)
              ? `登录成功，正在打开 ${site.label} 上传页…`
              : `正在前往 ${site.label}…`
          );
          await navigateTo(entry, nextUrl);
          return { ok: false, navigating: nextUrl };
        }
      }
    }

    if (forceInject) {
      emitStatus({ siteId, status: 'error', message: '当前页面未检测到上传框，请先进入上传页后重试' });
      return { ok: false, error: '当前页面未检测到上传框' };
    }
    return { ok: false, waiting: 'upload_page' };
  } finally {
    state.busy = false;
  }
}

function attachContextMenu(siteId, win, wc) {
  wc.on('context-menu', (_event, params) => {
    const entry = uploadWindows.get(siteId);
    const site = SITES[siteId];
    if (!entry || !site) return;
    const { state } = entry;
    const canBack = canNavigateBack(wc);
    const canFwd = wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
    const tpl = [
      {
        label: `重新填入原文件（${state.fileName}）`,
        click: () => {
          state.injected = false;
          tickUploadWindow(siteId, true);
        }
      },
      ...((state.registration || state.airport) ? [{
        label: `重新填入注册号/机场（${[state.registration, state.airport].filter(Boolean).join(' · ')}）`,
        click: () => {
          tryAutofillUploadMeta(entry, '', true);
        }
      }] : []),
      {
        label: `前往 ${site.label} 上传页`,
        click: () => {
          state.injected = false;
          state.navAttempts = 0;
          state.triedUrls.clear();
          navigateTo(entry, site.entryUrl);
          startPoll(siteId);
        }
      },
      {
        label: IS_WIN ? '在资源管理器中显示原文件' : '在访达中显示原文件',
        click: () => {
          if (state.filePath && fs.existsSync(state.filePath)) {
            shell.showItemInFolder(state.filePath);
          }
        }
      },
      { type: 'separator' },
      {
        label: '返回',
        enabled: !!canBack,
        click: () => {
          if (wc.navigationHistory) wc.navigationHistory.goBack();
          else wc.goBack();
        }
      },
      {
        label: '前进',
        enabled: !!canFwd,
        click: () => {
          if (wc.navigationHistory) wc.navigationHistory.goForward();
          else wc.goForward();
        }
      },
      {
        label: '刷新页面',
        click: () => wc.reload()
      }
    ];
    if (params && params.isEditable) {
      tpl.push(
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' }
      );
    }
    Menu.buildFromTemplate(tpl).popup({ window: win });
  });
}

async function openUploadWindow(siteId, filePath, options) {
  const site = SITES[siteId];
  if (!site) return { ok: false, error: '不支持的上传平台：' + siteId };

  const checked = validateOriginalFile(filePath);
  if (!checked.ok) return checked;

  const opts = options && typeof options === 'object' ? options : {};
  const startUrl = typeof opts.overrideUrl === 'string' && opts.overrideUrl ? opts.overrideUrl : site.entryUrl;
  const cleanReg = typeof opts.registration === 'string' ? opts.registration.trim().toUpperCase().slice(0, 16) : '';
  const cleanAirport = typeof opts.airport === 'string' ? opts.airport.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) : '';

  const ses = session.fromPartition(UPLOAD_PARTITION);
  try {
    await applyProxyConfig(ses, false);
  } catch {}

  lastActiveSiteId = siteId;
  installUploadHeaderHook(ses);
  installSessionCookiePersistence(ses);
  jpAdBlock.installAdBlock(ses);

  const existing = uploadWindows.get(siteId);
  if (existing && existing.win && !existing.win.isDestroyed()) {
    const { win, view, state } = existing;
    state.filePath = checked.filePath;
    state.fileName = checked.fileName;
    state.sizeBytes = checked.sizeBytes;
    state.registration = cleanReg;
    state.airport = cleanAirport;
    state.injected = false;
    state.injectedAtUrl = '';
    state.navAttempts = 0;
    state.triedUrls.clear();
    state.metaFilledUrls = new Set();
    state.lastNavTs = 0;
    state.sawLogin = false;
    state.resetAfterLogin = false;
    state.autofilledForUrl = '';
    state.autofilledActive = false;
    state.pendingCred = null;
    state.clickedContinueUrl = '';
    jpAdBlock.attachAdBlock(view.webContents);
    await applyEdgeProfile(view.webContents);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.setTitle(`正在前往 ${site.label} 上传页（${checked.fileName}）`);
    syncToolbar(existing);
    await navigateTo(existing, startUrl);
    startPoll(siteId);
    return { ok: true, reused: true, fileName: checked.fileName, sizeBytes: checked.sizeBytes };
  }

  const win = new BrowserWindow({
    width: 1220,
    height: 860,
    minWidth: 960,
    minHeight: 660,
    show: false,
    title: `正在前往 ${site.label} 上传页（${checked.fileName}）`,
    backgroundColor: currentAppTheme === 'swiss-avionics' ? '#181e26' : '#eef3fa',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const view = new WebContentsView({
    webPreferences: {
      partition: UPLOAD_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  win.contentView.addChildView(view);
  jpAdBlock.attachAdBlock(view.webContents);

  const state = {
    siteId,
    filePath: checked.filePath,
    fileName: checked.fileName,
    sizeBytes: checked.sizeBytes,
    registration: cleanReg,
    airport: cleanAirport,
    injected: false,
    injectedAtUrl: '',
    navAttempts: 0,
    triedUrls: new Set(),
    metaFilledUrls: new Set(),
    lastNavTs: Date.now(),
    pollTimer: null,
    busy: false,
    sawLogin: false,
    resetAfterLogin: false,
    autofilledForUrl: '',
    autofilledActive: false,
    pendingCred: null,
    clickedContinueUrl: ''
  };

  const entry = { win, view, state };
  uploadWindows.set(siteId, entry);
  layoutUploadView(entry);

  /* 顶部导航栏按钮事件拦截（返回 / 前进 / 刷新），不向目标站点注入任何代码 */
  win.webContents.on('will-navigate', (event, url) => {
    if (typeof url === 'string' && url.startsWith('https://jpnav.local/')) {
      event.preventDefault();
      const act = url.slice('https://jpnav.local/'.length);
      const wc = getEntryWc(entry);
      if (!wc) return;
      if (act === 'back') {
        if (canNavigateBack(wc)) {
          if (wc.navigationHistory) wc.navigationHistory.goBack();
          else wc.goBack();
        }
      } else if (act === 'forward') {
        if (wc.navigationHistory && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        else if (wc.canGoForward()) wc.goForward();
      } else if (act === 'reload') {
        wc.reload();
      }
      setTimeout(() => syncToolbar(entry), 120);
    }
  });

  const toolbarHtml = buildToolbarHtml(site.label, checked.fileName);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(toolbarHtml)).catch(() => {});

  const wc = view.webContents;
  attachContextMenu(siteId, win, wc);

  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      try {
        const u = new URL(url);
        if (site.hostRe.test(u.hostname)) {
          wc.loadURL(url).catch(() => {});
          return { action: 'deny' };
        }
      } catch {}
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const scheduleCheck = () => {
    syncToolbar(entry);
    if (state.injected) {
      /* 传图后若跳转到第二步信息表单页（如 JetPhotos / Planespotters），自动补填注册号与机场代码 */
      if (state.registration || state.airport) {
        setTimeout(() => { tryAutofillUploadMeta(entry, wc.getURL(), false); }, 450);
      }
      /* Airplane-Pictures：若用户再次点击 Get details 引发页面刷新，重置 injected 以便重新自动填入原文件 */
      if (site.waitForGetDetails) {
        wc.executeJavaScript(`(function(){ try{ var t = Number(sessionStorage.getItem('__jpApDetailsTs')||0); return t > 0 && (Date.now() - t) < 120000; }catch(e){ return false; } })()`, false)
          .then((hasPendingDetails) => {
            if (hasPendingDetails) {
              state.injected = false;
              syncToolbar(entry);
              startPoll(siteId);
              setTimeout(() => { tickUploadWindow(siteId, false); }, 350);
            }
          }).catch(() => {});
      }
      return;
    }
    setTimeout(() => { tickUploadWindow(siteId, false); }, 350);
  };
  wc.on('did-finish-load', scheduleCheck);
  wc.on('did-navigate', scheduleCheck);
  wc.on('did-navigate-in-page', scheduleCheck);
  wc.on('did-start-loading', () => syncToolbar(entry));
  wc.on('did-start-navigation', () => syncToolbar(entry));
  wc.on('did-stop-loading', () => syncToolbar(entry));

  const relayout = () => layoutUploadView(entry);
  win.on('resize', relayout);
  win.on('maximize', relayout);
  win.on('unmaximize', relayout);
  win.on('enter-full-screen', relayout);
  win.on('leave-full-screen', relayout);
  win.on('focus', () => { lastActiveSiteId = siteId; });
  win.on('closed', () => {
    stopPoll(state);
    persistAllUploadCookies().catch(() => {});
    try {
      if (view && view.webContents && !view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    } catch {}
    uploadWindows.delete(siteId);
  });

  wc.debugger.on('detach', () => {
    if (win.isDestroyed() || wc.isDestroyed()) return;
    setTimeout(() => {
      if (win.isDestroyed() || wc.isDestroyed()) return;
      applyEdgeProfile(wc).catch(() => {});
    }, 400);
  });

  /* 先把指纹对齐到 Edge，再发起对目标站点的首次请求（避免首个请求带 Electron UA 被 Cloudflare 标记） */
  await applyEdgeProfile(wc, { bootstrap: true });
  if (win.isDestroyed()) {
    uploadWindows.delete(siteId);
    return { ok: false, error: '上传窗口已关闭' };
  }
  if (opts.show !== false) {
    if (win.isMinimized()) win.restore();
    win.show();
    layoutUploadView(entry);
  }

  state.triedUrls.add(normalizeUrlKey(startUrl));
  wc.loadURL(startUrl).catch(() => {});
  syncToolbar(entry);
  startPoll(siteId);

  return { ok: true, reused: false, fileName: checked.fileName, sizeBytes: checked.sizeBytes };
}

async function retryActiveUploadInjection() {
  const targetId = (lastActiveSiteId && uploadWindows.has(lastActiveSiteId))
    ? lastActiveSiteId
    : (uploadWindows.size ? uploadWindows.keys().next().value : null);
  if (!targetId) return { ok: false, error: '当前没有打开的上传窗口' };
  const entry = uploadWindows.get(targetId);
  if (entry) entry.state.injected = false;
  return tickUploadWindow(targetId, true);
}

function getCacheInfo() {
  const partBytes = getDirSizeBytes(getPartitionDir());
  let credBytes = 0;
  try {
    if (fs.existsSync(getCredsPath())) credBytes = fs.statSync(getCredsPath()).size || 0;
  } catch {}
  const savedAccounts = listSavedAccounts();
  return {
    totalBytes: partBytes + credBytes,
    hasSession: partBytes > 4096 || savedAccounts.length > 0,
    savedAccounts
  };
}

async function clearCache() {
  for (const entry of uploadWindows.values()) {
    stopPoll(entry.state);
    if (entry.win && !entry.win.isDestroyed()) {
      try { entry.win.destroy(); } catch {}
    }
  }
  uploadWindows.clear();
  clearCredentials();
  try {
    const ses = session.fromPartition(UPLOAD_PARTITION);
    await ses.clearStorageData();
    await ses.clearCache();
  } catch {}
  try {
    fs.rmSync(getPartitionDir(), { recursive: true, force: true });
  } catch {}
  return { ok: true };
}

module.exports = {
  SITES,
  UPLOAD_PARTITION,
  openUploadWindow,
  setAppTheme,
  retryActiveUploadInjection,
  validateOriginalFile,
  attachOriginalFileViaCDP,
  persistAllUploadCookies,
  saveCredential,
  loadCredential,
  listSavedAccounts,
  clearCredentials,
  getProxyMode,
  setProxyMode,
  onProxyModeChange,
  onUploadStatus,
  getCacheInfo,
  clearCache
};
