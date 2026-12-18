'use strict';

/**
 * 内置浏览器广告屏蔽（仅作用于图片试车台的内置窗口会话）
 * ------------------------------------------------------------
 * 背景：JetPhotos 新版站点顶部与页面内嵌 Google GPT 广告位（docked banner / jp-bnr-* 容器），
 * 内置浏览器（JP 统计台窗口、上传窗口）加载时会拉取广告脚本并渲染大幅横幅。
 *
 * 双层拦截：
 *   1) 网络层：会话级 webRequest.onBeforeRequest 取消已知广告/程序化交易域名请求
 *      （doubleclick / googlesyndication / googletagservices / primis / nexverse 等）；
 *   2) 样式层：向窗口文档注入 CSS，隐藏广告位容器（aside[aria-label="Advertisement"]、
 *      [id^="jp-bnr-"] 及其占位外壳、GPT/primis/nexverse iframe），避免留下空白占位。
 *
 * 安全边界（务必保持）：
 *   - 不拦截 google.com/recaptcha（登录 / 上传人机验证，拦了会破坏登录链路）；
 *   - 不拦截 jetphotos.com / cdn.jetphotos.com 自身资源；
 *   - 不拦截 Cloudflare 质询相关域名（防风控措施不受影响）；
 *   - 只作用于传入的会话分区，不触碰系统代理、UA 伪装与 Cookie 策略。
 */

const { app } = require('electron');

/* 已知广告 / 程序化交易 / 广告监测域名（按主机后缀匹配） */
const AD_HOST_SUFFIXES = [
  'doubleclick.net',
  'googlesyndication.com',
  'googletagservices.com',
  'googleadservices.com',
  'adnxs.com',
  'adsrvr.org',
  'criteo.com',
  'criteo.net',
  'rubiconproject.com',
  'pubmatic.com',
  'openx.net',
  'taboola.com',
  'outbrain.com',
  'amazon-adsystem.com',
  'adsafeprotected.com',
  'moatads.com',
  '3lift.com',
  'smartadserver.com',
  'adform.net',
  'sharethrough.com',
  'casalemedia.com',
  'teads.tv',
  'media.net',
  'yieldmo.com',
  'indexexchange.com',
  'sovrn.com',
  'emxdgt.com',
  'lkqd.net',
  'spotxchange.com',
  'connatix.com',
  'revcontent.com',
  'adroll.com',
  'advertising.com',
  'contextweb.com',
  'gumgum.com',
  'primis.tech',
  'nexverse.ai'
];

/* 永不拦截：人机验证与站点自身资源（URL 级） */
const NEVER_BLOCK_URL_RE = [
  /google\.com\/recaptcha/i,
  /gstatic\.com\/recaptcha/i,
  /challenges\.cloudflare\.com/i
];
/* 永不拦截的主机（按主机后缀匹配） */
const NEVER_BLOCK_HOST_RE = [
  /(^|\.)jetphotos\.com$/i,
  /(^|\.)cloudflare\.com$/i
];

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function isAdUrl(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return false;
  for (const re of NEVER_BLOCK_URL_RE) {
    if (re.test(u)) return false;
  }
  const host = hostOf(u);
  if (!host) return false;
  for (const re of NEVER_BLOCK_HOST_RE) {
    if (re.test(host)) return false;
  }
  for (const suffix of AD_HOST_SUFFIXES) {
    if (host === suffix || host.endsWith('.' + suffix)) return true;
  }
  return false;
}

/* 样式层：隐藏广告位容器与其占位外壳（Chrome 156 支持 :has()），
   并把新版站点头部为顶部广告预留的偏移（.top-header-offset）归零，避免隐藏广告后留白。 */
const AD_HIDE_SELECTORS = [
  'aside[aria-label="Advertisement"]',
  'aside[aria-label*="dvertisement" i]',
  'aside[data-phase][aria-label]',
  '[id^="jp-bnr-"]',
  'div:has(> [id^="jp-bnr-"])',
  'iframe[src*="doubleclick"]',
  'iframe[src*="googlesyndication"]',
  'iframe[src*="googletagservices"]',
  'iframe[src*="primis.tech"]',
  'iframe[src*="nexverse.ai"]',
  'iframe[id^="google_ads_iframe"]',
  'ins.adsbygoogle'
];
const AD_CSS =
  AD_HIDE_SELECTORS.join(',\n') +
  ' { display: none !important; }\n' +
  '.top-header-offset { top: 0 !important; }\n';

/* 页面内注入脚本：insertCSS 在个别文档上不落地，这里再落一个 <style> 节点做双保险（幂等） */
const STYLE_ID = 'jp-adblock-style';
const INJECT_JS =
  '(function(){try{' +
  'var root=document.head||document.documentElement;if(!root)return "no-root";' +
  'var el=document.getElementById(' + JSON.stringify(STYLE_ID) + ');' +
  'if(!el){el=document.createElement("style");el.id=' + JSON.stringify(STYLE_ID) + ';root.appendChild(el);}' +
  'el.textContent=' + JSON.stringify(AD_CSS) + ';' +
  'return "ok";}catch(e){return "err:"+((e&&e.message)||e);}})()';

const installedSessions = new WeakSet();
const attachedContents = new WeakSet();

/**
 * 会话级安装：拦截广告请求，并让该会话内新建的所有 webContents 自动注入去广告样式。
 * @param {Electron.Session} ses
 */
function installAdBlock(ses) {
  if (!ses || installedSessions.has(ses)) return false;
  installedSessions.add(ses);
  try {
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      let cancel = false;
      try { cancel = isAdUrl(details.url || ''); } catch { cancel = false; }
      callback({ cancel });
    });
  } catch { /* 忽略：极端环境下注册失败不影响页面 */ }
  try {
    app.on('web-contents-created', (_event, wc) => {
      try { if (wc && wc.session === ses) attachAdBlock(wc); } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
  return true;
}

function injectInto(wc) {
  if (!wc || wc.isDestroyed()) return;
  try {
    const p = wc.insertCSS(AD_CSS, { cssOrigin: 'author' });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* ignore */ }
  try {
    const p2 = wc.executeJavaScript(INJECT_JS, true);
    if (p2 && typeof p2.catch === 'function') p2.catch(() => {});
  } catch { /* ignore */ }
}

/**
 * 给单个 webContents 注入去广告样式（导航 / SPA 路由切换后自动重新注入）。
 * @param {Electron.WebContents} wc
 */
function attachAdBlock(wc) {
  if (!wc || attachedContents.has(wc)) return false;
  attachedContents.add(wc);
  // dom-ready 立即注入 + 1.5s / 4s 补注入（等 SPA 水合完成），did-finish-load 与 SPA 路由切换再补
  wc.on('dom-ready', () => {
    injectInto(wc);
    setTimeout(() => injectInto(wc), 1500);
    setTimeout(() => injectInto(wc), 4000);
  });
  wc.on('did-finish-load', () => injectInto(wc));
  wc.on('did-navigate-in-page', () => injectInto(wc));
  injectInto(wc); // 文档已就绪时立即生效
  return true;
}

module.exports = {
  AD_CSS,
  AD_HOST_SUFFIXES,
  STYLE_ID,
  isAdUrl,
  installAdBlock,
  attachAdBlock
};
