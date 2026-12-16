/* 图片试车台 · 无头冒烟测试
 *
 * 用法：node jetphotos-tools/smoke.js
 * 退出码 0 = 通过；输出最后一行 SMOKE_OK 供 check.sh 判断。
 *
 * 做的事（不依赖 npm 包，直接走 Chrome DevTools Protocol）：
 *   1) 载入 index.html#demo（内置示例图）
 *   2) 依次切 7 个工具，确认面板有内容、无 JS 异常
 *   3) 校验亮度直方图 460×220、除尘图宽 1024（官方几何口径）
 *   4) 校验官方比对入口能吃掉一张自带 PNG 并给出统计
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const CHROME = process.env.JP_CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'
].find((p) => fs.existsSync(p)) || '';
if (!CHROME) {
  console.error('找不到 Chrome/Chromium，请设置环境变量 JP_CHROME 指向浏览器可执行文件');
  process.exit(2);
}
const FILE = 'file://' + path.resolve(__dirname, 'index.html');
const PORT = 9491 + Math.floor(Math.random() * 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(p) {
  return new Promise((res, rej) => {
    http.get({ port: PORT, path: p, host: '127.0.0.1' }, (r) => {
      let b = '';
      r.on('data', (d) => (b += d));
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method) {
        for (const f of this.handlers) f(m);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
}

(async () => {
  if (!fs.existsSync(CHROME)) {
    console.log('SKIP 找不到 Chromium：' + CHROME);
    process.exit(2);
  }
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--allow-file-access-from-files',
    '--disable-dev-shm-usage', '--window-size=1320,880',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/jp-smoke-${PORT}`, 'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  chrome.stderr.on('data', () => {});

  let fails = 0;
  const check = (cond, msg) => { console.log((cond ? '  ok   ' : '  FAIL ') + msg); if (!cond) fails++; };

  try {
    let ver = null;
    for (let i = 0; i < 60; i++) {
      try { ver = await httpJson('/json/version'); break; } catch (e) { await sleep(250); }
    }
    if (!ver) throw new Error('Chromium 启动超时');

    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    const cdp = new CDP(ws);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    const errors = [];
    cdp.handlers.push((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        errors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 200));
      }
    });
    const ev = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) errors.push('EVAL ' + JSON.stringify(r.exceptionDetails).slice(0, 200));
      return r.result && r.result.value;
    };

    await cdp.send('Page.navigate', { url: FILE + '#demo' }, sessionId);
    await sleep(1600);
    check(await ev('typeof window.__jp === "object"'), '调试入口 __jp 已挂载');

    const modes = ['dust', 'hist', 'rgb', 'horizon', 'center', 'preflight', 'official'];
    for (const m of modes) {
      await ev(`__jp.mode('${m}')`);
      await sleep(m === 'dust' ? 1500 : 500);
      const panelLen = await ev("(document.getElementById('options')||{}).innerText ? document.getElementById('options').innerText.trim().length : 0");
      check(panelLen > 20, `工具 ${m} 面板已渲染（${panelLen} 字）`);
    }

    await ev("__jp.mode('hist')");
    await sleep(400);
    const lum = await ev('__jp.hist460("lum")');
    check(Array.isArray(lum) && lum[0] === 460 && lum[1] === 220, `亮度直方图尺寸 460×220（实际 ${lum && lum[0]}×${lum && lum[1]}）`);

    const rgb = await ev('__jp.hist460("rgb")');
    check(Array.isArray(rgb) && rgb[0] === 460 && rgb[1] === 220, `RGB 直方图尺寸 460×220（实际 ${rgb && rgb[0]}×${rgb && rgb[1]}）`);

    const dust = await ev('__jp.dust(true)');
    check(Array.isArray(dust) && dust[0] === 1024, `除尘图宽 1024（实际 ${dust && dust[0]}×${dust && dust[1]}）`);

    const st = await ev('__jp.state()');
    check(st && st.canvasW > 0, `示例图已载入（${st && st.canvasW}×${st && st.canvasH}）`);

    await ev("__jp.mode('official')");
    await sleep(300);
    const feed = await ev(`__jp.offFeed(${JSON.stringify(lum[2])})`);
    check(feed && typeof feed.topMAE === 'number', `官方比对可用（灰顶 MAE ${feed && feed.topMAE}）`);

    check(errors.length === 0, `无 JS 异常${errors.length ? '：' + errors[0] : ''}`);
    ws.close();
  } catch (e) {
    console.log('  FAIL ' + e.message);
    fails++;
  } finally {
    chrome.kill('SIGKILL');
  }

  console.log(fails === 0 ? 'SMOKE_OK' : `SMOKE_FAIL ${fails} 项`);
  process.exit(fails === 0 ? 0 : 1);
})();
