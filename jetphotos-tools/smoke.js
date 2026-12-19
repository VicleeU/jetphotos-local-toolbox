/* 图片试车台 · 无头冒烟测试
 *
 * 用法：node jetphotos-tools/smoke.js
 * 退出码 0 = 通过；输出最后一行 SMOKE_OK 供 check.sh 判断。
 *
 * 做的事（不依赖 npm 包，直接走 Chrome DevTools Protocol）：
 *   1) 载入 index.html#demo（内置示例图）
 *   2) 依次切 7 个工具，确认面板有内容、无 JS 异常
 *   3) 校验亮度直方图 460×220、除尘图宽 1024（官方几何口径）
 *   4) 校验官方直方图获取 / 拖入官方图比对入口已从直方图面板 UI 彻底移除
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

    const modes = ['dust', 'hist', 'rgb', 'horizon', 'center', 'preflight'];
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

    /* 2026-12 直方图改版：默认不裁底部 19 行；只有手动勾「切除下边栏 19px」才裁（示例图 1600×1067） */
    const cropTest = await ev(`(function(){
      var c = document.getElementById('chkCrop19');
      if(!c) return {err:'no chkCrop19'};
      var h0 = window.__jp.state().canvasH;
      var base = window.__jp.hist460('lum')[2];
      var rgb0 = window.__jp.hist460('rgb')[2];
      c.checked = true; c.dispatchEvent(new Event('change', {bubbles:true}));
      var h1 = window.__jp.state().canvasH;
      var l1 = window.__jp.hist460('lum')[2], r1 = window.__jp.hist460('rgb')[2];
      c.checked = false; c.dispatchEvent(new Event('change', {bubbles:true}));
      var h2 = window.__jp.state().canvasH;
      var base2 = window.__jp.hist460('lum')[2];
      return { h0:h0, h1:h1, h2:h2, changedL: l1 !== base, changedR: r1 !== rgb0, restored: base2 === base };
    })()`);
    check(cropTest && cropTest.h1 === cropTest.h0 - 19 && cropTest.changedL && cropTest.changedR && cropTest.restored,
      `直方图默认不裁 19 行，勾「切除下边栏 19px」才裁且分布改变，取消后还原（${JSON.stringify(cropTest)}）`);

    const dust = await ev('__jp.dust(true)');
    check(Array.isArray(dust) && dust[0] === 1024, `除尘图宽 1024（实际 ${dust && dust[0]}×${dust && dust[1]}）`);

    /* 2026-12 官网改版：fit 盒 = min(1024/w, 768/h, 1)，从原图 <img> 直接 drawImage 降采样 */
    const small = await ev('__jp.small()');
    const fitL = small ? Math.min(1024 / small.W, 768 / small.H, 1) : 0;
    const fitOK = !!small && small.w === Math.max(1, Math.round(small.W * fitL)) && small.h === Math.max(1, Math.round(small.H * fitL));
    check(fitOK, `新版适配盒 = min(1024/w, 768/h, 1)（${small && small.W}×${small && small.H} → ${small && small.w}×${small && small.h}）`);
    check(!!small && small.src === 'img', `新版除尘图从原图 <img> 直接降采样（源 ${small && small.src}）`);

    /* 2026-12-18：旧版直方图 / 旧版除尘图查看（默认关闭，面板开关手动开启） */
    const legacyHist = await ev(`(function(){
      __jp.mode('hist');
      var sw = document.getElementById('hLegacy');
      if(!sw) return {err:'no hLegacy'};
      var baseL = __jp.hist460('lum')[2], baseR = __jp.hist460('rgb')[2];
      sw.click();
      var sw2 = document.getElementById('hLegacy');
      var onL = __jp.hist460('lum'), onR = __jp.hist460('rgb');
      var onChecked = !!(sw2 && sw2.checked);
      sw2.click();
      var sw3 = document.getElementById('hLegacy');
      var backL = __jp.hist460('lum')[2], backR = __jp.hist460('rgb')[2];
      return { onChecked:onChecked, offAfter: !!(sw3 && !sw3.checked),
               wL:onL[0], hL:onL[1], wR:onR[0], hR:onR[1],
               diffL:onL[2] !== baseL, diffR:onR[2] !== baseR, back: backL === baseL && backR === baseR };
    })()`);
    check(legacyHist && legacyHist.onChecked && legacyHist.offAfter && legacyHist.wL === 460 && legacyHist.hL === 220 &&
          legacyHist.wR === 460 && legacyHist.hR === 220 && legacyHist.diffL && legacyHist.diffR && legacyHist.back,
      `旧版直方图开关：开启切到旧版绘制、关闭还原为官网同款（${JSON.stringify(legacyHist)}）`);

    /* 2026-12-19：灯箱底栏新增「查看旧版直方图」按钮（仅直方图大图出现，点击新旧来回切换） */
    const lbLegacyT = await ev(`(async function(){
      __jp.mode('hist');
      await new Promise(r=>setTimeout(r,480));
      var lb = document.getElementById('lb');
      if(!lb.classList.contains('on')){ document.getElementById('histCanvas').click(); await new Promise(r=>setTimeout(r,350)); }
      var btn = document.getElementById('lbLegacy'), img = document.getElementById('lbImg');
      if(!btn) return {err:'no lbLegacy'};
      var vis0 = getComputedStyle(btn).display !== 'none';
      var txt0 = btn.textContent, d0 = img.src;
      btn.click(); await new Promise(r=>setTimeout(r,260));
      var txt1 = btn.textContent, d1 = img.src, size1 = document.getElementById('lbSize').textContent;
      btn.click(); await new Promise(r=>setTimeout(r,260));
      var txt2 = btn.textContent, d2 = img.src;
      document.getElementById('lbX').click();
      return { vis0:vis0, txt0:txt0, txt1:txt1, txt2:txt2, changed: d1 !== d0, back: d2 === d0, size1:size1, lbOpen0: lb.classList.contains('on') };
    })()`);
    check(lbLegacyT && lbLegacyT.vis0 && lbLegacyT.txt0 === '查看旧版直方图' && lbLegacyT.txt1 === '查看新版直方图' &&
          lbLegacyT.txt2 === '查看旧版直方图' && lbLegacyT.changed && lbLegacyT.back && lbLegacyT.size1 === '920 × 440 px',
      `灯箱底栏「查看旧版直方图」：直方图大图可见、点击切旧版（文案变查看新版）、再点还原（${JSON.stringify(lbLegacyT)}）`);

    /* 2026-12-19：右栏持久 DOM 差分（P3）——同工具重渲染不重建节点、条件块抽屉平滑展开 */
    const morphHist = await ev(`(async function(){
      __jp.mode('hist');
      await new Promise(r=>setTimeout(r,60));
      var clip = document.getElementById('hClip'), cv = document.getElementById('histCanvas'), leg = document.getElementById('hLegacy');
      if(!clip || !cv || !leg) return {err:'missing nodes'};
      var drw = document.getElementById('hClipLeg');
      var hStart = drw ? drw.getBoundingClientRect().height : -2;
      clip.click();
      var sameClip = clip === document.getElementById('hClip');
      var sameCv = cv === document.getElementById('histCanvas');
      var drw2 = document.getElementById('hClipLeg');
      var sameDrw = drw === drw2;
      await new Promise(r=>setTimeout(r,80));
      var hMid = drw2.getBoundingClientRect().height;
      await new Promise(r=>setTimeout(r,340));
      var hEnd = drw2.getBoundingClientRect().height;
      var legDrw = document.getElementById('hLegacyTip');
      var lh0 = legDrw ? legDrw.getBoundingClientRect().height : -2;
      leg.click();
      var sameLeg = leg === document.getElementById('hLegacy');
      await new Promise(r=>setTimeout(r,80));
      var lhMid = legDrw.getBoundingClientRect().height;
      await new Promise(r=>setTimeout(r,340));
      var lhEnd = legDrw.getBoundingClientRect().height;
      var sameCv2 = cv === document.getElementById('histCanvas');
      leg.click();
      clip.click();
      await new Promise(r=>setTimeout(r,360));
      return { sameClip:sameClip, sameCv:sameCv, sameCv2:sameCv2, sameDrw:sameDrw, sameLeg:sameLeg,
               hStart:hStart, hMid:+hMid.toFixed(1), hEnd:+hEnd.toFixed(1),
               lh0:lh0, lhMid:+lhMid.toFixed(1), lhEnd:+lhEnd.toFixed(1),
               legOff: !document.getElementById('hLegacy').checked,
               clipOff: !document.getElementById('hClip').checked && !document.getElementById('hClipLeg').classList.contains('open') };
    })()`);
    check(morphHist && morphHist.sameClip && morphHist.sameCv && morphHist.sameCv2 && morphHist.sameDrw && morphHist.sameLeg &&
          morphHist.legOff && morphHist.clipOff,
      `右栏持久节点：直方图开关切换后 #histCanvas / #hClip / #hLegacy / 抽屉节点引用不变，不整栏重建（${JSON.stringify(morphHist)}）`);
    check(morphHist && morphHist.hStart === 0 && morphHist.hMid > 1 && morphHist.hMid < morphHist.hEnd - 1.5 &&
          morphHist.lh0 === 0 && morphHist.lhMid > 1 && morphHist.lhMid < morphHist.lhEnd - 1.5 && morphHist.hEnd > 10 && morphHist.lhEnd > 10,
      `右栏平滑展开：clip 图例 / 旧版提示抽屉 0→中段→终态高度连续增长（${JSON.stringify(morphHist)}）`);

    /* 2026-12-18：新版直方图 x 轴左右边界竖线（绘图区 x 2..458，竖线落在 x=2 / x=457 列） */
    const edgeLines = await ev(`(async function(){
      function lumOf(d, x, y){ var i=(y*460+x)*4; return d[i]*0.299 + d[i+1]*0.587 + d[i+2]*0.114; }
      function grab(src){ return new Promise(function(res, rej){ var im = new Image(); im.onload = function(){ var c=document.createElement('canvas'); c.width=460; c.height=220; var g=c.getContext('2d'); g.drawImage(im,0,0); res(g.getImageData(0,0,460,220).data); }; im.onerror=rej; im.src=src; }); }
      function myCanvas(id){ var c=document.getElementById(id); return c.getContext('2d').getImageData(0,0,460,220).data; }
      __jp.mode('hist');
      var pL = await grab(__jp.hist460('lum')[2]);
      var cL = myCanvas('histCanvas');
      var dLL = lumOf(cL,2,110) - lumOf(pL,2,110), dLR = lumOf(cL,457,110) - lumOf(pL,457,110);
      var lMid = Math.abs(lumOf(cL,200,60) - lumOf(pL,200,60)) < 0.01;
      __jp.mode('rgb');
      var pR = await grab(__jp.hist460('rgb')[2]);
      var cR = myCanvas('rgbCanvas');
      var dRL = lumOf(cR,2,110) - lumOf(pR,2,110), dRR = lumOf(cR,457,110) - lumOf(pR,457,110);
      var rMid = Math.abs(lumOf(cR,200,60) - lumOf(pR,200,60)) < 0.01;
      __jp.mode('hist');
      /* 旧版直方图视图不应出现边界竖线：勾旧版后该列像素应与纯旧版渲染一致 */
      var swL = document.getElementById('hLegacy'); swL.click();
      var pLL = await grab(__jp.hist460('lum')[2]);
      var cLL = myCanvas('histCanvas');
      var legOff = Math.abs(lumOf(cLL,3,110) - lumOf(pLL,3,110)) < 0.01 && Math.abs(lumOf(cLL,456,110) - lumOf(pLL,456,110)) < 0.01;
      document.getElementById('hLegacy').click();
      return { lLeft:dLL < -8, lRight:dLR < -8, lMid:lMid, rLeft:dRL < -8, rRight:dRR < -8, rMid:rMid, legOff:legOff,
               dLL:dLL.toFixed(1), dLR:dLR.toFixed(1), dRL:dRL.toFixed(1), dRR:dRR.toFixed(1) };
    })()`);
    check(edgeLines && edgeLines.lLeft && edgeLines.lRight && edgeLines.lMid &&
          edgeLines.rLeft && edgeLines.rRight && edgeLines.rMid && edgeLines.legOff,
      `直方图左右边界竖线（仅新版视图：亮度/RGB 左右列变淡、中部不变；旧版视图不画线）：${JSON.stringify(edgeLines)}`);

    await ev("__jp.mode('dust')");
    await sleep(400);
    const legacyDust = await ev(`(function(){
      var sw = document.getElementById('dLegacy');
      if(!sw) return {err:'no dLegacy'};
      __jp.legacy('dust', false);
      var a = __jp.dust(true);
      var aNon = __jp.dust(false);
      __jp.legacy('dust', true);
      var swOn = !!(document.getElementById('dLegacy') && document.getElementById('dLegacy').checked);
      var b = __jp.dust(true);
      var bNon = __jp.dust(false);
      __jp.legacy('dust', false);
      var c = __jp.dust(true);
      var cNon = __jp.dust(false);
      var W0 = __jp.state().canvasW;
      return { aw:a[0], ah:a[1], bw:b[0], bh:b[1], aNonW:aNon[0], bNonW:bNon[0], cNonW:cNon[0], W0:W0,
               swOn:swOn, changed: a[2] !== b[2], restored: c[2] === a[2],
               changedNon: bNon[2] !== aNon[2], restoredNon: cNon[2] === aNon[2] };
    })()`);
    check(legacyDust && legacyDust.swOn && legacyDust.bw === legacyDust.aw && legacyDust.changed && legacyDust.restored,
      `旧版除尘图开关（严格 1:1）：开启走旧版 1024 宽 Q16 管线，关闭还原新版（${JSON.stringify(legacyDust)}）`);
    check(legacyDust && legacyDust.aNonW === legacyDust.W0 && legacyDust.bNonW === legacyDust.W0 &&
          legacyDust.cNonW === legacyDust.W0 && legacyDust.restoredNon,
      `旧版除尘图开关（非严格 1:1）：旧版走全分辨率 LUT 管线，关闭还原新版（${JSON.stringify(legacyDust)}）`);

    /* 2026-12-19：多轮同工具重渲染后面板事件不重复绑定（持久节点 + AbortController 重绑） */
    const morphDust = await ev(`(async function(){
      __jp.mode('dust');
      for(var i=0;i<3;i++){ __jp.legacy('dust', i % 2 === 0); await new Promise(r=>setTimeout(r,40)); }
      __jp.legacy('dust', false);
      var drw = document.getElementById('dFbDrawer');
      if(!drw) return {err:'no dFbDrawer'};
      var open0 = drw.classList.contains('open');
      document.getElementById('dFbToggle').click();
      await new Promise(r=>setTimeout(r,60));
      var open1 = document.getElementById('dFbDrawer').classList.contains('open');
      document.getElementById('dFbToggle').click();
      await new Promise(r=>setTimeout(r,60));
      var open2 = document.getElementById('dFbDrawer').classList.contains('open');
      await new Promise(r=>setTimeout(r,360));
      return { same: drw === document.getElementById('dFbDrawer'), open0: open0, open1: open1, open2: open2 };
    })()`);
    check(morphDust && morphDust.same && morphDust.open0 === false && morphDust.open1 === true && morphDust.open2 === false,
      `右栏事件不重复绑定：3 次重渲染后点一次人工纠错只开一次、再点一次关闭（${JSON.stringify(morphDust)}）`);

    /* 2026-12-19：LR 面板顺序（显示标注→放大镜→隐藏效果→关闭机身保护）与未联动灰字禁用 */
    const lrPanelUI = await ev(`(function(){
      __jp.mode('dust');
      var box = document.getElementById('lrBox');
      if(!box) return {err:'no lrBox'};
      var sws = Array.prototype.slice.call(box.querySelectorAll('.dbody > label.sw'));
      var order = sws.map(function(l){ var sp=l.querySelector('span'); return sp ? sp.textContent : ''; });
      var fx = document.getElementById('dHideFx'), bg = document.getElementById('dBodyGuard');
      var lfx = fx && fx.closest('label'), lbg = bg && bg.closest('label');
      return { order: order,
               fxDis: !!(fx && fx.disabled), bgDis: !!(bg && bg.disabled),
               fxCls: lfx ? lfx.className : '', bgCls: lbg ? lbg.className : '',
               fxColor: lfx ? getComputedStyle(lfx.querySelector('span')).color : '',
               bgColor: lbg ? getComputedStyle(lbg.querySelector('span')).color : '',
               scanColor: getComputedStyle(document.getElementById('dScanOn').closest('label').querySelector('span')).color };
    })()`);
    check(lrPanelUI && lrPanelUI.order.join('|') === '显示标注|启用放大镜 (3.5×)|隐藏效果|关闭机身保护' &&
          lrPanelUI.fxDis && lrPanelUI.bgDis && lrPanelUI.fxColor === 'rgb(122, 132, 144)' &&
          lrPanelUI.bgColor === 'rgb(122, 132, 144)' && lrPanelUI.fxCls.indexOf('dis') >= 0 && lrPanelUI.bgCls.indexOf('dis') >= 0,
      `LR 面板开关顺序与禁用态：放大镜在隐藏效果之上；未联动时隐藏效果/关闭机身保护灰字禁用（${JSON.stringify(lrPanelUI)}）`);

    /* 2026-12-19：设置·LR联动 分组与灵敏度下拉选择（瑞士通栏 / 晴空圆角卡片） */
    const setLR = await ev(`(function(){
      var sel = document.getElementById('lrSetSens');
      var opts = sel ? Array.prototype.slice.call(sel.options).map(function(o){ return o.value; }) : [];
      var pane = document.querySelector('#msetMain .mset-pane[data-spane="lr"]');
      var grps = pane ? pane.querySelectorAll('.mset-grp') : [];
      var root = document.documentElement;
      var prev = root.getAttribute('data-theme') || 'swiss-avionics';
      function snap(t){
        root.setAttribute('data-theme', t);
        var bd = getComputedStyle(grps[0].querySelector('.mset-grp-bd'));
        var box = getComputedStyle(pane.querySelector('.mset-box'));
        var lbl = getComputedStyle(grps[0].querySelector('.mset-sec-lbl'));
        return { bdL: bd.borderLeftWidth, bdR: bd.borderRightWidth, radius: bd.borderTopLeftRadius,
                 boxPadL: box.paddingLeft, lblBg: lbl.backgroundColor };
      }
      var sw = snap('swiss-avionics');
      var cl = snap('clear-daylight');
      root.setAttribute('data-theme', prev);
      return { isSelect: !!(sel && sel.tagName === 'SELECT'), opts: opts, grps: grps.length,
               swissBdL: sw.bdL, swissBdR: sw.bdR, swissBoxPadL: sw.boxPadL, swissLblBg: sw.lblBg,
               clearBdRadius: cl.radius, clearBdL: cl.bdL, clearBoxPadL: cl.boxPadL, clearLblBg: cl.lblBg };
    })()`);
    check(setLR && setLR.isSelect && setLR.opts.join(',') === 'low,std,high' && setLR.grps === 3 &&
          setLR.swissBdL === '0px' && setLR.swissBdR === '0px' && setLR.swissBoxPadL === '0px' &&
          setLR.swissLblBg === 'rgb(36, 40, 44)' && setLR.clearBdRadius === '12px' && setLR.clearBdL === '1px' &&
          setLR.clearBoxPadL === '20px' && setLR.clearLblBg === 'rgba(0, 0, 0, 0)',
      `设置·LR联动：灵敏度下拉(low/std/high) + 3 组选项；瑞士航电通栏(无左右边框/黑底标题)、晴空琉璃圆角卡片框起（${JSON.stringify(setLR)}）`);

    const st = await ev('__jp.state()');
    check(st && st.canvasW > 0, `示例图已载入（${st && st.canvasW}×${st && st.canvasH}）`);

    /* 2026-12-19：官方亮度/三通道直方图获取与拖入官方图对比已取消并从 UI 删除 */
    const noOffUI = await ev(`(function(){
      function snap(mode){
        return new Promise(function(res){
          __jp.mode(mode);
          setTimeout(function(){
            var p = document.getElementById('options');
            var txt = p ? p.innerText : '';
            res({
              mode: mode,
              ids: ['oRun','oDrop','oGet','oOpen','oView','oSave','oReset','oPrev'].filter(function(id){ return !!document.getElementById(id); }),
              txtOff: /官方(亮度|三通道)直方图|拖入|逐像素 MAE/.test(txt),
              hasSave: !!document.getElementById(mode === 'rgb' ? 'rSave' : 'hSave'),
              hasCv: !!document.getElementById(mode === 'rgb' ? 'rgbCanvas' : 'histCanvas'),
              hasLegacy: !!document.getElementById('hLegacy'),
              hasView: !!document.getElementById('lbView')
            });
          }, 220);
        });
      }
      return snap('hist').then(function(h){
        return snap('rgb').then(function(r){
          return { hist: h, rgb: r, offFeedGone: typeof __jp.offFeed === 'undefined' };
        });
      });
    })()`);
    check(noOffUI && noOffUI.offFeedGone &&
          noOffUI.hist.ids.length === 0 && !noOffUI.hist.txtOff && noOffUI.hist.hasSave && noOffUI.hist.hasCv && noOffUI.hist.hasLegacy && noOffUI.hist.hasView &&
          noOffUI.rgb.ids.length === 0 && !noOffUI.rgb.txtOff && noOffUI.rgb.hasSave && noOffUI.rgb.hasCv && noOffUI.rgb.hasLegacy && noOffUI.rgb.hasView,
      `直方图面板已移除官方亮度/三通道直方图获取与拖入官方图对比入口，保留本地直方图/旧版对照/保存/大图（${JSON.stringify(noOffUI)}）`);

    /* 2026-12-18：新曝光诊断口径合成图断言（溢出看超出 ±1 堆积，不足看端坐标离 ±1 距离） */
    const expoSyn = await ev(`(async function(){
      function mk(W, H, fn){
        return new Promise(function(res){
          var c = document.createElement('canvas'); c.width=W; c.height=H;
          var g = c.getContext('2d'); fn(g, W, H);
          c.toBlob(function(b){ res(new File([b], 'syn_'+W+'.png', {type:'image/png'})); }, 'image/png');
        });
      }
      function load(file, en){
        return new Promise(function(res, rej){
          __jp.loadFile(file);
          var t0 = Date.now();
          (function poll(){
            var e = __jp.expo();
            if(e && e.n === en) return res(e);
            if(Date.now()-t0 > 5000) return rej(new Error('timeout n='+en+' got '+(e&&e.n)));
            setTimeout(poll, 40);
          })();
        });
      }
      function gray(g,W,H){ g.fillStyle='rgb(128,128,128)'; g.fillRect(0,0,W,H); }
      /* 1) 纯中灰 128：无溢出，端坐标停在中间 → 高光不足 + 暗部不足 + 影调偏平 */
      var f1 = await mk(800,600,function(g,W,H){ gray(g,W,H); });
      var e1 = await load(f1, 200*150);
      /* 2) 全量程横向渐变 0..255：两端贴 ±1、无显著溢出 → 正常 + 对比度过高 */
      var f2 = await mk(812,600,function(g,W,H){
        for(var x=0;x<W;x++){ var v = Math.round(x/(W-1)*255); g.fillStyle='rgb('+v+','+v+','+v+')'; g.fillRect(x,0,1,H); }
      });
      var e2 = await load(f2, 203*150);
      /* 3) 中灰底 + 顶部 5% 纯白 + 底部 5% 纯黑 → 高光溢出 + 暗部溢出 */
      var f3 = await mk(824,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(255,255,255)'; g.fillRect(0,0,W,30);
        g.fillStyle='rgb(0,0,0)'; g.fillRect(0,H-30,W,30);
      });
      var e3 = await load(f3, 206*150);
      /* 4) 中灰底 + 顶部 6px 纯白（采样 2/150 行 ≈1.33%，介于 0.8% 与 2% 之间）→ 轻度高光溢出 + 暗部不足（中灰没到 −1） */
      var f4 = await mk(836,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(255,255,255)'; g.fillRect(0,0,W,6);
      });
      var e4 = await load(f4, 209*150);
      /* 5) 中灰底 + 右侧 25% 亮度 245：右 0.1 段占比 R 高达 25%，但右极值点 u=0.918（<0.93）
            → 极值点不够接近边界，不看 R，直接判“高光不足（欠曝）”（fail） */
      var f5 = await mk(800,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(245,245,245)'; g.fillRect(600,0,200,H);
      });
      var e5 = await load(f5, 200*150);
      /* 6) 中灰底 + 极小 252 亮块（采样 6 点 ≈0.02%，R=0.02% 低于 TAIL_MIN 0.2%）：
           右极值点 u=0.973（0.93–0.98）基础档 warn，邻近区 E_hi 0.02% < EDGE_MIN 0.05% → 降档 fail */
      var f6 = await mk(808,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(252,252,252)'; g.fillRect(396,0,8,12);
      });
      var e6 = await load(f6, 202*150);
      /* 7) 中灰底 + 顶部 30px 亮度 253（采样 8/150 行 = 5.33%）：u_hi 0.980 ≥0.98、R≥0.2%、E_hi≥0.05% → 高光正常 */
      var f7 = await mk(600,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(253,253,253)'; g.fillRect(0,0,W,30);
      });
      var e7 = await load(f7, 150*150);
      /* 8) 中灰底 + 右侧 33% 亮度 245 + 极小 253 亮块：基础档 u_hi≥0.98 且 R 33% → 正常；
           但邻近区 [251..253] 只有 6 个采样点（E_hi≈0.026% < 0.05%）→ 降档为轻度高光不足（warn） */
      var f8 = await mk(604,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(245,245,245)'; g.fillRect(404,0,200,H);
        g.fillStyle='rgb(253,253,253)'; g.fillRect(396,0,8,12);
      });
      var e8 = await load(f8, 151*150);
      /* 9) 中灰底 + 极小 247 亮块：u_hi≈0.934（0.93–0.98）基础档 warn，E_hi≈0.026% < 0.05% → 降档 fail */
      var f9 = await mk(612,600,function(g,W,H){
        gray(g,W,H);
        g.fillStyle='rgb(247,247,247)'; g.fillRect(396,0,8,12);
      });
      var e9 = await load(f9, 153*150);
      /* 状态文字配色：轻度（warn）必须是黄色，不能落到 .kv b.warn 的红色 */
      function colorOf(cls){
        var w = document.createElement('div'); w.className = 'kv';
        w.innerHTML = '<span>t</span><b class="exp-val ' + cls + '">x</b>';
        document.body.appendChild(w);
        var c = getComputedStyle(w.querySelector('b')).color;
        document.body.removeChild(w);
        return c;
      }
      var col = { ok:colorOf('ok'), warn:colorOf('warn'), fail:colorOf('fail') };
      return { col: col,
        e1:{hi:e1.hi.label+'/'+e1.hi.sev, lo:e1.lo.label+'/'+e1.lo.sev, con:e1.con.label+'/'+e1.con.sev, OH:e1.OH, OL:e1.OL, status:e1.status, summary:e1.summary},
        e2:{hi:e2.hi.label, lo:e2.lo.label, exp:e2.exp.label, con:e2.con.label+'/'+e2.con.sev, status:e2.status, iLo:e2.iLo, iHi:e2.iHi},
        e3:{hi:e3.hi.label+'/'+e3.hi.sev, lo:e3.lo.label+'/'+e3.lo.sev, OH:+e3.OH.toFixed(2), OL:+e3.OL.toFixed(2), status:e3.status},
        e4:{hi:e4.hi.label+'/'+e4.hi.sev, lo:e4.lo.label+'/'+e4.lo.sev, OH:+e4.OH.toFixed(2), status:e4.status},
        e5:{hi:e5.hi.label+'/'+e5.hi.sev, iHi:e5.iHi, uHi:+e5.uHi.toFixed(3), R:+e5.R.toFixed(2), status:e5.status},
        e6:{hi:e6.hi.label+'/'+e6.hi.sev, iHi:e6.iHi, uHi:+e6.uHi.toFixed(3), R:+e6.R.toFixed(3), EHi:+e6.EHi.toFixed(3), demoted:!!e6.hi.demoted, status:e6.status},
        e7:{hi:e7.hi.label+'/'+e7.hi.sev, iHi:e7.iHi, uHi:+e7.uHi.toFixed(3), R:+e7.R.toFixed(2), EHi:+e7.EHi.toFixed(2), demoted:!!e7.hi.demoted},
        e8:{hi:e8.hi.label+'/'+e8.hi.sev, iHi:e8.iHi, uHi:+e8.uHi.toFixed(3), R:+e8.R.toFixed(2), EHi:+e8.EHi.toFixed(3), demoted:!!e8.hi.demoted},
        e9:{hi:e9.hi.label+'/'+e9.hi.sev, iHi:e9.iHi, uHi:+e9.uHi.toFixed(3), R:+e9.R.toFixed(3), EHi:+e9.EHi.toFixed(3), demoted:!!e9.hi.demoted}
      };
    })()`);
    check(expoSyn && expoSyn.e1 && expoSyn.e1.hi === '高光不足（欠曝）/fail' && expoSyn.e1.lo === '暗部不足/fail' &&
          expoSyn.e1.con === '影调偏平/warn' && expoSyn.e1.OH === 0 && expoSyn.e1.OL === 0,
      `曝光新口径（纯中灰）：无溢出但端坐标不足 → 高光不足（欠曝） + 暗部不足 + 影调偏平（${JSON.stringify(expoSyn && expoSyn.e1)}）`);
    check(expoSyn && expoSyn.e2 && expoSyn.e2.hi === '高光正常' && expoSyn.e2.lo === '暗部正常' &&
          expoSyn.e2.exp === '曝光正常' && expoSyn.e2.con === '对比度过高/warn' && expoSyn.e2.iLo === 0 && expoSyn.e2.iHi >= 254,
      `曝光新口径（全量程渐变）：两端贴 ±1、无溢出 → 高光/暗部正常，两端尾区都高判对比度过高（${JSON.stringify(expoSyn && expoSyn.e2)}）`);
    check(expoSyn && expoSyn.e3 && expoSyn.e3.hi === '高光溢出/fail' && expoSyn.e3.lo === '暗部溢出/fail' && expoSyn.e3.status === 'fail',
      `曝光新口径（5% 纯白 + 5% 纯黑）：超出 ±1 堆积 → 高光溢出 + 暗部溢出（${JSON.stringify(expoSyn && expoSyn.e3)}）`);
    check(expoSyn && expoSyn.e4 && expoSyn.e4.hi === '轻度高光溢出/warn' && expoSyn.e4.lo === '暗部不足/fail',
      `曝光新口径（≈1.33% 纯白）：轻度高光溢出（warn，2% 才判溢出），中灰无暗部判暗部不足（${JSON.stringify(expoSyn && expoSyn.e4)}）`);
    check(expoSyn && expoSyn.e5 && expoSyn.e5.hi === '高光不足（欠曝）/fail' && expoSyn.e5.R >= 20 && expoSyn.e5.iHi === 245,
      `曝光新口径（右极值点 245 档、R 25%）：u_hi 0.918 <0.93 不看 R，直接判高光不足（欠曝）（${JSON.stringify(expoSyn && expoSyn.e5)}）`);
    check(expoSyn && expoSyn.e6 && expoSyn.e6.hi === '高光不足（欠曝）/fail' && expoSyn.e6.R < 0.2 && expoSyn.e6.iHi === 252 && expoSyn.e6.demoted && expoSyn.e6.EHi < 0.05,
      `曝光新口径（252 档极小亮块）：基础档 warn（0.93–0.98、R 0.02%），邻近区 E_hi <0.05% 降档 fail（${JSON.stringify(expoSyn && expoSyn.e6)}）`);
    check(expoSyn && expoSyn.e7 && expoSyn.e7.hi === '高光正常/ok' && !expoSyn.e7.demoted && expoSyn.e7.iHi === 253 && expoSyn.e7.R >= 0.2 && expoSyn.e7.EHi >= 0.05,
      `曝光新口径（253 档 5.33%）：u_hi ≥0.98、R≥0.2%、E_hi≥0.05% → 高光正常（${JSON.stringify(expoSyn && expoSyn.e7)}）`);
    check(expoSyn && expoSyn.e8 && expoSyn.e8.hi === '轻度高光不足/warn' && expoSyn.e8.demoted && expoSyn.e8.iHi === 253 && expoSyn.e8.R >= 20 && expoSyn.e8.EHi < 0.05,
      `曝光新口径（245 大块 + 253 极小亮块）：基础档高光正常，邻近区 E_hi <0.05% 降档为轻度高光不足（${JSON.stringify(expoSyn && expoSyn.e8)}）`);
    check(expoSyn && expoSyn.e9 && expoSyn.e9.hi === '高光不足（欠曝）/fail' && expoSyn.e9.demoted && expoSyn.e9.iHi === 247 && expoSyn.e9.EHi < 0.05,
      `曝光新口径（247 档极小亮块）：基础档 warn，邻近区 E_hi <0.05% 降档 fail（${JSON.stringify(expoSyn && expoSyn.e9)}）`);

    check(expoSyn && expoSyn.col && expoSyn.col.warn === 'rgb(154, 111, 0)' && expoSyn.col.fail === 'rgb(198, 40, 40)' && expoSyn.col.ok === 'rgb(21, 128, 61)',
      `曝光行状态色：轻度(warn) 黄色 rgb(154, 111, 0)，fail 红、ok 绿不被 .kv b.warn 覆盖（${JSON.stringify(expoSyn && expoSyn.col)}）`);
    /* 2026-12-19：通用块（非抽屉）新增时自动高度渐显——除尘比对结果插入 #dView / .stat3 / canvas */
    const morphInsert = await ev(`(async function(){
      __jp.mode('dust');
      await new Promise(r=>setTimeout(r,1000));
      var cmos = document.getElementById('cmosBox');
      var preView = !!document.getElementById('dView');
      var dustUrl = __jp.dust(false)[2];
      var p = __jp.feedDust(dustUrl);
      p.catch(function(){});
      var waited = 0;
      while(!document.getElementById('dView') && waited < 1500){ await new Promise(r=>setTimeout(r,20)); waited += 20; }
      await new Promise(r=>setTimeout(r,50));
      var v = document.getElementById('dView');
      var row = v ? v.parentElement : null;
      var hMid = row ? row.getBoundingClientRect().height : -1;
      var anims = row ? row.getAnimations().length : 0;
      await p;
      await new Promise(r=>setTimeout(r,380));
      var row2 = v ? v.parentElement : null;
      var hEnd = row2 ? row2.getBoundingClientRect().height : -1;
      return { preView: preView, hasView: !!v, sameRow: row === row2, sameCmos: cmos === document.getElementById('cmosBox'),
               hMid: +hMid.toFixed(1), hEnd: +hEnd.toFixed(1), anims: anims };
    })()`);
    check(morphInsert && morphInsert.preView === false && morphInsert.hasView && morphInsert.sameRow && morphInsert.sameCmos &&
          morphInsert.hMid > 0 && morphInsert.hMid < morphInsert.hEnd - 1 && morphInsert.anims > 0,
      `右栏通用块自动高度渐显：比对结果插入行从 0 展开、已有节点保持复用（${JSON.stringify(morphInsert)}）`);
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
