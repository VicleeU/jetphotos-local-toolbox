'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const serverMod = require('../server');
const xmp = require('../xmp-patcher');
const matcher = require('../photo-matcher');
const installer = require('../plugin-installer');
const { createLrService } = require('../index');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'jpb-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

function postJson(url, token, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-jp-token': token },
    body: JSON.stringify(body || {})
  }).then(async function (r) {
    const txt = await r.text();
    let json = null;
    try { json = JSON.parse(txt); } catch (e) {}
    return { status: r.status, json: json };
  });
}

/** Minimal fake plugin: long-polls /v1/poll and answers via handler(method, params). */
function startFakePlugin(info, handler) {
  const state = { stopped: false, timer: null, lastPoll: 0 };
  const headers = { 'content-type': 'application/json', 'x-jp-token': info.token };
  const rpc = function (method, params) {
    return fetch('http://127.0.0.1:' + info.port + '/v1/rpc', {
      method: 'POST', headers: headers, body: JSON.stringify({ method: method, params: params || {} })
    }).then(function (r) { return r.json(); });
  };
  rpc('bridge.ping', { lrVersion: '14.5', catalogPath: '/tmp/test.lrcat', pluginVersion: '1.0.0', capabilities: { channel1: true, channel2: true } });
  const loop = async function () {
    let failures = 0;
    while (!state.stopped) {
      let res;
      try {
        res = await fetch('http://127.0.0.1:' + info.port + '/v1/poll?wait=300', {
          method: 'POST', headers: headers, body: '{}', signal: AbortSignal.timeout(5000)
        });
        failures = 0;
      } catch (e) {
        failures++;
        if (failures > 10) break; // bridge gone (or test aborted)
        continue;
      }
      state.lastPoll = Date.now();
      let data;
      try { data = await res.json(); } catch (e) { continue; }
      const cmds = (data && data.commands) || [];
      for (const cmd of cmds) {
        let reply;
        try {
          const result = await handler(cmd.method, cmd.params, cmd.id);
          reply = { id: cmd.id, ok: true, result: result === undefined ? null : result };
        } catch (e) {
          reply = { id: cmd.id, ok: false, error: e.message };
        }
        await fetch('http://127.0.0.1:' + info.port + '/v1/reply', {
          method: 'POST', headers: headers, body: JSON.stringify(reply)
        }).catch(function () {});
      }
    }
  };
  loop();
  return {
    rpc: rpc,
    stop: function () { state.stopped = true; }
  };
}

