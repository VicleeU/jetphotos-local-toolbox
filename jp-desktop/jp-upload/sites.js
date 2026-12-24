'use strict';

/**
 * 快捷上传平台注册表（纯数据，无 Electron 依赖，便于单测）。
 * 每个站点字段说明：
 *  - hostRe                 同站域名判定（Cookie 持久化白名单、链接发现、窗口内跳转拦截）
 *  - entryUrl               打开上传窗口时的起始地址
 *  - uploadUrls             候选上传页（按顺序尝试）
 *  - loginUrl               登录页（未登录时自动跳转；可带 redirect 参数回到上传页）
 *  - homeUrl                站点首页
 *  - uploadPathRe           上传页 URL 判定
 *  - loginPathRe            登录页 URL 判定
 *  - preferredLoginRedirectRe  命中时优先改跳 loginUrl（如 /signin → /login）
 *  - waitForGetDetails      Airplane-Pictures 专属：等待 Get details 后再挂载原文件
 *  - afterMetaFillClickRe   自动填充注册号/机场后，点击页面上的站点自带按钮（如 TOGAphotos 的「自动填充」）
 */
const SITES = {
  jetphotos: {
    id: 'jetphotos',
    label: 'JetPhotos',
    hostRe: /(^|\.)jetphotos\.com$/i,
    entryUrl: 'https://www.jetphotos.com/addphotos/',
    uploadUrls: [
      'https://www.jetphotos.com/addphotos/',
      'https://www.jetphotos.com/upload/'
    ],
    loginUrl: 'https://www.jetphotos.com/login',
    homeUrl: 'https://www.jetphotos.com/',
    uploadPathRe: /\/(addphotos|upload)(\/|\.php|$|\?)/i,
    loginPathRe: /\/(login|members\/login)(\/|\.php|$|\?)/i,
    preferredLoginRedirectRe: /^\/sign-?in(\/|$|\?)/i
  },
  planespotters: {
    id: 'planespotters',
    label: 'Planespotters.net',
    hostRe: /(^|\.)planespotters\.net$/i,
    entryUrl: 'https://www.planespotters.net/upload',
    uploadUrls: [
      'https://www.planespotters.net/upload',
      'https://www.planespotters.net/photos/upload',
      'https://www.planespotters.net/user/upload'
    ],
    loginUrl: 'https://www.planespotters.net/user/login',
    homeUrl: 'https://www.planespotters.net/',
    uploadPathRe: /\/(upload|photos\/upload|user\/upload)(\/|$|\?)/i,
    loginPathRe: /\/(login|user\/login|signin|sign-in)(\/|$|\?)/i
  },
  airplanepictures: {
    id: 'airplanepictures',
    label: 'Airplane-Pictures',
    hostRe: /(^|\.)airplane-pictures\.net$/i,
    entryUrl: 'https://www.airplane-pictures.net/upload',
    uploadUrls: [
      'https://www.airplane-pictures.net/upload',
      'https://www.airplane-pictures.net/admin/photo-upload.php'
    ],
    loginUrl: 'https://www.airplane-pictures.net/login.php',
    homeUrl: 'https://www.airplane-pictures.net/',
    uploadPathRe: /\/(upload|upload[-_]?photo|photo[-_]?upload)(\/|\.php|$|\?)/i,
    loginPathRe: /\/(login|signin|sign-in|member-login)(\/|\.php|$|\?)/i,
    waitForGetDetails: true
  },
  togaphotos: {
    id: 'togaphotos',
    label: 'TOGAphotos',
    hostRe: /(^|\.)togaphotos\.com$/i,
    entryUrl: 'https://togaphotos.com/upload',
    uploadUrls: [
      'https://togaphotos.com/upload'
    ],
    /* 新版统一登录页（/login）为 SSO 入口；旧版邮箱+密码表单在 /login?legacy=1，可自动填充并登录后回到上传页 */
    loginUrl: 'https://togaphotos.com/login?legacy=1&redirect=/upload',
    homeUrl: 'https://togaphotos.com/',
    uploadPathRe: /\/upload(\/|$|\?)/i,
    loginPathRe: /\/(login|register|forgot)(\/|$|\?)/i,
    preferredLoginRedirectRe: /^\/login(\/|$|\?)/i,
    afterMetaFillClickRe: '^(自动填充|Autofill)$'
  },
  xzphotos: {
    id: 'xzphotos',
    label: 'XZphotos',
    hostRe: /(^|\.)xzphotos\.cn$/i,
    entryUrl: 'https://xzphotos.cn/gallery/upload.php',
    uploadUrls: [
      'https://xzphotos.cn/gallery/upload.php'
    ],
    loginUrl: 'https://xzphotos.cn/gallery/login.php',
    homeUrl: 'https://xzphotos.cn/',
    uploadPathRe: /\/(gallery\/)?upload(\.php)?(\/|$|\?)/i,
    loginPathRe: /\/(gallery\/)?(login|register)(\.php)?(\/|$|\?)/i
  }
};

module.exports = { SITES };
