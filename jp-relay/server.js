/* JETPHOTOS本地工具箱 · 上传中转（子服务，不是产品本体）
 *
 * 为什么需要它：
 *   官方接口 histogram.php?photo=<公网图片直链> 要求图片必须能被 JetPhotos 服务端
 *   直接下载，而它只认 jpg/png（webp 会报 Error loading image）。免费图床要么被墙、
 *   要么强制把图转成 webp，所以本地照片必须经过一个「原样保存、公网可读」的中转。
 *
 * 接口：
 *   POST /up     body = 图片原始字节（Content-Type: image/*）→ { ok, url, bytes }
 *   GET  /i/:id  返回图片原始字节（Content-Type 按扩展名）
 *   GET  /       健康检查
 *
 * 只做临时中转：文件写入系统临时目录，超过 TTL 自动清理，不做任何持久化。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const UPDIR = path.join(os.tmpdir(), 'jp-relay-up');
const MAX_BYTES = 48 * 1024 * 1024;   // 单张上限 48MB
const TTL_MS = 60 * 60 * 1000;        // 1 小时后清理

fs.mkdirSync(UPDIR, { recursive: true });

const TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
};

function extFor(ct) {
  if (/png/i.test(ct)) return '.png';
  if (/webp/i.test(ct)) return '.webp';
  if (/gif/i.test(ct)) return '.gif';
  if (/tiff/i.test(ct)) return '.tiff';
  return '.jpg';
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

/* 清理过期文件 */
function sweep() {
  const now = Date.now();
  let names = [];
  try { names = fs.readdirSync(UPDIR); } catch (e) { return; }
  for (const n of names) {
    const p = path.join(UPDIR, n);
    try {
      const st = fs.statSync(p);
      if (now - st.mtimeMs > TTL_MS) fs.unlinkSync(p);
    } catch (e) { /* ignore */ }
  }
}
setInterval(sweep, 10 * 60 * 1000).unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  cors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  /* ---------- 上传 ---------- */
  if (req.method === 'POST' && (url.pathname === '/up' || url.pathname === '/upload')) {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!/^image\//.test(ct)) {
      json(res, 415, { ok: false, error: 'body must be image/*' });
      return;
    }

    const chunks = [];
    let size = 0;
    let tooBig = false;

    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > MAX_BYTES) {
        tooBig = true;
        chunks.length = 0;
        json(res, 413, { ok: false, error: 'file too large (max 48MB)' });
        req.destroy();
        return;
      }
      chunks.push(c);
    });

    req.on('end', () => {
      if (tooBig) return;
      const buf = Buffer.concat(chunks);
      if (!buf.length) {
        json(res, 400, { ok: false, error: 'empty body' });
        return;
      }
      const id = crypto.randomBytes(10).toString('hex');
      const fn = id + extFor(ct);
      try {
        fs.writeFileSync(path.join(UPDIR, fn), buf);
      } catch (e) {
        json(res, 500, { ok: false, error: 'write failed' });
        return;
      }

      /* 反代不透传 Host（会变成 127.0.0.1），所以公开基址优先取客户端给
         的 base；分享站的图片路径还需要 sharecode 才能过平台的访问控制。 */
      const baseParam = String(url.searchParams.get('base') || '').replace(/\/+$/, '');
      let origin = /^https?:\/\/[^/?#]+$/.test(baseParam) ? baseParam : '';
      if (!origin) {
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
          .split(',')[0].trim();
        const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
        origin = proto + '://' + host;
      }
      const sc = String(url.searchParams.get('sc') || url.searchParams.get('sharecode') || '');
      const pub = origin + '/i/' + fn + (sc ? '?sharecode=' + encodeURIComponent(sc) : '');

      json(res, 200, { ok: true, id: id, url: pub, bytes: buf.length, type: TYPES[path.extname(fn)] || ct });
    });

    req.on('error', () => { /* client aborted */ });
    return;
  }

  /* ---------- 取图 ---------- */
  if (req.method === 'GET' && url.pathname.indexOf('/i/') === 0) {
    const raw = url.pathname.slice(3);
    const fn = path.basename(decodeURIComponent(raw)).replace(/[^A-Za-z0-9._-]/g, '');
    const fp = path.join(UPDIR, fn);
    if (!fn || fp.indexOf(UPDIR) !== 0 || !fs.existsSync(fp)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const st = fs.statSync(fp);
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(fp).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'public, max-age=3600'
    });
    fs.createReadStream(fp).pipe(res);
    return;
  }

  /* ---------- 健康检查 ---------- */
  if (url.pathname === '/' || url.pathname === '/health') {
    let n = 0;
    try { n = fs.readdirSync(UPDIR).length; } catch (e) { }
    json(res, 200, { ok: true, service: 'jp-hist-relay', files: n, maxMB: MAX_BYTES / 1048576 });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('[jp-hist-relay] listening on ' + PORT + ' dir=' + UPDIR);
});