test('bridge: auth, ping, session, event, close', async function (t) {
  const dir = tmpDir();
  const statePath = path.join(dir, 'lr-bridge.json');
  const bridge = serverMod.createBridge({ statePath: statePath, token: 'secret-token-123' });
  t.after(async function () { await bridge.stop(); cleanup(dir); });
  const info = await bridge.start();
  assert.ok(info.port > 0);

  // state file written 0600
  const st = fs.statSync(statePath);
  assert.strictEqual(st.mode & 0o777, 0o600);
  assert.strictEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')).port, info.port);

  // unauthorized
  const bad = await fetch('http://127.0.0.1:' + info.port + '/v1/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  });
  assert.strictEqual(bad.status, 401);

  // health is public
  const health = await fetch('http://127.0.0.1:' + info.port + '/v1/health').then(function (r) { return r.json(); });
  assert.strictEqual(health.ok, true);

  // ping marks plugin online
  const ping = await postJson('http://127.0.0.1:' + info.port + '/v1/rpc', info.token, {
    method: 'bridge.ping', params: { lrVersion: '14.5', catalogPath: '/x/a.lrcat' }
  });
  assert.strictEqual(ping.json.ok, true);
  let status = bridge.getStatus();
  assert.strictEqual(status.pluginOnline, true);
  assert.strictEqual(status.phase, 'connected');
  assert.strictEqual(status.plugin.lrVersion, '14.5');

  // session.openFromLR
  let sessionEvent = null;
  bridge.on('session', function (s) { sessionEvent = s; });
  const open = await postJson('http://127.0.0.1:' + info.port + '/v1/rpc', info.token, {
    method: 'session.openFromLR',
    params: { session: { id: 'sess_1', rawPath: '/raw/DSC001.ARW', tempExportJpgPath: '/tmp/p.jpg', mode: 'review' } }
  });
  assert.strictEqual(open.json.ok, true);
  assert.strictEqual(open.json.sessionId, 'sess_1');
  assert.ok(sessionEvent);
  assert.strictEqual(bridge.getStatus().phase, 'session');
  assert.strictEqual(bridge.getStatus().session.fileName, 'DSC001.ARW');

  // event.emit undo resets applied state
  await postJson('http://127.0.0.1:' + info.port + '/v1/rpc', info.token, {
    method: 'event.emit', params: { type: 'retouch.undone', payload: { sessionId: 'sess_1' } }
  });
  assert.strictEqual(bridge.getStatus().lastApplied, null);

  // session.closed
  await postJson('http://127.0.0.1:' + info.port + '/v1/rpc', info.token, {
    method: 'session.closed', params: { sessionId: 'sess_1' }
  });
  assert.strictEqual(bridge.getStatus().session, null);

  // unknown method
  const unk = await postJson('http://127.0.0.1:' + info.port + '/v1/rpc', info.token, { method: 'nope' });
  assert.strictEqual(unk.json.ok, false);

  await bridge.stop();
  assert.strictEqual(fs.existsSync(statePath), false);
  cleanup(dir);
});

test('bridge: sendCommand via poll/reply and timeout', async function (t) {
  const dir = tmpDir();
  const bridge = serverMod.createBridge({ statePath: path.join(dir, 'b.json'), token: 't' });
  const info = await bridge.start();
  const plugin = startFakePlugin(info, async function (method, params) {
    if (method === 'catalog.findPhoto') return { candidates: [{ path: '/raw/' + params.baseName + '.ARW', fileName: params.baseName + '.ARW' }] };
    if (method === 'fail.op') throw new Error('boom');
    if (method === 'slow.op') { await new Promise(function (r) { setTimeout(r, 400); }); return { ok: true }; }
    return { echo: params };
  });

  t.after(async function () { plugin.stop(); await bridge.stop(); cleanup(dir); });

  const res = await bridge.sendCommand('catalog.findPhoto', { baseName: 'DSC001' });
  assert.ok(res.candidates.length === 1);
  assert.strictEqual(res.candidates[0].fileName, 'DSC001.ARW');

  // reply with ok:false rejects
  const err = await bridge.sendCommand('fail.op', {}).catch(function (e) { return e; });
  assert.ok(err instanceof Error);

  // timeout removes queued/inflight command
  const t0 = Date.now();
  const timeoutErr = await bridge.sendCommand('slow.op', {}, { timeout: 120 }).catch(function (e) { return e; });
  assert.ok(timeoutErr instanceof Error);
  assert.ok(Date.now() - t0 < 1000);

  plugin.stop();
  await bridge.stop();
  cleanup(dir);
});

test('bridge service: applyRetouch channel 1 and channel 2', async function (t) {
  const dir = tmpDir();
  const svc = createLrService({ statePath: path.join(dir, 'b.json'), token: 'tok' });
  const info = await svc.start();
  const calls = [];
  const plugin = startFakePlugin(info, async function (method, params) {
    calls.push({ method: method, params: params });
    if (method === 'retouch.apply') {
      if (params.phase === 'saveMetadata') return { xmpPath: xmpPath };
      if (params.phase === 'readMetadata') return { ok: true };
      return { ok: true, addedCount: params.addedCount, mergedCount: (params.existing || 0) + params.addedCount };
    }
    return {};
  });

  t.after(async function () { plugin.stop(); await svc.stop(); cleanup(dir); });

  const xmpPath = path.join(dir, 'DSC002.xmp');
  const baseXmp = [
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '  <rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"',
    '    crs:Exposure2012="+0.30" xmp:Rating="4" xmlns:xmp="http://ns.adobe.com/xap/1.0/">',
    '   <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012>',
    '  </rdf:Description>',
    ' </rdf:RDF>',
    '</x:xmpmeta>'
  ].join('\n');
  fs.writeFileSync(xmpPath, baseXmp, 'utf8');

  const plan = {
    schemaVersion: '1.0',
    engine: { detector: 'd', segmenter: 's', planner: 'p' },
    image: { width: 1000, height: 1500 },
    masks: {},
    spots: [
      {
        id: 'sp_001', origin: 'auto', enabled: true, zone: 'clear', edgeCase: 'pure_sky', confidence: 0.9,
        target: { shape: 'ellipse', cx: 0.2, cy: 0.3, radius: 0.01, feather: 0.7, opacity: 1 },
        source: { cx: 0.25, cy: 0.32, score: 0.8, candidates: [] },
        verify: { eqResidualDelta: 0, edgeRingArtifact: 0, passed: true }
      },
      {
        id: 'sp_002', origin: 'auto', enabled: true, zone: 'clear', edgeCase: 'aircraft_boundary', confidence: 0.8,
        target: {
          shape: 'paint', feather: 0.55, opacity: 1, brushRadius: 0.004,
          dabs: [{ x: 0.5, y: 0.5, r: 0.005 }, { x: 0.51, y: 0.5, r: 0.004 }], pinX: 0.5, pinY: 0.5
        },
        source: { cx: 0.55, cy: 0.55, score: 0.7, candidates: [] },
        verify: { eqResidualDelta: 0, edgeRingArtifact: 0, passed: true }
      },
      {
        id: 'sp_003', origin: 'auto', enabled: false, zone: 'clear', edgeCase: 'pure_sky', confidence: 0.5,
        target: { shape: 'ellipse', cx: 0.1, cy: 0.1, radius: 0.01, feather: 0.7, opacity: 1 },
        source: { cx: 0.15, cy: 0.15, score: 0.5, candidates: [] },
        verify: { passed: true }
      }
    ],
    meta: {}
  };

  // channel 1
  const r1 = await svc.applyRetouch(plan, { sessionId: 'sess_1', rawPath: '/raw/DSC002.ARW', photoId: '42' });
  assert.strictEqual(r1.channel, 'catalog');
  assert.strictEqual(r1.addedCount, 2);
  const applyCall = calls.find(function (c) { return c.method === 'retouch.apply' && c.params.phase === 'apply'; });
  assert.ok(applyCall);
  assert.ok(applyCall.params.nodesXml.indexOf('Mask/Ellipse') >= 0);
  assert.ok(applyCall.params.nodesXml.indexOf('Mask/Paint') >= 0);
  assert.ok(applyCall.params.nodesXml.indexOf('sp_003') < 0);
  assert.strictEqual(applyCall.params.historyTitle, '图片试车台自动除脏点 (2处)');
  assert.strictEqual(svc.getStatus().phase, 'applied');

  // channel 2: saveMetadata -> patch xmp -> readMetadata
  const r2 = await svc.applyRetouch(plan, {
    sessionId: 'sess_1', rawPath: '/raw/DSC002.ARW', xmpPath: xmpPath, channelPreference: 'xmp'
  });
  assert.strictEqual(r2.channel, 'xmp');
  assert.strictEqual(r2.addedCount, 2);
  assert.ok(r2.backupPath && fs.existsSync(r2.backupPath));
  const patched = fs.readFileSync(xmpPath, 'utf8');
  assert.ok(patched.indexOf('crs:Exposure2012="+0.30"') >= 0);
  assert.ok(patched.indexOf('crs:ToneCurvePV2012') >= 0);
  assert.ok(patched.indexOf('<crs:RetouchAreas>') >= 0);
  assert.strictEqual(xmp.countRetouchItems(patched), 2);

  // undo restores backup and calls readMetadata
  const undo = await svc.undoLast();
  assert.strictEqual(undo.ok, true);
  assert.strictEqual(fs.readFileSync(xmpPath, 'utf8'), baseXmp);

  // DNG rejected for xmp
  const dngErr = await svc.applyRetouch(plan, {
    sessionId: 's', rawPath: '/raw/DSC002.DNG', xmpPath: '/raw/DSC002.DNG', channelPreference: 'xmp'
  }).catch(function (e) { return e; });
  assert.ok(dngErr instanceof Error);
  assert.strictEqual(dngErr.message, 'dng_requires_channel1');

  // no enabled spots
  const emptyErr = await svc.applyRetouch(Object.assign({}, plan, { spots: [] }), {}).catch(function (e) { return e; });
  assert.ok(emptyErr instanceof Error);
  assert.strictEqual(emptyErr.message, 'no_spots_to_apply');

  plugin.stop();
  await svc.stop();
  cleanup(dir);
});

test('xmp-patcher: append preserves bytes, creates block, counts items, golden template', function () {
  const base = '<x:xmpmeta>\n <rdf:RDF>\n  <rdf:Description crs:Exposure2012="+1.0">\n  </rdf:Description>\n </rdf:RDF>\n</x:xmpmeta>';
  const items = '<rdf:li rdf:parseType="Resource">A</rdf:li>\n<rdf:li rdf:parseType="Resource">B</rdf:li>';
  const res = xmp.appendRetouchAreas(base, items);
  assert.strictEqual(res.created, true);
  assert.strictEqual(res.added, 2);
  assert.strictEqual(xmp.countRetouchItems(res.xmp), 2);
  // all original bytes kept
  assert.ok(res.xmp.indexOf('crs:Exposure2012="+1.0"') >= 0);
  assert.ok(res.xmp.indexOf('<crs:RetouchAreas>') < res.xmp.indexOf('</rdf:Description>'));

  // append again into existing seq
  const one = '<rdf:li rdf:parseType="Resource">C</rdf:li>';
  const res2 = xmp.appendRetouchAreas(res.xmp, one);
  assert.strictEqual(res2.created, false);
  assert.strictEqual(res2.added, 1);
  assert.strictEqual(xmp.countRetouchItems(res2.xmp), 3);
  // original order preserved: A before B before C
  assert.ok(res2.xmp.indexOf('>A<') < res2.xmp.indexOf('>B<'));
  assert.ok(res2.xmp.indexOf('>B<') < res2.xmp.indexOf('>C<'));

  // self-closing existing tag + self-closing seq
  const sc = '<x:xmpmeta><rdf:RDF><rdf:Description><crs:RetouchAreas><rdf:Seq/></crs:RetouchAreas></rdf:Description></rdf:RDF></x:xmpmeta>';
  const res3 = xmp.appendRetouchAreas(sc, one);
  assert.strictEqual(xmp.countRetouchItems(res3.xmp), 1);
  assert.ok(res3.xmp.indexOf('<rdf:Seq/') < 0);

  // buildNodesXml uses golden template override
  const goldenDir = tmpDir();
  const fixture = path.join(goldenDir, 'g.json');
  fs.writeFileSync(fixture, JSON.stringify({ itemTemplate: '<rdf:li>CUSTOM {{maskItems}} {{sourceX}} {{sourceY}} {{sourceRadius}} {{feather}} {{opacity}}</rdf:li>' }));
  const spots = [{
    enabled: true, target: { shape: 'ellipse', cx: 0.2, cy: 0.3, radius: 0.01, feather: 0.7, opacity: 1 },
    source: { cx: 0.3, cy: 0.4, score: 0.5 }
  }];
  const xml = xmp.buildNodesXml(spots, { aspect: 1.5, fixturePath: fixture });
  assert.ok(xml.indexOf('CUSTOM') >= 0);
  assert.ok(xml.indexOf('<crs:What>Mask/Ellipse</crs:What>') >= 0);
  // Default LR 15.1 schema: Mask/Ellipse uses X/Y centre + width-fraction half-sizes.
  const xmlDefault = xmp.buildNodesXml(spots, { aspect: 1.5, useGolden: false });
  assert.ok(xmlDefault.indexOf('<crs:What>Mask/Ellipse</crs:What>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:X>0.200000</crs:X>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:Y>0.300000</crs:Y>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:SizeX>0.010000</crs:SizeX>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:SizeY>0.010000</crs:SizeY>') >= 0);
  // Source is stored as absolute coords: SourceX + OffsetY (despite the name).
  assert.ok(xmlDefault.indexOf('<crs:SourceX>0.300000</crs:SourceX>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:OffsetY>0.400000</crs:OffsetY>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:Masks>') >= 0);
  assert.ok(xmlDefault.indexOf('<crs:SpotType>heal</crs:SpotType>') >= 0);
  assert.ok(xmlDefault.indexOf('Mask/Ellipse') >= 0);

  // Paint spot: Dabs are alternating "r <radius>" and "d <x> <y>" li strings.
  const paintSpots = [{
    enabled: true,
    target: { shape: 'paint', dabs: [{ x: 0.2, y: 0.3, r: 0.005 }, { x: 0.22, y: 0.3, r: 0.006 }], feather: 0.55, opacity: 1 },
    source: { cx: 0.4, cy: 0.5 }
  }];
  const pxml = xmp.buildNodesXml(paintSpots, { useGolden: false });
  assert.ok(pxml.indexOf('<crs:What>Mask/Paint</crs:What>') >= 0);
  assert.ok(pxml.indexOf('<rdf:li>r 0.005000</rdf:li>') >= 0);
  assert.ok(pxml.indexOf('<rdf:li>d 0.200000 0.300000</rdf:li>') >= 0);
  assert.ok(pxml.indexOf('<rdf:li>d 0.220000 0.300000</rdf:li>') >= 0);
  assert.ok(pxml.indexOf('<crs:Radius>0.006000</crs:Radius>') >= 0);
  assert.ok(pxml.indexOf('<crs:SourceX>0.400000</crs:SourceX>') >= 0);
  assert.ok(pxml.indexOf('<crs:OffsetY>0.500000</crs:OffsetY>') >= 0);
  cleanup(goldenDir);
});

test('xmp-patcher: live fixture in ~/.jp-toolbox overrides bundled fixture', function () {
  const home = tmpDir('jp-home-');
  const prev = process.env.JP_TOOLBOX_HOME;
  process.env.JP_TOOLBOX_HOME = home;
  try {
    // no live file -> falls back to bundled source-tree path
    assert.strictEqual(xmp.defaultFixturePath(), path.join(__dirname, '..', 'fixtures', 'lr-retouch-golden.json'));
    fs.writeFileSync(path.join(home, 'lr-retouch-golden.json'), JSON.stringify({
      itemTemplate: '<rdf:li>LIVE {{maskItems}} {{sourceX}} {{sourceY}} {{sourceRadius}} {{feather}} {{opacity}}</rdf:li>'
    }));
    assert.strictEqual(xmp.defaultFixturePath(), path.join(home, 'lr-retouch-golden.json'));
    const spots = [{
      enabled: true, target: { shape: 'ellipse', cx: 0.2, cy: 0.3, radius: 0.01, feather: 0.7, opacity: 1 },
      source: { cx: 0.3, cy: 0.4 }
    }];
    const xml = xmp.buildNodesXml(spots, { aspect: 1.5 });
    assert.ok(xml.indexOf('LIVE') >= 0);
    // a live fixture without itemTemplate (probe raw output) must not break defaults
    fs.writeFileSync(path.join(home, 'lr-retouch-golden.json'), JSON.stringify({ sampleSettings: { RetouchAreas: [] } }));
    const xml2 = xmp.buildNodesXml(spots, { aspect: 1.5 });
    assert.ok(xml2.indexOf('Mask/Ellipse') >= 0);
    assert.ok(xml2.indexOf('<rdf:li rdf:parseType="Resource">') >= 0);
  } finally {
    if (prev === undefined) delete process.env.JP_TOOLBOX_HOME; else process.env.JP_TOOLBOX_HOME = prev;
    cleanup(home);
  }
});

test('matcher: query, scoring, ambiguity, local scan', function () {
  const q = matcher.buildFindQuery({ fileName: '_DSC1234.ARW', exif: { dateTimeOriginal: '2025:03:01 10:20:30', Model: 'ILCE-7M4' } });
  assert.strictEqual(q.baseName, '_dsc1234');
  assert.strictEqual(q.captureTime, '2025-03-01T10:20:30');
  assert.strictEqual(q.cameraModel, 'ILCE-7M4');

  const cands = [
    { path: '/a/_DSC1234.ARW', captureTime: '2025-03-01T10:20:29', cameraModel: 'ILCE-7M4' },
    { path: '/b/_DSC1234.ARW', captureTime: '2024-01-01T00:00:00', cameraModel: 'ILCE-7M4' },
    { path: '/c/_DSC9999.ARW', captureTime: '2025-03-01T10:20:30', cameraModel: 'ILCE-7M4' }
  ];
  const m = matcher.matchCandidates(q, cands);
  assert.strictEqual(m.best.path, '/a/_DSC1234.ARW');
  assert.strictEqual(m.ambiguous, true);
  assert.strictEqual(m.matches.length, 2);
  // exact single match
  const m2 = matcher.matchCandidates(q, [cands[0]]);
  assert.strictEqual(m2.ambiguous, false);

  // time tolerance
  assert.ok(matcher.timeDeltaSeconds('2025:03:01 10:20:30', '2025-03-01T10:20:31') <= 2);
  assert.strictEqual(matcher.timeDeltaSeconds('', '2025-03-01T10:20:31'), Infinity);

  // scanLocalDirs
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', '_DSC1234.ARW'), 'raw');
  fs.writeFileSync(path.join(dir, 'sub', '_DSC1234.xmp'), 'xmp');
  fs.writeFileSync(path.join(dir, 'other.CR3'), 'raw');
  const scan = matcher.scanLocalDirs([dir], matcher.buildFindQuery({ fileName: '_DSC1234.ARW' }));
  assert.strictEqual(scan.ok, true);
  assert.strictEqual(scan.matches.length, 1);
  assert.strictEqual(scan.matches[0].hasSidecar, true);
  assert.strictEqual(matcher.sidecarPathFor('/a/b/dng.DNG'), '');
  assert.strictEqual(matcher.sidecarPathFor('/a/b/x.ARW'), '/a/b/x.xmp');
  assert.strictEqual(matcher.sidecarPathFor('/a/b/shot.CR3'), '/a/b/shot.xmp');
  assert.strictEqual(matcher.sidecarPathFor('/a/b/x.jpg'), '');
  cleanup(dir);
});

test('plugin-installer: detect, install, unchanged, update, windows path', function () {
  const home = tmpDir();
  const src = tmpDir();
  fs.writeFileSync(path.join(src, 'Info.lua'), 'return {\n major=1, minor=0, revision=2, build=1,\n VERSION = { major=1, minor=0, revision=2, build=1 },\n}');
  fs.writeFileSync(path.join(src, 'Main.lua'), '-- main');

  // mac target
  const macDir = installer.targetDir({ platform: 'darwin', home: home });
  assert.ok(macDir.indexOf(path.join('Library', 'Application Support', 'Adobe', 'Lightroom', 'Modules')) > 0);

  let det = installer.detectPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(det.installed, false);
  assert.strictEqual(det.sourceVersion, '1.0.2');
  assert.strictEqual(det.sourceAvailable, true);

  let ins = installer.installPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(ins.ok, true);
  assert.strictEqual(ins.action, 'installed');
  assert.strictEqual(ins.version, '1.0.2');
  assert.ok(fs.existsSync(path.join(macDir, 'Main.lua')));

  // same version -> unchanged
  ins = installer.installPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(ins.action, 'unchanged');

  // same version but source content changed -> detect + update (dev refresh)
  fs.writeFileSync(path.join(src, 'Main.lua'), '-- main hotfix');
  det = installer.detectPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(det.needsUpdate, true);
  ins = installer.installPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(ins.action, 'updated');
  assert.strictEqual(fs.readFileSync(path.join(macDir, 'Main.lua'), 'utf8'), '-- main hotfix');

  // bump source version -> update + backup removed
  fs.writeFileSync(path.join(src, 'Info.lua'), 'return {\n major=1, minor=0, revision=3, build=1,\n VERSION = { major=1, minor=0, revision=3, build=1 },\n}');
  fs.writeFileSync(path.join(src, 'Main.lua'), '-- main v2');
  det = installer.detectPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(det.needsUpdate, true);
  ins = installer.installPlugin({ platform: 'darwin', home: home, sourceDir: src });
  assert.strictEqual(ins.action, 'updated');
  assert.strictEqual(ins.version, '1.0.3');
  assert.strictEqual(fs.readFileSync(path.join(macDir, 'Main.lua'), 'utf8'), '-- main v2');
  assert.strictEqual(fs.existsSync(macDir + '.jpbak'), false);

  // windows path uses APPDATA
  const winDir = installer.targetDir({ platform: 'win32', home: 'C:\\Users\\u', appData: 'C:\\Users\\u\\AppData\\Roaming' });
  assert.ok(/AppData[\\/]Roaming[\\/]Adobe[\\/]Lightroom[\\/]Modules[\\/]JPWorkbench\.lrplugin$/.test(winDir));

  // missing source -> error
  const bad = installer.installPlugin({ platform: 'darwin', home: tmpDir(), sourceDir: path.join(home, 'nope') });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'plugin_source_missing');
  cleanup(home);
  cleanup(src);
});

