'use strict';
/* 图片试车台 · Lightroom 联动工作台 无头冒烟测试
 *
 * 用法：node jetphotos-tools/smoke-lr.js
 * 通过注入模拟的 window.__jpDesktop.lrDust 驱动：会话到达 → 自动分析 →
 * 工作台面板/标注/删点/撤销/写回 → 设置页与使用说明章节，全流程无 JS 异常。
 */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const CHROME = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Chromium.app/Contents/MacOS/Chromium','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].find(p=>fs.existsSync(p))||'';
const FILE='file://'+path.resolve(__dirname,'index.html');
const PORT=9700+Math.floor(Math.random()*100);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function httpJson(p){return new Promise((res,rej)=>{http.get({port:PORT,path:p,host:'127.0.0.1'},r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>{try{res(JSON.parse(b))}catch(e){rej(e)}})}).on('error',rej)})}
class CDP{constructor(ws){this.ws=ws;this.id=0;this.pending=new Map();this.handlers=[];ws.onmessage=ev=>{const m=JSON.parse(ev.data);if(m.id&&this.pending.has(m.id)){const{res,rej}=this.pending.get(m.id);this.pending.delete(m.id);m.error?rej(new Error(JSON.stringify(m.error))):res(m.result)}else if(m.method){for(const f of this.handlers)f(m)}}}send(method,params={},sessionId){const id=++this.id;return new Promise((res,rej)=>{this.pending.set(id,{res,rej});this.ws.send(JSON.stringify({id,method,params,sessionId}))})}}

const MOCK = `
window.__mockLog = [];
window.__mock = {};
(function(){
  function mkPlan(){
    return {
      schemaVersion:'1.0',
      engine:{ detector:'dust-v14-sky', segmenter:'rmbg14-refiner', planner:'heal-planner-v1' },
      image:{ width:320, height:240 }, masks:{},
      spots:[
        { id:'sp_001', origin:'auto', enabled:true, zone:'clear', edgeCase:'pure_sky', confidence:0.9,
          target:{ shape:'ellipse', cx:0.30, cy:0.35, radius:0.035, feather:0.7, opacity:1 },
          source:{ cx:0.38, cy:0.38, score:0.8, candidates:[{cx:0.38,cy:0.38,score:0.8},{cx:0.42,cy:0.38,score:0.6}] },
          verify:{ eqResidualDelta:0.001, edgeRingArtifact:0.001, passed:true } },
        { id:'sp_002', origin:'auto', enabled:true, zone:'clear', edgeCase:'aircraft_boundary', confidence:0.8,
          target:{ shape:'paint', feather:0.55, opacity:1, brushRadius:0.02, dabs:[{x:0.62,y:0.66,r:0.02},{x:0.65,y:0.68,r:0.018}], pinX:0.62, pinY:0.66 },
          source:{ cx:0.70, cy:0.70, score:0.7, candidates:[] },
          verify:{ eqResidualDelta:0.001, edgeRingArtifact:0.001, passed:true } },
        { id:'sp_003', origin:'auto', enabled:true, zone:'clear', edgeCase:'pure_sky', confidence:0.6,
          target:{ shape:'ellipse', cx:0.20, cy:0.25, radius:0.022, feather:0.7, opacity:1 },
          source:{ cx:0.28, cy:0.28, score:0.6, candidates:[{cx:0.28,cy:0.28,score:0.6}] },
          verify:{ eqResidualDelta:0.05, edgeRingArtifact:0.02, passed:false } }
      ],
      meta:{}
    };
  }
  function mkPreview(){
    var c=document.createElement('canvas'); c.width=320; c.height=240;
    var g=c.getContext('2d');
    var gr=g.createLinearGradient(0,0,320,240); gr.addColorStop(0,'#8fb6dd'); gr.addColorStop(1,'#cfe0ef');
    g.fillStyle=gr; g.fillRect(0,0,320,240);
    g.fillStyle='#5c6672'; g.fillRect(200,150,90,60);
    return c.toDataURL('image/jpeg',0.9);
  }
  window.__mock.previewUrl = null;
  window.__mock.analyzeImpl = function(){
    if(!window.__mock.previewUrl) window.__mock.previewUrl = mkPreview();
    // 4x3 forbidden grid: bottom row + last column forbidden
    var gb = new Uint8Array(2);
    // cells: idx = gy*4+gx; mark gx=3 all rows, gy=2 all cols
    for(var gy=0; gy<3; gy++) for(var gx=0; gx<4; gx++){ if(gx===3 || gy===2){ var idx=gy*4+gx; gb[idx>>3] |= (1<<(idx&7)); } }
    var b64=''; for(var i=0;i<gb.length;i++) b64 += String.fromCharCode(gb[i]);
    return { ok:true, plan:mkPlan(), previewDataUrl:window.__mock.previewUrl, forbiddenGrid:{ w:4, h:3, bits:btoa(b64) }, stats:{ width:320, height:240, spots:3, skyRatio:0.7, subjectRatio:0.2 } };
  };
  var settings={ channelPreference:'auto', safetyMarginPct:2, featherSky:0.7, featherEdge:0.55, debounceSync:false, debounceMs:1500, autoSwitchOnSession:true, rawDirs:[], previewMaxEdge:1600 };
  var plugin={ installed:true, version:'1.0.0', sourceVersion:'1.0.0', needsUpdate:false, pluginDir:'/tmp/JPWorkbench.lrplugin', sourceAvailable:true };
  var status={ pluginOnline:true, port:51234, phase:'connected', plugin:{ lrVersion:'14.5' } };
  var api = {
    status: function(){ return Promise.resolve({ ok:true, status:status, settings:settings, plugin:plugin, platform:'darwin', statePath:'/tmp/lr-bridge.json' }); },
    setSettings: function(p){ Object.assign(settings,p); return Promise.resolve({ ok:true, settings:settings }); },
    pluginDetect: function(){ return Promise.resolve(plugin); },
    pluginInstall: function(){ return Promise.resolve({ ok:true, action:'unchanged', detect:plugin }); },
    pluginReveal: function(){ return Promise.resolve({ ok:true }); },
    testConnection: function(){ return Promise.resolve({ ok:true, online:true, status:status }); },
    consumeSession: function(){ return Promise.resolve({ ok:true, session:null }); },
    analyze: function(p){
      window.__mockLog.push(['analyze', !!p]);
      if(window.__mock.holdAnalyze){
        return new Promise(function(res){ window.__mock.pendingResolve = function(){ window.__mock.holdAnalyze = false; res(window.__mock.analyzeImpl(p)); }; });
      }
      return Promise.resolve(window.__mock.analyzeImpl(p));
    },
    apply: function(p){ window.__mockLog.push(['apply', p.spotIds && p.spotIds.length, !!p.skipForbidden]); return Promise.resolve({ ok:true, info:{ channel:'catalog', addedCount:(p.spotIds||[]).length }, previewDataUrl:window.__mock.previewUrl }); },
    undo: function(p){ window.__mockLog.push(['undo']); return Promise.resolve({ ok:true }); },
    findPhoto: function(p){ return Promise.resolve({ ok:true, source:'catalog', match:{ ok:true, ambiguous:false, best:{ path:'/raw/DSC001.ARW', fileName:'DSC001.ARW', photoId:'123' }, matches:[{ path:'/raw/DSC001.ARW', fileName:'DSC001.ARW', photoId:'123' }] } }); },
    openSession: function(p){ window.__mockLog.push(['openSession', p.rawPath]); return Promise.resolve({ ok:true }); },
    reexportPreview: function(){ return Promise.resolve({ ok:false }); },
    enhance: function(p){
      window.__mockLog.push(['enhance', !!p.on]);
      window.__mock.enhanceCalls = window.__mock.enhanceCalls || [];
      window.__mock.enhanceCalls.push(p);
      return Promise.resolve({ ok:true, orig:{ ToneCurvePV2012Red:[[0,0],[255,255]], ToneCurvePV2012Green:false } });
    },
    launchLR: function(){ return Promise.resolve({ ok:true }); },
    onStatus: function(cb){ window.__mock.statusCb=cb; },
    onSession: function(cb){ window.__mock.sessionCb=cb; },
    onEvent: function(cb){ window.__mock.eventCb=cb; }
  };
  window.__jpDesktop = { isDesktop:true, platform:'darwin', version:'1.0.5', lrDust:api };
})();
`;

