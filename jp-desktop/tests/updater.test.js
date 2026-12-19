'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const updater = require('../updater');

const MAC_ASSET = 'jetphotos-local-toolbox-1.9.9-macOS-arm64.dmg';
const WIN_ASSET = 'jetphotos-local-toolbox-1.9.9-Setup-win-x64.exe';

function fakeGithubRelease(over = {}) {
  return Object.assign({
    tag_name: 'v1.9.9',
    draft: false,
    prerelease: false,
    html_url: 'https://github.com/VicleeU/jetphotos-local-toolbox/releases/tag/v1.9.9',
    published_at: '2026-12-20T10:00:00Z',
    body: '## 新增\n- 检查更新\n- 更新日志展示',
    assets: [
      { name: MAC_ASSET, browser_download_url: `https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${MAC_ASSET}`, size: 123, digest: 'sha256:' + 'a'.repeat(64) },
      { name: MAC_ASSET + '.sha256', browser_download_url: `https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${MAC_ASSET}.sha256`, size: 65 },
      { name: WIN_ASSET, browser_download_url: `https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${WIN_ASSET}`, size: 456 },
      { name: WIN_ASSET + '.sha256', browser_download_url: `https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${WIN_ASSET}.sha256`, size: 65 }
    ]
  }, over);
}

function fakeManifest(over = {}) {
  return Object.assign({
    version: '1.9.9',
    tag: 'v1.9.9',
    releasedAt: '2026-12-20T10:00:00Z',
    releaseUrl: 'https://github.com/VicleeU/jetphotos-local-toolbox/releases/tag/v1.9.9',
    notes: '## WorkBuddy 清单\n- 更新日志',
    assets: {
      'mac-arm64': {
        name: MAC_ASSET,
        size: 123,
        sha256: 'b'.repeat(64),
        urls: [`https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${MAC_ASSET}`]
      },
      'win-x64': {
        name: WIN_ASSET,
        size: 456,
        sha256: 'c'.repeat(64),
        urls: [
          `https://jetphotos-toolbox.app.workbuddy.host/dl/${WIN_ASSET}?sharecode=N4SUKPRBYB`,
          `https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${WIN_ASSET}`
        ]
      }
    }
  }, over);
}

function jsonResponse(obj) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(obj)
  };
}

function makeMockFetch(handlers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(url);
    for (const [pattern, handler] of handlers) {
      if (url.includes(pattern)) return handler(url, init);
    }
    throw new Error('unexpected fetch: ' + url);
  };
  fn.calls = calls;
  return fn;
}