test('service: findPhotoInCatalog ranks candidates via plugin', async function (t) {
  const dir = tmpDir();
  const svc = createLrService({ statePath: path.join(dir, 'b.json'), token: 'tok' });
  const info = await svc.start();
  const plugin = startFakePlugin(info, async function (method, params) {
    if (method === 'catalog.findPhoto') {
      return {
        candidates: [
          { path: '/lib/_DSC5555.ARW', fileName: '_DSC5555.ARW', captureTime: '2025-05-05T08:00:00', cameraModel: 'ILCE-7M4' },
          { path: '/lib/_DSC5556.ARW', fileName: '_DSC5556.ARW', captureTime: '2025-05-05T08:00:05', cameraModel: 'ILCE-7M4' }
        ]
      };
    }
    return {};
  });
  t.after(async function () { plugin.stop(); await svc.stop(); cleanup(dir); });
  const res = await svc.findPhotoInCatalog({
    fileName: '_DSC5555.ARW', exif: { dateTimeOriginal: '2025:05:05 08:00:01', Model: 'ILCE-7M4' }
  });
  assert.strictEqual(res.match.ok, true);
  assert.strictEqual(res.match.best.path, '/lib/_DSC5555.ARW');
  plugin.stop();
  await svc.stop();
  cleanup(dir);
});