(async()=>{
  const chrome=spawn(CHROME,['--headless=new','--disable-gpu','--no-sandbox','--allow-file-access-from-files','--disable-dev-shm-usage','--window-size=1320,880',`--remote-debugging-port=${PORT}`,`--user-data-dir=/tmp/jp-lr-smoke-${PORT}`,'about:blank'],{stdio:['ignore','pipe','pipe']});
  chrome.stderr.on('data',()=>{});
  let fails=0;
  const check=(c,m)=>{console.log((c?'  ok   ':'  FAIL ')+m); if(!c) fails++;};
  try{
    let ver=null;
    for(let i=0;i<80;i++){ try{ ver=await httpJson('/json/version'); break; }catch(e){ await sleep(250); } }
    if(!ver) throw new Error('chrome timeout');
    const ws=new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
    const cdp=new CDP(ws);
    const {targetId}=await cdp.send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await cdp.send('Target.attachToTarget',{targetId,flatten:true});
    await cdp.send('Page.enable',{},sessionId);
    await cdp.send('Runtime.enable',{},sessionId);
    const errors=[];
    cdp.handlers.push(m=>{ if(m.method==='Runtime.exceptionThrown'){ errors.push(JSON.stringify(m.params.exceptionDetails).slice(0,300)); } });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument',{source:MOCK},sessionId);
    const ev=async expr=>{ const r=await cdp.send('Runtime.evaluate',{expression:expr,returnByValue:true,awaitPromise:true},sessionId); if(r.exceptionDetails) errors.push('EVAL '+JSON.stringify(r.exceptionDetails).slice(0,300)); return r.result&&r.result.value; };
    await cdp.send('Page.navigate',{url:FILE+'#demo'},sessionId);
    await sleep(2200);
    check(await ev('typeof window.__jp === "object"'), '__jp mounted');
    await ev("__jp.mode('dust')");
    await sleep(900);
    check(await ev("!!document.getElementById('lrBox')"), 'lrBox panel rendered');
    check(await ev("document.getElementById('lrBox').innerText.indexOf('Lightroom')>=0"), 'lrBox has Lightroom title');
    check(await ev("!!document.getElementById('cmosBox') && document.querySelectorAll('#options .dscan .dhd span').length>=1 && Array.prototype.some.call(document.querySelectorAll('#options .dscan .dhd span'),function(x){return x.textContent==='CMOS 脏点自动识别';}) && document.getElementById('options').innerText.indexOf('Lightroom 联动')<0"), 'unified card: LR content merged into CMOS auto-detect card (no separate LR card)');
    check(await ev("document.getElementById('lrAddBtn').disabled===true && document.getElementById('lrBrushBtnTop').disabled===true && document.getElementById('lrApplyBtn').disabled===true && document.getElementById('dHideFx').disabled===true && document.getElementById('dBodyGuard').disabled===true && document.getElementById('lrUndo').disabled===true"), 'no LR linkage: repair tools are greyed out (disabled)');
    check(await ev("!document.getElementById('dHeatOn') && document.getElementById('options').innerText.indexOf('热力')<0"), 'heatmap switch removed entirely');
    check(await ev("!!document.getElementById('lrConnPill') && document.getElementById('lrConnPill').classList.contains('on') && !document.getElementById('lrPill')"), 'LR connected pill lives in 当前照片 header, floating bubble removed');
    await ev("window.__mock.sessionCb({ id:'sess_1', fileName:'DSC001.ARW', rawPath:'/raw/DSC001.ARW', photoId:'123', tempExportJpgPath:'/tmp/x.jpg', mode:'review' })");
    await sleep(900);
    check(await ev("document.querySelectorAll('.lritem').length===3"), '3 spot rows rendered');
    check(await ev("!!document.getElementById('lrApplyBtn')"), 'apply button rendered');
    check(await ev("document.getElementById('options').innerText.indexOf('应用到 Lightroom（共 2 处）')>=0"), 'panel text has apply: 应用到 Lightroom（共 X 处）');
    check(await ev("document.getElementById('lrApplyBtn').textContent.indexOf('2 处')>=0"), 'QC-failed auto spot excluded from apply count');
    check(await ev("!!document.querySelector('[data-lrconfirm]') && document.getElementById('options').innerText.indexOf('待确认')>=0"), 'pending QC spot marked 待确认 with confirm button');
    check(await ev("!!document.getElementById('lrAddBtn') && !!document.getElementById('lrBrushBtnTop')"), 'add-circle and brush buttons present');
    check(await ev("document.getElementById('lrAddBtn').textContent.indexOf('修复点')>=0 && document.getElementById('options').innerText.indexOf('圆点')<0 && document.getElementById('options').innerText.indexOf('关预览')<0 && !document.getElementById('lrTogglePreview') && !document.getElementById('lrColorToggle')"), 'renamed to ＋修复点 / 修复点 tag, preview & colour buttons removed');
    const fiLR = await ev("document.getElementById('fileinfo').innerText");
    check(fiLR.indexOf('DSC001.ARW')>=0 && fiLR.indexOf('320 × 240 px')>=0, 'LR session photo info written into 当前照片 bar: ' + JSON.stringify(fiLR));
    // v1.0.15: panel slimmed down — no gear button, no session file row, no resolution span
    check(await ev("!document.getElementById('lrSetBtn') && !document.querySelector('#lrBox .lrfile') && document.getElementById('lrConnPill').textContent.indexOf('LR 已连接')>=0 && document.getElementById('lrConnPill').textContent.indexOf('DSC001.ARW')<0"), 'gear & session file row removed, connected pill shows connection only');
    {
      // v1.0.23b: lrstat 气泡整行删除（连同 lrsteps 步骤条），不再有任何统计条
      const lrstatTxt = String((await ev("(document.querySelector('#lrBox .lrstat')||{textContent:''}).textContent")) || '');
      check(!/\d+×\d+/.test(lrstatTxt), 'panel lrstat no longer shows resolution: ' + JSON.stringify(lrstatTxt.slice(0,80)));
      check(await ev("!document.querySelector('#lrBox .lrstat') && !document.querySelector('#lrBox .lrsteps')"), 'lrstat & lrsteps bubbles removed entirely');
    }
    // paint spot (sp_002): source area shares the same translated shape as the repair blob
    const gPaint = JSON.parse(await ev("JSON.stringify({rect:__jp.lrState().rect, spot:__jp.lrState().spotList[1], view:(function(){var r=document.getElementById('view').getBoundingClientRect(); return {x:r.left,y:r.top};})()})"));
    check(gPaint.spot.shape==='paint' && gPaint.spot.dabs===2, 'paint spot exposed with 2 dabs: '+JSON.stringify(gPaint.spot).slice(0,160));
    {
      // click translated source dab (0.65,0.68)+(0.70-0.62,0.70-0.66)=(0.73,0.72) -> selects sp_002 as source (not body)
      const sxP = gPaint.view.x + gPaint.rect.x + 0.73 * gPaint.rect.w, syP = gPaint.view.y + gPaint.rect.y + 0.72 * gPaint.rect.h;
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:sxP,y:syP,button:'left',clickCount:1},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:sxP,y:syP,button:'left',clickCount:1},sessionId);
      await sleep(350);
      check(await ev("__jp.lrState().activeId==='sp_002'"), 'clicking translated source shape of paint spot selects sp_002');
      const beforeP = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList[1])"));
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:sxP,y:syP,button:'left',clickCount:1},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:sxP+12,y:syP+6,button:'left'},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:sxP+12,y:syP+6,button:'left',clickCount:1},sessionId);
      await sleep(350);
      const afterP = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList[1])"));
      check(Math.abs(afterP.srcX - beforeP.srcX - 12/gPaint.rect.w) < 0.012 && Math.abs(afterP.srcY - beforeP.srcY - 6/gPaint.rect.h) < 0.015, 'dragging translated source shape moves source only (' + beforeP.srcX.toFixed(3) + ',' + beforeP.srcY.toFixed(3) + ' -> ' + afterP.srcX.toFixed(3) + ',' + afterP.srcY.toFixed(3) + ')');
      check(Math.abs(afterP.pinX - beforeP.pinX) < 1e-6 && Math.abs(afterP.pinY - beforeP.pinY) < 1e-6 && afterP.dabs===2, 'source drag keeps paint blob unchanged');
    }
    // select second spot then apply
    await ev("document.querySelectorAll('.lritem')[1].click()");
    await sleep(250);
    check(await ev("document.querySelectorAll('.lritem.on').length===1"), 'active spot highlighted');
    // canvas handles: drag outer ring to resize radius, drag inner core ring to change feather
    await ev("document.querySelectorAll('.lritem')[0].click()");
    await sleep(300);
    const stH = JSON.parse(await ev("JSON.stringify({rect:__jp.lrState().rect, spot:__jp.lrState().spotList[0], view:(function(){var r=document.getElementById('view').getBoundingClientRect(); return {x:r.left,y:r.top};})()})"));
    const hr = stH.rect, hw = hr.w, spH = stH.spot;
    const cxS = stH.view.x + hr.x + spH.cx * hw, cyS = stH.view.y + hr.y + spH.cy * hr.h;
    const outerX = cxS + spH.r * hw;
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:outerX,y:cyS,button:'left',clickCount:1},sessionId);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:outerX+28,y:cyS,button:'left'},sessionId);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:outerX+28,y:cyS,button:'left',clickCount:1},sessionId);
    await sleep(400);
    const spH2 = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList[0])"));
    check(spH2.r > spH.r + 0.015, 'dragging outer ring handle grows radius ('+spH.r.toFixed(3)+' -> '+spH2.r.toFixed(3)+')');
    const coreX = cxS + spH2.r * (1 - spH2.f) * hw;
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:coreX,y:cyS,button:'left',clickCount:1},sessionId);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:coreX-9,y:cyS,button:'left'},sessionId);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:coreX-9,y:cyS,button:'left',clickCount:1},sessionId);
    await sleep(400);
    const spH3 = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList[0])"));
    check(Math.abs(spH3.f - spH2.f) < 1e-6, 'dragging inner core ring does NOT change feather on canvas ('+spH2.f.toFixed(2)+' -> '+spH3.f.toFixed(2)+')');
    // feather can only be adjusted via right-panel slider
    const fTarget = Math.min(95, Math.round(spH2.f * 100) + 10);
    await ev("(function(){var ft=document.getElementById('lrFeather'); if(!ft) return false; ft.value='" + fTarget + "'; ft.dispatchEvent(new Event('input',{bubbles:true})); ft.dispatchEvent(new Event('change',{bubbles:true})); return true;})()");
    await sleep(400);
    const spH4 = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList[0])"));
    check(spH4.f > spH3.f + 0.05, 'right-panel feather slider changes feather ('+spH3.f.toFixed(2)+' -> '+spH4.f.toFixed(2)+')');
    // preview/colour toggles removed: preview stays on, colour mode stays off
    check(await ev("__jp.lrState().previewOn===true && __jp.lrState().colorPreview===false && !document.getElementById('lrTogglePreview') && !document.getElementById('lrColorToggle')"), 'preview forced on and colour/preview buttons removed');
    // ---- v1.0.11: bigger default new-spot radius + clicking existing circle/sample circle enters edit (even in add mode) ----
    const viewPos = JSON.parse(await ev("(function(){var r=document.getElementById('view').getBoundingClientRect(); return JSON.stringify({x:r.left,y:r.top});})()"));
    const mouseClick = async (sx, sy) => {
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:sx,y:sy,button:'left',clickCount:1},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:sx,y:sy,button:'left',clickCount:1},sessionId);
      await sleep(350);
    };
    const mouseDrag = async (sx, sy, ex, ey) => {
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:sx,y:sy,button:'left',clickCount:1},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:ex,y:ey,button:'left'},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:ex,y:ey,button:'left',clickCount:1},sessionId);
      await sleep(400);
    };
    const geo = async () => JSON.parse(await ev("JSON.stringify({rect:__jp.lrState().rect,tool:__jp.lrState().tool,activeId:__jp.lrState().activeId,spotList:__jp.lrState().spotList})"));
    const toScreen = (g, nx, ny) => ({ x: viewPos.x + g.rect.x + nx * g.rect.w, y: viewPos.y + g.rect.y + ny * g.rect.h });
    await ev("document.getElementById('lrAddBtn').click()");
    await sleep(200);
    check(await ev("__jp.lrState().tool==='add'"), 'add button enters new-spot mode');
    let gA0 = await geo();
    let pEmpty = toScreen(gA0, 0.50, 0.18);
    await mouseClick(pEmpty.x, pEmpty.y);
    let gA = await geo();
    check(gA.spotList.length===4 && gA.tool==='move', 'clicking empty sky in add mode creates a new spot then auto-exits add mode');
    const newSp = gA.spotList[3] || {};
    check(newSp.no===4, 'new spot gets next stable number #4: ' + newSp.no);
    check(Math.abs(newSp.r - 0.014) < 0.0015, 'new spot default radius is larger (~0.014 = Ø28‰): ' + Number(newSp.r).toFixed(4));
    check(newSp.f > 0.25 && newSp.f < 0.4, 'new spot default feather matches adaptive cover (~32%): ' + Number(newSp.f).toFixed(2));
    // free canvas pan after auto-exit: dragging empty sky pans the view instead of adding/moving spots
    {
      const panBefore = JSON.parse(await ev("JSON.stringify({ox:(__jp.lrState().zoom, __jp.lrState().rect), tool:__jp.lrState().tool, spots:__jp.lrState().spots})"));
      let gPan = await geo();
      let pPan0 = toScreen(gPan, 0.55, 0.48);
      await mouseDrag(pPan0.x, pPan0.y, pPan0.x + 20, pPan0.y + 10);
      const gPan2 = await geo();
      const movedSpot = Math.abs(gPan2.spotList[0].cx - gPan.spotList[0].cx) > 1e-6 || Math.abs(gPan2.spotList[3].cx - gPan.spotList[3].cx) > 1e-6;
      const panned = Math.abs(gPan2.rect.x - gPan.rect.x) > 1 || Math.abs(gPan2.rect.y - gPan.rect.y) > 1;
      check(gPan2.spotList.length===4 && gPan2.tool==='move' && !movedSpot && panned, 'after auto-exit, dragging empty canvas pans view only (no new/moved spots): dx=' + (gPan2.rect.x-gPan.rect.x).toFixed(1) + ', dy=' + (gPan2.rect.y-gPan.rect.y).toFixed(1));
      // pan shifted rect: drag back to restore
      if(panned){
        await mouseDrag(pPan0.x + 20, pPan0.y + 10, pPan0.x, pPan0.y);
        await sleep(200);
      }
    }
    // re-enter add mode; clicking another spot's sample circle selects it and exits add mode, no new spot created
    await ev("document.getElementById('lrAddBtn').click()");
    await sleep(200);
    check(await ev("__jp.lrState().tool==='add'"), 'add button re-enters add mode');
    const gA2 = await geo();
    const src1 = gA2.spotList[0];
    let pSrc1 = toScreen(gA2, src1.srcX, src1.srcY);
    await mouseClick(pSrc1.x, pSrc1.y);
    let gB = await geo();
    check(gB.activeId==='sp_001' && gB.tool==='move' && gB.spotList.length===4, 'add mode: clicking existing sample circle selects that spot & enters edit without adding');
    await mouseDrag(pSrc1.x + 2, pSrc1.y + 2, pSrc1.x + 14, pSrc1.y + 10);
    let gB2 = await geo();
    const src1After = gB2.spotList[0];
    check(Math.abs(src1After.srcX - (src1.srcX + 12 / gB.rect.w)) < 0.01 && Math.abs(src1After.srcY - (src1.srcY + 8 / gB.rect.h)) < 0.015, 'dragging sample circle moves source by cursor delta (' + src1.srcX.toFixed(3) + ',' + src1.srcY.toFixed(3) + ' -> ' + src1After.srcX.toFixed(3) + ',' + src1After.srcY.toFixed(3) + ')');
    check(Math.abs(src1After.cx - src1.cx) < 1e-6 && Math.abs(src1After.cy - src1.cy) < 1e-6, 'dragging sample circle does not move repair circle');
    // move mode: clicking a non-active spot's sample circle also selects it
    let gM = await geo();
    const src3m = gM.spotList[2];
    const pSrc3b = toScreen(gM, src3m.srcX, src3m.srcY);
    await mouseClick(pSrc3b.x, pSrc3b.y);
    check(await ev("__jp.lrState().activeId==='sp_003'"), 'move mode: clicking any sample circle selects its spot');
    // add mode: click an existing repair circle body -> selects it and enters edit, no new spot
    await ev("document.getElementById('lrAddBtn').click()");
    await sleep(200);
    let gC0 = await geo();
    check(gC0.tool==='add', 're-entered add mode');
    const sp1 = gC0.spotList[0];
    const rad1 = Math.max(6, sp1.r * gC0.rect.w);
    const fv1 = Math.min(0.95, Math.max(0, sp1.f));
    const core1 = Math.max(2, rad1 * (1 - fv1));
    const mid1 = (core1 + rad1) / 2;
    const pBody1 = { x: viewPos.x + gC0.rect.x + sp1.cx * gC0.rect.w - mid1, y: viewPos.y + gC0.rect.y + sp1.cy * gC0.rect.h };
    await mouseDrag(pBody1.x, pBody1.y, pBody1.x + 15, pBody1.y);
    let gC = await geo();
    check(gC.activeId==='sp_001' && gC.tool==='move' && gC.spotList.length===4, 'add mode: clicking existing repair circle selects it & enters edit without adding');
    check(Math.abs(gC.spotList[0].cx - (sp1.cx + 15 / gC.rect.w)) < 0.01 && Math.abs(gC.spotList[0].cy - sp1.cy) < 1e-6, 'dragging repair circle moves target by cursor delta without snapping');
    // stable unique numbering: deleting an earlier spot must not renumber remaining spots
    {
      const nos0 = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList.map(function(s){return s.no;}))"));
      check(JSON.stringify(nos0)==='[1,2,3,4]', 'initial spot numbers are [1,2,3,4]: '+JSON.stringify(nos0));
      check(await ev("Array.prototype.map.call(document.querySelectorAll('.lritem .dnum'),function(e){return e.textContent;}).join(',')==='#1,#2,#3,#4'"), 'list badges show #1..#4');
      await ev("document.querySelector('[data-lrdel=\"sp_001\"]').click()");
      await sleep(350);
      const nos1 = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList.map(function(s){return s.no;}))"));
      check(JSON.stringify(nos1)==='[2,3,4]', 'deleting #1 leaves remaining numbers [2,3,4] unchanged: '+JSON.stringify(nos1));
      check(await ev("Array.prototype.map.call(document.querySelectorAll('.lritem .dnum'),function(e){return e.textContent;}).join(',')==='#2,#3,#4'"), 'list badges after deleting #1 still show #2,#3,#4');
      await ev("document.getElementById('lrUndo').click()");
      await sleep(350);
      const nos2 = JSON.parse(await ev("JSON.stringify(__jp.lrState().spotList.map(function(s){return s.no;}))"));
      check(JSON.stringify(nos2)==='[1,2,3,4]', 'undo restores deleted #1 with its original number: '+JSON.stringify(nos2));
    }
    // cleanup: delete the manual spot so the rest of the flow still sees 3 spots
    const newId = gA.spotList[3].id;
    await ev("document.querySelector('[data-lrdel=\"" + newId + "\"]').click()");
    await sleep(300);
    check(await ev("__jp.lrState().spotList.length===3"), 'manual test spot deleted, back to 3 spots');
    // v1.0.13: hide-all-annotations toggle + pure dust view interaction lock
    check(await ev("document.getElementById('lrAddBtn').disabled===false && document.getElementById('lrApplyBtn').disabled===false && document.getElementById('dHideFx').disabled===false"), 'LR linkage active: repair tools enabled');
    await ev("document.getElementById('dScanOn').click()");
    await sleep(250);
    check(await ev("__jp.lrState().guides===false && document.getElementById('dScanOn').checked===false && document.getElementById('options').innerText.indexOf('显示标注')>=0 && !document.querySelector('#lrBox .lrstat')"), 'unified 显示标注 switch hides all annotations (lrstat bubble removed)');
    const gHidden = await geo();
    const spHid = gHidden.spotList[0];
    const pHid = toScreen(gHidden, spHid.cx, spHid.cy);
    await mouseDrag(pHid.x, pHid.y, pHid.x + 16, pHid.y + 8);
    const gHidden2 = await geo();
    check(gHidden2.activeId==='' && Math.abs(gHidden2.spotList[0].cx - spHid.cx) < 1e-6 && gHidden2.spotList[0].cy===spHid.cy, 'hidden annotations: canvas drags do not edit invisible spots (pure view pan only)');
    await ev("document.querySelectorAll('.lritem')[1].click()");
    await sleep(250);
    check(await ev("__jp.lrState().guides===true && __jp.lrState().activeId==='sp_002' && document.getElementById('dScanOn').checked===true"), 'selecting a spot from list re-shows annotations for editing');
    await ev("document.querySelectorAll('.lritem')[1].click()");
    await sleep(250);
    // preview toggle button removed: preview remains on
    check(await ev("__jp.lrState().previewOn===true && !document.getElementById('lrTogglePreview') && document.getElementById('options').innerText.indexOf('关预览')<0"), 'preview stays on without toggle button');
    // v1.0.15: hide-effect toggle — preview shows the raw dust image without repair healing
    {
      const dFx0 = await ev("__jp.lrDigest()");
      await ev("document.getElementById('dHideFx').click()");
      await sleep(250);
      const fxSt = JSON.parse(await ev("JSON.stringify({h:__jp.lrState().hideHeal, checked:document.getElementById('dHideFx').checked, stat:(document.querySelector('#lrBox .lrstat')||{textContent:''}).textContent})"));
      check(fxSt.h===true && fxSt.checked===true, 'hide-effect switch switches on (raw dust view): ' + JSON.stringify(fxSt));
      const dFx1 = await ev("__jp.lrDigest()");
      check(!!dFx1 && dFx1 !== dFx0, 'hidden effect changes the rendered preview: ' + dFx0 + ' -> ' + dFx1);
      await ev("window.dispatchEvent(new KeyboardEvent('keydown',{key:'f',bubbles:true}))");
      await sleep(250);
      const dFx2 = await ev("__jp.lrDigest()");
      check(await ev("__jp.lrState().hideHeal===false && document.getElementById('dHideFx').checked===false"), 'key F toggles effect back on');
      check(dFx2 === dFx0, 'restoring effect reproduces original preview digest: ' + dFx2 + '/' + dFx0);
    }
    // v1.0.20: LR 内检查视图从 UI 移除（底层链路保留）——按钮不存在、E 键不触发 RPC、纯函数仍暴露
    {
      const cc = JSON.parse(await ev("JSON.stringify((function(){ var d=new ImageData(32,32); for(var i=0;i<d.data.length;i+=4){ d.data[i]=(i*3)&255; d.data[i+1]=128; d.data[i+2]=10; d.data[i+3]=255; } var c=__jp.lrBuildEqCurves(d); var mono=true; for(var j=1;j<c.m.length;j++){ if(c.m[j].y<c.m[j-1].y) mono=false; } return { n:c.r.length, mN:c.m?c.m.length:0, mono:mono, end:c.m&&c.m[32] }; })())"));
      check(cc.n===33 && cc.mN===33 && cc.mono && cc.end && cc.end.x===255 && cc.end.y===255, 'eq curves: master+RGB 33 monotonic points spanning 0..255 (function kept): '+JSON.stringify(cc).slice(0,160));
      await ev("window.dispatchEvent(new KeyboardEvent('keydown',{key:'e',bubbles:true}))");
      await sleep(150);
      const offSt = JSON.parse(await ev("JSON.stringify({ btn:!!document.getElementById('lrEnhanceToggle'), calls:(window.__mock.enhanceCalls||[]).length, st:__jp.lrState().enhanceOn, panel:(document.getElementById('options').innerText||'').indexOf('检查视图') })"));
      check(offSt.btn===false && offSt.calls===0 && offSt.st===false && offSt.panel<0, 'enhance removed from UI: no button, key E inert, panel text clean: '+JSON.stringify(offSt));
    }
    await ev("document.getElementById('lrApplyBtn').click()");
    await sleep(700);
    const log=await ev("JSON.stringify(window.__mockLog.filter(function(x){return x[0]==='apply';}))");
    check(log && log.indexOf('"apply",2')>=0, 'apply called with 2 spots ('+log+')');
    check(await ev("!!document.getElementById('lrUndoApplyBtn')"), 'undo-apply button appears');
    // 应用到 LR 之后除尘视图必须保持（previewOn 保持开、仍显示均衡修复预览而不是被 LR 导出图顶替底图）
    const lrStAfter = await ev("JSON.stringify(__jp.lrState())");
    const _ls = lrStAfter ? JSON.parse(lrStAfter) : {};
    check(_ls.mode==='dust' && _ls.previewOn===true && _ls.hasPreviewCanvas===true && _ls.curKind==='preview',
      'apply keeps dust view (mode=dust, previewOn, curImage=previewCanvas): '+(lrStAfter||'').slice(0,180));
    check(_ls.viewActual===true, 'apply switches dust base to LR actual exported preview: '+(lrStAfter||'').slice(0,180));
    check(_ls.guides===false, 'apply auto-hides all annotations for pure dust review view: '+(lrStAfter||'').slice(0,180));
    check(await ev("__jp.lrState().viewActual===true && document.getElementById('lrApplyBtn').textContent.indexOf('应用到 Lightroom')>=0"), 'panel shows LR actual result state after apply (button text 应用到 Lightroom（共 X 处）)');
    check(await ev("document.getElementById('options').innerText.indexOf('显示标注')>=0 && __jp.lrState().guides===false"), 'panel after apply offers hidden annotations state');
    // undo-apply restores pre-apply base and predicted preview
    await ev("document.getElementById('lrUndoApplyBtn').click()");
    await sleep(600);
    const lrStUndone = await ev("JSON.stringify(__jp.lrState())");
    const _lu = lrStUndone ? JSON.parse(lrStUndone) : {};
    check(_lu.mode==='dust' && _lu.applied===false && _lu.viewActual===false && _lu.previewOn===true && _lu.guides===true,
      'undo-apply restores predicted dust view & shows annotations again: '+(lrStUndone||'').slice(0,180));
    check(await ev("__jp.lrState().viewActual===false && __jp.lrState().previewOn===true"), 'panel returns to predicted live preview after undo-apply');
    // re-apply for the rest of the flow
    await ev("document.getElementById('lrApplyBtn').click()");
    await sleep(700);
    // confirm pending spot -> apply count becomes 3
    await ev("document.querySelector('[data-lrconfirm]').click()");
    await sleep(250);
    check(await ev("document.getElementById('lrApplyBtn').textContent.indexOf('3 处')>=0"), 'confirming QC-failed spot makes it applicable');
    // 联动面板不再输出多余的说明/提示文案块
    check(await ev("document.querySelectorAll('#lrBox .dscan-hint').length===0 && document.getElementById('options').innerText.indexOf('拖动目标点微调位置')<0 && document.getElementById('options').innerText.indexOf('另有')<0"), 'LR panel shows no redundant hint blocks');
    // 增量渲染（只重算改动点 ROI）必须与全量重建逐像素一致
    const _digestEq = async (label) => {
      const d1 = await ev("__jp.lrDigest()");
      await ev("__jp.lrForceFull(); __jp.lrPerf();");
      const d2 = await ev("__jp.lrDigest()");
      check(!!d1 && d1===d2, 'incremental preview matches full rebuild ('+label+'): '+d1+'/'+d2);
    };
    await _digestEq('before delete');
    // delete active spot
    await ev("document.querySelector('[data-lrdel]').click()");
    await sleep(300);
    check(await ev("document.querySelectorAll('.lritem').length===2"), 'delete spot works');
    await _digestEq('delete spot');
    // undo via button
    await ev("document.getElementById('lrUndo').click()");
    await sleep(300);
    check(await ev("document.querySelectorAll('.lritem').length===3"), 'undo restores spot');
    await _digestEq('undo');
    // openSession exposed in preload test is covered by bridge.test.js (preload.js source check)
    // key H hide guides / B brush toggle
    await ev("window.dispatchEvent(new KeyboardEvent('keydown',{key:'h',bubbles:true}))");
    await ev("window.dispatchEvent(new KeyboardEvent('keydown',{key:'b',bubbles:true}))");
    await sleep(200);
    check(await ev("document.getElementById('options').innerText.indexOf('画笔')>=0 && !!document.getElementById('lrBrushBtnTop') && !document.getElementById('lrBrushBtn')"), 'brush button present only once (top toolbar, no duplicate in edit block)');
    // v1.0.14: brush paints an arbitrary-shaped blob (multiple dabs) and source shares that shape; exits brush on release
    {
      // key B toggled brush on above (H made guides true)
      check(await ev("__jp.lrState().tool==='brush'"), 'key B enters brush mode');
      let gB0 = await geo();
      const b0 = toScreen(gB0, 0.50, 0.50), b1 = toScreen(gB0, 0.57, 0.53);
      await mouseDrag(b0.x, b0.y, b1.x, b1.y);
      await sleep(300);
      const stB = JSON.parse(await ev("JSON.stringify(__jp.lrState())"));
      const lastSp = stB.spotList[stB.spotList.length-1];
      check(stB.spots===4 && lastSp && lastSp.shape==='paint' && lastSp.dabs>=2, 'brush drag creates one paint blob with multiple dabs: ' + JSON.stringify(lastSp));
      check(lastSp && lastSp.no>3 && [1,2,3].indexOf(lastSp.no)<0, 'brush blob gets a fresh stable number (not reusing deleted #4): ' + (lastSp && lastSp.no));
      check(stB.tool==='move' && stB.activeId===lastSp.id, 'brush auto-exits to move mode after release and selects the new blob');
      await ev("document.querySelector('[data-lrdel=\"" + lastSp.id + "\"]').click()");
      await sleep(300);
      check(await ev("__jp.lrState().spots===3 && __jp.lrState().spotList.map(function(s){return s.no;}).join(',')==='1,2,3'"), 'test brush blob deleted; remaining numbers stay 1,2,3');
    }
    // settings lr tab
    check(await ev("!!document.querySelector('#msetRailList .mset-tab[data-stab=\"lr\"]') && !!document.querySelector('[data-spane=\"lr\"]')"), 'settings LR tab/pane present');
    const tabsInfo = JSON.parse(await ev("JSON.stringify(Array.from(document.querySelectorAll('#msetRailList .mset-tab')).map(function(b){return {k:b.dataset.stab,t:(b.textContent||'').trim(),on:b.classList.contains('active'),idx:b.dataset.idx};}))"));
    check(tabsInfo[0].k==='lr' && tabsInfo[0].t.indexOf('LR联动')>=0 && tabsInfo[0].on===true && tabsInfo[0].idx==='01', 'settings first tab is LR联动 (01) and active by default: '+JSON.stringify(tabsInfo[0]));
    const paneInfo = JSON.parse(await ev("JSON.stringify(Array.from(document.querySelectorAll('#msetMain .mset-pane')).map(function(p){return {k:p.dataset.spane,on:p.classList.contains('on')};}))"));
    check(paneInfo[0].k==='lr' && paneInfo[0].on===true, 'settings first pane is LR联动 and shown by default: '+JSON.stringify(paneInfo[0]));
    check(await ev("(function(){var h=document.querySelector('[data-spane=\"lr\"] .msec-hd b'); return !!h && (h.textContent||'').indexOf('LR联动')>=0;})()"), 'LR pane heading renamed to LR联动');
    // help modal: settings-style rail with three tabs (LR联动 / JPG导入 / 通用)
    check(await ev("document.getElementById('helpModal').textContent.indexOf('Lightroom 联动')>=0"), 'help LR linkage content present');
    check(await ev("document.getElementById('helpModal').textContent.indexOf('工作台快捷键')<0 && document.getElementById('helpModal').textContent.indexOf('备选取样源')<0 && document.querySelectorAll('#hsetMain [data-hpane=\"lr\"] .mpane').length===1"), 'help: 工作台快捷键 section removed (only 三步完成 remains in LR pane)');
    const helpTabs = JSON.parse(await ev("JSON.stringify(Array.from(document.querySelectorAll('#hsetRailList .mset-tab')).map(function(b){return {k:b.dataset.htab,t:(b.textContent||'').trim(),idx:b.dataset.idx,on:b.classList.contains('active')};}))"));
    check(helpTabs.length===3 && helpTabs[0].k==='lr' && helpTabs[0].t.indexOf('LR联动')>=0 && helpTabs[1].k==='jpg' && helpTabs[1].t.indexOf('JPG导入')>=0 && helpTabs[2].k==='general' && helpTabs[2].t==='通用' && helpTabs[0].on===true && helpTabs[0].idx==='01', 'help rail has 3 tabs LR联动/JPG导入/通用 and first is active: '+JSON.stringify(helpTabs));
    const helpPanes = JSON.parse(await ev("JSON.stringify(Array.from(document.querySelectorAll('#hsetMain .mset-pane')).map(function(p){return {k:p.dataset.hpane,on:p.classList.contains('on'),sec:p.querySelectorAll('.msec-hd').length};}))"));
    check(helpPanes.length===3 && helpPanes[0].k==='lr' && helpPanes[0].on===true && helpPanes[0].sec===1 && helpPanes[1].k==='jpg' && helpPanes[1].sec===2 && helpPanes[2].k==='general' && helpPanes[2].sec===2, 'help content grouped: LR 1 chapter, JPG import 2 chapters, general 2 chapters: '+JSON.stringify(helpPanes));
    check(await ev("document.querySelector('#hsetMain .mset-pane[data-hpane=\"jpg\"]').textContent.indexOf('导入照片')>=0 && document.querySelector('#hsetMain .mset-pane[data-hpane=\"general\"]').textContent.indexOf('6 大审图工具速览')>=0 && document.querySelector('#hsetMain .mset-pane[data-hpane=\"lr\"]').textContent.indexOf('三步完成')>=0"), 'help chapters placed into the right panes');
    await ev("document.querySelector('#hsetRailList .mset-tab[data-htab=\"jpg\"]').click()");
    await sleep(150);
    check(await ev("document.querySelector('#hsetRailList .mset-tab[data-htab=\"jpg\"]').classList.contains('active') && document.querySelector('#hsetMain .mset-pane[data-hpane=\"jpg\"]').classList.contains('on') && !document.querySelector('#hsetMain .mset-pane[data-hpane=\"lr\"]').classList.contains('on')"), 'clicking help tab switches pane');
    await ev("document.querySelector('#hsetRailList .mset-tab[data-htab=\"lr\"]').click()");
    await sleep(150);
    // v1.0.15: re-entering from LR with an image already loaded also shows the center parsing overlay
    await ev("window.__mock.holdAnalyze=true");
    await ev("window.__mock.sessionCb({ id:'sess_2', fileName:'DSC_2337.NEF', rawPath:'/raw/DSC_2337.NEF', photoId:'910', tempExportJpgPath:'/tmp/y.jpg', mode:'review' })");
    await sleep(350);
    const reP = JSON.parse(await ev("JSON.stringify({parsing:__jp.lrState().parsing, disp:document.getElementById('empty').style.display, cls:document.getElementById('empty').classList.contains('parsing'), noLock:(document.getElementById('emptyParsing').innerText||'').indexOf('解析完成前暂不可载入')<0, pill:document.getElementById('lrConnPill').textContent||''})"));
    check(reP.parsing===true && reP.cls===true && reP.disp!=='none' && reP.noLock===true, 'v1.0.15: parsing overlay shown over loaded image, lock text removed: '+JSON.stringify(reP));
    await ev("window.__mock.pendingResolve()");
    await sleep(1400);
    check(await ev("__jp.lrState().parsing===false && document.getElementById('empty').style.display==='none'"), 'v1.0.15: parsing overlay hidden after re-adopt');
    // fresh app (no local image opened): LR workbench must still render on session arrival
    await cdp.send('Page.navigate',{url:FILE},sessionId);
    await sleep(2200);
    check(await ev("!document.getElementById('lrBox') && !(document.getElementById('options').innerHTML||'').length"), 'fresh app: no workbench before session/image');
    // v1.0.13: LR 拉起后解析阶段 → 中央待检画布替换为解析状态，并禁止载入其他图片
    await ev("window.__mock.holdAnalyze=true");
    await ev("window.__mock.sessionCb({ id:'sess_fresh', fileName:'DSC_1070.NEF', rawPath:'/raw/DSC_1070.NEF', photoId:'909', tempExportJpgPath:'/tmp/x.jpg', mode:'review' })");
    await sleep(350);
    const parseSt = JSON.parse(await ev("JSON.stringify({parsing:__jp.lrState().parsing, cls:document.getElementById('empty').classList.contains('parsing'), hd:(document.getElementById('emptyHdTag').textContent||''), txt:(document.getElementById('emptyParsing').innerText||''), standby:getComputedStyle(document.getElementById('emptyStandby')).display, fileDisabled:document.getElementById('file').disabled, box:!!document.getElementById('lrBox')})"));
    check(parseSt.parsing===true && parseSt.cls===true && parseSt.hd==='解析中' && parseSt.txt.indexOf('正在解析 Lightroom 照片')>=0 && parseSt.txt.indexOf('DSC_1070.NEF')>=0 && parseSt.txt.indexOf('解析完成前暂不可载入')<0 && parseSt.standby==='none', 'fresh app parsing: center standby replaced by LR parsing status (lock line removed): '+JSON.stringify(parseSt).slice(0,200));
    check(parseSt.fileDisabled===true, 'fresh app parsing: file picker disabled while parsing');
    await ev("document.getElementById('btnDemo').click()");
    await sleep(200);
    const parseSt2 = JSON.parse(await ev("JSON.stringify({parsing:__jp.lrState().parsing, emptyCls:document.getElementById('empty').classList.contains('parsing'), spots:(__jp.lrState().spotList||[]).length, toast:document.getElementById('toast').textContent||''})"));
    check(parseSt2.parsing===true && parseSt2.emptyCls===true && parseSt2.spots===0 && parseSt2.toast.indexOf('解析完成前不能载入其他图片')>=0, 'fresh app parsing: loading another image is blocked ('+JSON.stringify(parseSt2).slice(0,200)+')');
    await ev("window.__mock.pendingResolve()");
    await sleep(1400);
    check(await ev("!!document.getElementById('lrBox') && (document.getElementById('options').innerHTML||'').length>1000"), 'fresh app: LR workbench renders without preloaded image');
    check(await ev("__jp.lrState().parsing===false && document.getElementById('file').disabled===false && !document.getElementById('empty').classList.contains('parsing')"), 'fresh app: parsing state cleared and loading re-enabled after preview adopt');
    check(await ev("document.querySelectorAll('.lritem').length===3"), 'fresh app: 3 spot rows rendered');
    check(await ev("(document.getElementById('options').innerText||'').indexOf('应用到 Lightroom')>=0"), 'fresh app: apply button rendered');
    check(await ev("document.getElementById('empty').style.display==='none'"), 'fresh app: empty overlay hidden after preview adopt');
    // ---- 新功能：取样点编辑交互时自动隐藏（含备用取样点） / 关闭机身保护 / 应用到 Lightroom（共 X 处） ----
    {
      const vpNow = JSON.parse(await ev("(function(){var r=document.getElementById('view').getBoundingClientRect(); return JSON.stringify({x:r.left,y:r.top});})()"));
      const toScr = (g, nx, ny) => ({ x: vpNow.x + g.rect.x + nx * g.rect.w, y: vpNow.y + g.rect.y + ny * g.rect.h });
      // 开关位于「启用放大镜」正下方
      const bgUi = JSON.parse(await ev("JSON.stringify((function(){var dg=document.getElementById('dBodyGuard'); if(!dg) return {ok:false}; var lb=document.getElementById('dLoupeOn').closest('label'), hf=document.getElementById('dHideFx').closest('label'); return {ok:true, next: !!(lb && lb.nextElementSibling===hf), hfBeforeBg: !!(hf && hf.nextElementSibling===dg.closest('label')), text: dg.closest('label').innerText||'', checked: dg.checked, disabled: dg.disabled};})())"));
      check(bgUi.ok && bgUi.next && bgUi.hfBeforeBg && bgUi.text.indexOf('关闭机身保护')>=0 && bgUi.checked===false && bgUi.disabled===false, 'body-guard switch sits below hide-effect switch, loupe right below annotations, and is off by default: '+JSON.stringify(bgUi));
      check(await ev("document.getElementById('lrApplyBtn').textContent.indexOf('应用到 Lightroom（共 2 处）')>=0"), 'apply button reads 应用到 Lightroom（共 X 处）: '+(await ev("document.getElementById('lrApplyBtn').textContent")));
      // 选中 sp_001 并确认取样点候选存在（2 个候选：当前 + 备用）
      await ev("document.querySelectorAll('.lritem')[0].click()");
      await sleep(300);
      const gS = await geo();
      check(gS.activeId==='sp_001', 'sp_001 selected for source-hide tests');
      const srcNow = gS.spotList[0];
      const pS0 = toScr(gS, srcNow.srcX, srcNow.srcY);
      // 拖动取样点：按下+移动（未松开）时取样点全部隐藏，松开后恢复
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:pS0.x,y:pS0.y,button:'left',clickCount:1},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:pS0.x-14,y:pS0.y+4,button:'left'},sessionId);
      await sleep(120);
      check(await ev("__jp.lrState().srcHidden===true"), 'dragging sample circle hides all sample circles (incl. backups)');
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:pS0.x-14,y:pS0.y+4,button:'left',clickCount:1},sessionId);
      await sleep(300);
      check(await ev("__jp.lrState().srcHidden===false"), 'sample circles reappear after releasing source drag');
      // 拖动修复点圆本体：同样隐藏取样点圆
      const gS2 = await geo();
      const spS2 = gS2.spotList[0];
      const pBodyS2 = toScr(gS2, spS2.cx, spS2.cy);
      await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:pBodyS2.x,y:pBodyS2.y,button:'left',clickCount:1},sessionId);
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:pBodyS2.x+10,y:pBodyS2.y,button:'left'},sessionId);
      await sleep(120);
      check(await ev("__jp.lrState().srcHidden===true"), 'dragging repair circle hides sample circles');
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:pBodyS2.x+10,y:pBodyS2.y,button:'left',clickCount:1},sessionId);
      await sleep(300);
      check(await ev("__jp.lrState().srcHidden===false"), 'sample circles reappear after releasing repair drag');
      // 调节羽化滑条：input 后暂时隐藏，约 0.5s 后自动恢复
      await ev("(function(){var ft=document.getElementById('lrFeather'); ft.value='60'; ft.dispatchEvent(new Event('input',{bubbles:true})); ft.dispatchEvent(new Event('change',{bubbles:true}));})()");
      check(await ev("__jp.lrState().srcHidden===true"), 'adjusting feather slider hides sample circles');
      await sleep(650);
      check(await ev("__jp.lrState().srcHidden===false"), 'sample circles return after feather adjustment settles');
      // 机身保护关闭后：禁区（网格 gx=3 或 gy=2，即 nx>=0.75 或 ny>=0.667）可新增修复点并写入 LR
      await ev("document.getElementById('lrAddBtn').click()");
      await sleep(200);
      let gZ = await geo();
      // 禁区网格：gx=3(nx>=0.75) 或 gy=2(ny>=0.667)；选视野内的下部禁区点 (0.30, 0.85)
      const pZone = toScr(gZ, 0.30, 0.85);
      await mouseClick(pZone.x, pZone.y);
      gZ = await geo();
      check(gZ.spotList.length===3 && gZ.tool==='add', 'guard ON: clicking forbidden aircraft zone refuses new spot');
      await ev("document.getElementById('dBodyGuard').click()");
      await sleep(200);
      check(await ev("__jp.lrState().bodyGuardOn===false && document.getElementById('dBodyGuard').checked===true"), 'body-guard switch turns protection off');
      gZ = await geo();
      await mouseClick(pZone.x, pZone.y);
      gZ = await geo();
      const zoneSp = gZ.spotList[gZ.spotList.length-1];
      check(gZ.spotList.length===4 && gZ.tool==='move' && zoneSp && Math.abs(zoneSp.cy-0.85)<0.01 && (zoneSp.cx>=0.75 || zoneSp.cy>=0.667), 'guard OFF: repair tool works inside forbidden aircraft zone (new spot at '+ (zoneSp&&(zoneSp.cx.toFixed(2)+','+zoneSp.cy.toFixed(2))) +')');
      await ev("document.getElementById('lrApplyBtn').click()");
      await sleep(700);
      const lastApply = JSON.parse(await ev("JSON.stringify(window.__mockLog.filter(function(x){return x[0]==='apply';}).pop())"));
      check(lastApply && lastApply[0]==='apply' && lastApply[2]===true && lastApply[1]>=3, 'guard OFF: apply to LR passes skipForbidden=true with spot inside aircraft zone: '+JSON.stringify(lastApply));
      await ev("document.getElementById('dBodyGuard').click()");
      await sleep(200);
      check(await ev("__jp.lrState().bodyGuardOn===true && document.getElementById('dBodyGuard').checked===false"), 'body-guard switch restores protection');
      await ev("document.querySelector('[data-lrdel=\"" + zoneSp.id + "\"]').click()");
      await sleep(300);
      check(await ev("__jp.lrState().spots===3"), 'forbidden-zone test spot cleaned up');
    }
    check(errors.length===0, 'no JS exceptions'+(errors.length?': '+errors[0]:''));
    ws.close();
  }catch(e){ console.log('  FAIL '+e.message); fails++; }
  finally{ chrome.kill('SIGKILL'); }
  console.log(fails===0?'LR_UI_SMOKE_OK':'LR_UI_SMOKE_FAIL '+fails);
  process.exit(fails===0?0:1);
})();