function abortableHang(url, init) {
  return new Promise((resolve, reject) => {
    if (init && init.signal) {
      init.signal.addEventListener('abort', () => {
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jp-upd-test-'));
}

test('compareSemver', () => {
  assert.equal(updater.compareSemver('1.0.4', '1.0.4'), 0);
  assert.equal(updater.compareSemver('1.0.4', '1.0.10'), -1);
  assert.equal(updater.compareSemver('1.10.0', '1.9.9'), 1);
  assert.equal(updater.compareSemver('v1.0.4', '1.0.3'), 1);
  assert.equal(updater.compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(updater.compareSemver('garbage', '1.0.4'), -1);
});

test('parseVersion / isPrereleaseVersion', () => {
  assert.deepEqual(updater.parseVersion('v1.2.3'), { major: 1, minor: 2, patch: 3 });
  assert.deepEqual(updater.parseVersion('1.2.3-beta.1'), { major: 1, minor: 2, patch: 3 });
  assert.equal(updater.parseVersion('1.2'), null);
  assert.equal(updater.isPrereleaseVersion('1.2.3-beta.1'), true);
  assert.equal(updater.isPrereleaseVersion('1.2.3'), false);
});

test('isTrustedUrl', () => {
  assert.equal(updater.isTrustedUrl('https://github.com/a/b'), true);
  assert.equal(updater.isTrustedUrl('https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=x'), true);
  assert.equal(updater.isTrustedUrl('http://github.com/a/b'), false);
  assert.equal(updater.isTrustedUrl('https://evil.example.com/a.dmg'), false);
  assert.equal(updater.isTrustedUrl('javascript:alert(1)'), false);
  assert.equal(updater.isTrustedUrl('http://127.0.0.1:8080/x.json', true), true);
  assert.equal(updater.isTrustedUrl('http://127.0.0.1:8080/x.json'), false);
});

test('truncateNotes', () => {
  assert.equal(updater.truncateNotes('a\r\nb'), 'a\nb');
  const long = 'x'.repeat(9000);
  const cut = updater.truncateNotes(long);
  assert.ok(cut.length <= 8002);
  assert.ok(cut.endsWith('…'));
});

test('pickGithubAsset by platform', () => {
  const assets = fakeGithubRelease().assets;
  const mac = updater.pickGithubAsset(assets, 'darwin', 'arm64');
  assert.equal(mac.name, MAC_ASSET);
  assert.equal(mac.sha256, 'a'.repeat(64));
  assert.ok(mac.sha256Url.endsWith('.dmg.sha256'));
  const win = updater.pickGithubAsset(assets, 'win32', 'x64');
  assert.equal(win.name, WIN_ASSET);
  assert.equal(win.sha256, '');
  assert.equal(updater.pickGithubAsset(assets, 'linux', 'x64'), null);
  // 非可信域名的下载地址被丢弃
  const bad = [{ name: MAC_ASSET, browser_download_url: 'https://evil.example.com/x.dmg' }];
  assert.equal(updater.pickGithubAsset(bad, 'darwin', 'arm64'), null);
});

test('normalizeGithubRelease: 有更新 / 已最新 / 缺资产 / 字段异常', () => {
  const ctx = { current: '1.0.4', platform: 'darwin', arch: 'arm64' };
  const r = updater.normalizeGithubRelease(fakeGithubRelease(), ctx);
  assert.equal(r.ok, true);
  assert.equal(r.source, 'github');
  assert.equal(r.latest, '1.9.9');
  assert.equal(r.hasUpdate, true);
  assert.match(r.notes, /检查更新/);
  assert.equal(r.asset.name, MAC_ASSET);

  const same = updater.normalizeGithubRelease(fakeGithubRelease({ tag_name: 'v1.0.4' }), ctx);
  assert.equal(same.hasUpdate, false);

  assert.throws(
    () => updater.normalizeGithubRelease(fakeGithubRelease({ assets: [] }), ctx),
    (e) => e.code === 'no_asset'
  );
  assert.throws(
    () => updater.normalizeGithubRelease({ message: 'Not Found' }, ctx),
    (e) => e.code === 'bad_response'
  );

  const pre = updater.normalizeGithubRelease(fakeGithubRelease({ tag_name: 'v1.9.9-beta.1', prerelease: true }), ctx);
  assert.equal(pre.hasUpdate, false);
});

test('normalizeManifest: mac / win 资产与 URL 过滤', () => {
  const mac = updater.normalizeManifest(fakeManifest(), 'workbuddy', { current: '1.0.4', platform: 'darwin', arch: 'arm64' });
  assert.equal(mac.hasUpdate, true);
  assert.equal(mac.source, 'workbuddy');
  assert.equal(mac.asset.urls.length, 1);
  assert.match(mac.notes, /WorkBuddy 清单/);

  const win = updater.normalizeManifest(fakeManifest(), 'workbuddy', { current: '1.0.4', platform: 'win32', arch: 'x64' });
  assert.equal(win.asset.urls.length, 2);
  assert.match(win.asset.urls[0], /workbuddy\.host/);

  // 非可信链接被剔除 -> 视为无资产
  const evil = fakeManifest();
  evil.assets['mac-arm64'].urls = ['https://evil.example.com/a.dmg'];
  assert.throws(
    () => updater.normalizeManifest(evil, 'workbuddy', { current: '1.0.4', platform: 'darwin', arch: 'arm64' }),
    (e) => e.code === 'no_asset'
  );

  const same = updater.normalizeManifest(fakeManifest({ version: '1.0.4' }), 'workbuddy', { current: '1.0.4', platform: 'darwin', arch: 'arm64' });
  assert.equal(same.hasUpdate, false);
});

test('checkForUpdate: GitHub 成功，直接返回并写缓存（macOS 无托管镜像时保持 GitHub 链接）', async () => {
  const dir = tmpDir();
  const fetchImpl = makeMockFetch([
    ['api.github.com', async () => jsonResponse(fakeGithubRelease())],
    ['/dl/', async () => ({ ok: false, status: 404, text: async () => '' })]
  ]);
  const r = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'darwin', arch: 'arm64', userDataDir: dir, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'github');
  assert.equal(r.hasUpdate, true);
  // api.github.com + 一次托管镜像 HEAD 探测（404 -> 回退 GitHub）
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[1], updater.workbuddyMirrorUrl(MAC_ASSET));
  assert.equal(r.asset.urls.length, 1);
  assert.match(r.asset.urls[0], /^https:\/\/github\.com\//);
  assert.equal(r.asset.downloadHost, undefined);
  // 非强制：24h 内命中缓存，不再发请求
  const r2 = await updater.checkForUpdate({ force: false, currentVersion: '1.0.4', platform: 'darwin', arch: 'arm64', userDataDir: dir, fetchImpl });
  assert.equal(r2.fromCache, true);
  assert.equal(r2.source, 'github');
  assert.equal(fetchImpl.calls.length, 2);
  // getUpdateState 可读回
  const st = updater.getUpdateState({ currentVersion: '1.0.4', userDataDir: dir });
  assert.equal(st.hasUpdate, true);
  assert.equal(st.latest, '1.9.9');
});

test('workbuddyMirrorUrl / isWorkbuddyHostUrl', () => {
  assert.equal(
    updater.workbuddyMirrorUrl(WIN_ASSET),
    `https://jetphotos-toolbox.app.workbuddy.host/dl/${WIN_ASSET}?sharecode=N4SUKPRBYB`
  );
  assert.equal(updater.workbuddyMirrorUrl(''), '');
  assert.equal(updater.workbuddyMirrorUrl('../etc/passwd'), '');
  assert.equal(updater.workbuddyMirrorUrl('a.exe?x=1'), '');
  assert.equal(updater.workbuddyMirrorUrl('a b.exe'), '');
  assert.equal(updater.isWorkbuddyHostUrl(`https://jetphotos-toolbox.app.workbuddy.host/dl/${WIN_ASSET}?sharecode=N4SUKPRBYB`), true);
  assert.equal(updater.isWorkbuddyHostUrl(`http://jetphotos-toolbox.app.workbuddy.host/dl/${WIN_ASSET}`), false);
  assert.equal(updater.isWorkbuddyHostUrl(`https://github.com/VicleeU/x/releases/download/v1/${WIN_ASSET}`), false);
  assert.equal(updater.isWorkbuddyHostUrl('not a url'), false);
});

function headResponse(size) {
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? String(size) : null) },
    text: async () => ''
  };
}

test('checkForUpdate: GitHub 来源也优先使用 WorkBuddy 托管镜像（Windows）', async () => {
  const dir = tmpDir();
  const mirror = updater.workbuddyMirrorUrl(WIN_ASSET);
  const fetchImpl = makeMockFetch([
    ['api.github.com', async () => jsonResponse(fakeGithubRelease())],
    ['/dl/', async (url, init) => {
      assert.equal(url, mirror);
      assert.equal(init.method, 'HEAD');
      return headResponse(456);
    }]
  ]);
  const r = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'win32', arch: 'x64', userDataDir: dir, fetchImpl });
  assert.equal(r.source, 'github');
  assert.equal(r.hasUpdate, true);
  assert.equal(r.asset.downloadHost, 'workbuddy');
  assert.deepEqual(r.asset.urls, [
    mirror,
    `https://github.com/VicleeU/jetphotos-local-toolbox/releases/download/v1.9.9/${WIN_ASSET}`
  ]);
  // 缓存里也保留镜像优先顺序
  const st = updater.getUpdateState({ currentVersion: '1.0.4', userDataDir: dir });
  assert.equal(st.asset.urls[0], mirror);
});