test('xmp-patcher: second append stays at top level of RetouchAreas seq', function () {
  const base = '<x:xmpmeta>\n <rdf:RDF>\n  <rdf:Description crs:Exposure2012="+0.5">\n  </rdf:Description>\n </rdf:RDF>\n</x:xmpmeta>';
  const spot = {
    enabled: true,
    target: { shape: 'ellipse', cx: 0.3, cy: 0.4, radius: 0.01, feather: 0.7, opacity: 1 },
    source: { cx: 0.35, cy: 0.45, score: 0.6 }
  };
  const first = xmp.appendRetouchAreas(base, xmp.buildNodesXml([spot], { aspect: 1.5, useGolden: false }));
  assert.strictEqual(xmp.countRetouchItems(first.xmp), 1);
  const second = xmp.appendRetouchAreas(first.xmp, xmp.buildNodesXml([spot], { aspect: 1.5, useGolden: false }));
  assert.strictEqual(second.created, false);
  assert.strictEqual(xmp.countRetouchItems(second.xmp), 2);
  // both top-level nodes must close before the outer </rdf:Seq>
  const tail = second.xmp.slice(second.xmp.lastIndexOf('<crs:RetouchAreas>'));
  assert.strictEqual((tail.match(/<crs:SpotType>/g) || []).length, 2);
  assert.strictEqual((tail.match(/<crs:Masks>/g) || []).length, 2);
  assert.ok(tail.indexOf('<crs:SpotType>') > 0);
});


test('service: auto mode falls back to XMP when catalog write is rejected', async function (t) {
  const dir = tmpDir();
  const svc = createLrService({ statePath: path.join(dir, 'b.json'), token: 'tok' });
  const info = await svc.start();
  const rawPath = path.join(dir, 'FALLBACK.ARW');
  // LrC names RAW sidecars by replacing the raw extension.
  const xmpPath = path.join(dir, 'FALLBACK.xmp');
  fs.writeFileSync(xmpPath, '<x:xmpmeta><rdf:RDF><rdf:Description crs:Exposure2012="+0.1"></rdf:Description></rdf:RDF></x:xmpmeta>', 'utf8');
  let catalogTried = 0;
  const plugin = startFakePlugin(info, async function (method, params) {
    if (method === 'retouch.apply') {
      if (params.channel === 'catalog') { catalogTried++; throw new Error('write_gate_not_executed'); }
      if (params.phase === 'saveMetadata') return { xmpPath: xmpPath };
      if (params.phase === 'readMetadata') return { ok: true };
    }
    return {};
  });
  t.after(async function () { plugin.stop(); await svc.stop(); cleanup(dir); });
  const plan = {
    schemaVersion: '1.0', engine: { detector: 'd', segmenter: 's', planner: 'p' },
    image: { width: 100, height: 100 }, masks: {},
    spots: [{
      id: 'sp_001', origin: 'auto', enabled: true, zone: 'clear', edgeCase: 'pure_sky', confidence: 0.9,
      target: { shape: 'ellipse', cx: 0.4, cy: 0.4, radius: 0.02, feather: 0.7, opacity: 1 },
      source: { cx: 0.5, cy: 0.5, score: 0.8, candidates: [] },
      verify: { eqResidualDelta: 0, edgeRingArtifact: 0, passed: true }
    }],
    meta: {}
  };
  const res = await svc.applyRetouch(plan, { sessionId: 's', rawPath: rawPath, channelPreference: 'auto' });
  assert.strictEqual(catalogTried, 1);
  assert.strictEqual(res.channel, 'xmp');
  assert.strictEqual(xmp.countRetouchItems(fs.readFileSync(xmpPath, 'utf8')), 1);
});