test('checkForUpdate: 托管镜像大小不符或超时 -> 回退 GitHub 链接', async () => {
  const dir1 = tmpDir();
  const fetchImpl1 = makeMockFetch([
    ['api.github.com', async () => jsonResponse(fakeGithubRelease())],
    ['/dl/', async () => headResponse(999)]
  ]);
  const r1 = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'win32', arch: 'x64', userDataDir: dir1, fetchImpl: fetchImpl1 });
  assert.equal(r1.asset.urls.length, 1);
  assert.match(r1.asset.urls[0], /^https:\/\/github\.com\//);
  assert.equal(r1.asset.downloadHost, undefined);

  const dir2 = tmpDir();
  const fetchImpl2 = makeMockFetch([
    ['api.github.com', async () => jsonResponse(fakeGithubRelease())],
    ['/dl/', async () => { throw new Error('net::ERR_CONNECTION_RESET'); }]
  ]);
  const r2 = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'win32', arch: 'x64', userDataDir: dir2, fetchImpl: fetchImpl2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.asset.urls.length, 1);
  assert.match(r2.asset.urls[0], /^https:\/\/github\.com\//);
});

test('checkForUpdate: GitHub 超时 -> 回退 WorkBuddy 清单', async () => {
  const dir = tmpDir();
  const prev1 = process.env.JP_UPDATE_TIMEOUT_MS;
  const prev2 = process.env.JP_UPDATE_WB_ENDPOINT;
  const prev3 = process.env.JP_UPDATE_PAGES_ENDPOINT;
  process.env.JP_UPDATE_TIMEOUT_MS = '60';
  process.env.JP_UPDATE_WB_ENDPOINT = 'https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB';
  process.env.JP_UPDATE_PAGES_ENDPOINT = 'https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json';
  try {
    const fetchImpl = makeMockFetch([
      ['api.github.com', abortableHang],
      ['workbuddy.host', async () => jsonResponse(fakeManifest())]
    ]);
    const r = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'win32', arch: 'x64', userDataDir: dir, fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(r.source, 'workbuddy');
    assert.equal(r.hasUpdate, true);
    assert.equal(r.asset.urls.length, 2);
    assert.equal(fetchImpl.calls[0].includes('api.github.com'), true);
    assert.equal(fetchImpl.calls[1].includes('workbuddy.host'), true);
  } finally {
    if (prev1 === undefined) delete process.env.JP_UPDATE_TIMEOUT_MS; else process.env.JP_UPDATE_TIMEOUT_MS = prev1;
    if (prev2 === undefined) delete process.env.JP_UPDATE_WB_ENDPOINT; else process.env.JP_UPDATE_WB_ENDPOINT = prev2;
    if (prev3 === undefined) delete process.env.JP_UPDATE_PAGES_ENDPOINT; else process.env.JP_UPDATE_PAGES_ENDPOINT = prev3;
  }
});