test('plugin Info.lua uses only Lightroom-valid menu fields (M0 regression)', () => {
  // Real LrC 15.1 rejects a single invalid `enabledWhen` by refusing to add
  // ANY menu item for the plugin (observed error: 无法为此增效工具添加菜单项 /
  // enabledWhen 条目的值无效:"whenAvailable"). Keep the manifest in the
  // documented value set.
  const fs = require('fs');
  const path = require('path');
  const infoPath = path.join(__dirname, '..', '..', '..', 'jp-lr-plugin', 'JPWorkbench.lrplugin', 'Info.lua');
  const src = fs.readFileSync(infoPath, 'utf8');
  const allowed = new Set(['photosAvailable', 'photosSelected', 'videosSelected', 'anythingSelected']);
  const re = /enabledWhen\s*=\s*['"]([^'"]+)['"]/g;
  let m;
  let count = 0;
  while ((m = re.exec(src)) !== null) {
    count++;
    assert.ok(allowed.has(m[1]), 'invalid enabledWhen: ' + m[1]);
  }
  assert.ok(/LrInitPlugin\s*=\s*'Init\.lua'/.test(src), 'LrInitPlugin must point to Init.lua');
  assert.ok(/LrLibraryMenuItems\s*=\s*\{/.test(src), 'library menu items present');
  assert.ok(src.indexOf("whenAvailable") < 0, 'legacy whenAvailable must not return');
  assert.ok(count >= 0);
});

test('lr-bridge: spotApplicable blocks auto spots that failed QC until confirmed', () => {
  const svc = createLrService({ statePath: path.join(tmpDir('jpb-sel-'), 'b.json'), token: 'tok' });
  const spot = function (over) {
    return Object.assign({
      id: 'sp_001', origin: 'auto', enabled: true,
      target: { shape: 'ellipse', cx: 0.4, cy: 0.4, radius: 0.02, feather: 0.7, opacity: 1 },
      source: { cx: 0.5, cy: 0.5, score: 0.8, candidates: [] },
      verify: { eqResidualDelta: 0, edgeRingArtifact: 0, passed: true }
    }, over || {});
  };
  const failed = spot({ id: 'sp_002', verify: { passed: false } });
  assert.strictEqual(svc.spotApplicable(spot()), true, 'passed auto spot is applicable');
  assert.strictEqual(svc.spotApplicable(failed), false, 'failed auto spot stays blocked');
  assert.strictEqual(svc.spotApplicable(spot({ id: 'sp_003', verify: { passed: false }, confirmed: true })), true, 'user-confirmed spot is applicable');
  assert.strictEqual(svc.spotApplicable(spot({ id: 'sp_004', verify: { passed: false }, origin: 'manual' })), true, 'manual spot is applicable');
  assert.strictEqual(svc.spotApplicable(spot({ enabled: false })), false, 'disabled spot is excluded');
  assert.strictEqual(svc.spotApplicable(null), false);

  const plan = { spots: [spot({ id: 'sp_001' }), failed, spot({ id: 'sp_003', verify: { passed: false }, confirmed: true }), spot({ id: 'sp_004', enabled: false })] };
  assert.deepStrictEqual(svc.selectSpots(plan).map(function (s) { return s.id; }), ['sp_001', 'sp_003']);
  assert.deepStrictEqual(svc.selectSpots(plan, ['sp_001', 'sp_002']).map(function (s) { return s.id; }), ['sp_001']);
  const payload = svc.buildRetouchPayload(plan, {});
  assert.strictEqual(payload.addedCount, 2);
  assert.strictEqual(payload.spots.length, 2);
});

test('lr-bridge: buildRetouchPayload skips blocked spots only when no applicable remain', () => {
  const svc = createLrService({ statePath: path.join(tmpDir('jpb-sel-'), 'b.json'), token: 'tok' });
  const plan = { spots: [{ id: 'sp_001', origin: 'auto', enabled: true, verify: { passed: false }, target: { shape: 'ellipse', cx: 0.4, cy: 0.4, radius: 0.02, feather: 0.7, opacity: 1 }, source: { cx: 0.5, cy: 0.5, score: 0.9 } }] };
  const payload = svc.buildRetouchPayload(plan, {});
  assert.strictEqual(payload.addedCount, 0);
  assert.strictEqual(payload.spots.length, 0);
});