test('checkForUpdate: GitHub 403 -> WorkBuddy 也挂 -> GitHub Pages 兜底', async () => {
  const dir = tmpDir();
  const prev = process.env.JP_UPDATE_WB_ENDPOINT;
  const prev2 = process.env.JP_UPDATE_PAGES_ENDPOINT;
  process.env.JP_UPDATE_WB_ENDPOINT = 'https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB';
  process.env.JP_UPDATE_PAGES_ENDPOINT = 'https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json';
  try {
    const fetchImpl = makeMockFetch([
      ['api.github.com', async () => ({ ok: false, status: 403, text: async () => 'rate limit' })],
      ['workbuddy.host', async () => ({ ok: false, status: 503, text: async () => '' })],
      ['vicleeu.github.io', async () => jsonResponse(fakeManifest({ notes: '## Pages 清单' }))]
    ]);
    const r = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'darwin', arch: 'arm64', userDataDir: dir, fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(r.source, 'gpages');
    assert.equal(r.hasUpdate, true);
    assert.match(r.notes, /Pages 清单/);
  } finally {
    if (prev === undefined) delete process.env.JP_UPDATE_WB_ENDPOINT; else process.env.JP_UPDATE_WB_ENDPOINT = prev;
    if (prev2 === undefined) delete process.env.JP_UPDATE_PAGES_ENDPOINT; else process.env.JP_UPDATE_PAGES_ENDPOINT = prev2;
  }
});

test('checkForUpdate: 全部失败返回 ok=false 且不写成功缓存', async () => {
  const dir = tmpDir();
  const prev = process.env.JP_UPDATE_WB_ENDPOINT;
  const prev2 = process.env.JP_UPDATE_PAGES_ENDPOINT;
  process.env.JP_UPDATE_WB_ENDPOINT = 'https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB';
  process.env.JP_UPDATE_PAGES_ENDPOINT = 'https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json';
  try {
    const fetchImpl = makeMockFetch([
      ['api.github.com', async () => { throw new Error('net::ERR_CONNECTION_RESET'); }],
      ['workbuddy.host', async () => jsonResponse({ version: 'bad' })],
      ['vicleeu.github.io', async () => ({ ok: false, status: 404, text: async () => '' })]
    ]);
    const r = await updater.checkForUpdate({ force: true, currentVersion: '1.0.4', platform: 'darwin', arch: 'arm64', userDataDir: dir, fetchImpl });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'network');
    assert.equal(r.attempts.length, 3);
    assert.equal(updater.getUpdateState({ currentVersion: '1.0.4', userDataDir: dir }).ok, false);
  } finally {
    if (prev === undefined) delete process.env.JP_UPDATE_WB_ENDPOINT; else process.env.JP_UPDATE_WB_ENDPOINT = prev;
    if (prev2 === undefined) delete process.env.JP_UPDATE_PAGES_ENDPOINT; else process.env.JP_UPDATE_PAGES_ENDPOINT = prev2;
  }
});
