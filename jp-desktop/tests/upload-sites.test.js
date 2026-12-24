'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SITES } = require('../jp-upload/sites');

const EXPECTED_IDS = ['jetphotos', 'planespotters', 'airplanepictures', 'togaphotos', 'xzphotos'];

test('sites: expected platform ids are registered', () => {
  assert.deepEqual(Object.keys(SITES).sort(), EXPECTED_IDS.slice().sort());
  for (const id of EXPECTED_IDS) {
    assert.equal(SITES[id].id, id);
    assert.ok(SITES[id].label, `${id} has label`);
  }
});

test('sites: urls are https and hostRe matches their hostname', () => {
  for (const [id, site] of Object.entries(SITES)) {
    for (const key of ['entryUrl', 'loginUrl', 'homeUrl']) {
      const u = new URL(site[key]);
      assert.equal(u.protocol, 'https:', `${id}.${key} https`);
      assert.ok(site.hostRe.test(u.hostname), `${id}.${key} host ${u.hostname} matches hostRe`);
    }
    for (const up of site.uploadUrls) {
      const u = new URL(up);
      assert.equal(u.protocol, 'https:', `${id} uploadUrl https`);
      assert.ok(site.hostRe.test(u.hostname), `${id} uploadUrl host matches hostRe`);
      assert.ok(site.uploadPathRe.test(u.pathname), `${id} uploadUrl ${u.pathname} matches uploadPathRe`);
      assert.ok(!site.loginPathRe.test(u.pathname), `${id} uploadUrl must not match loginPathRe`);
    }
  }
});

test('sites: loginUrl matches loginPathRe and not uploadPathRe', () => {
  for (const [id, site] of Object.entries(SITES)) {
    const u = new URL(site.loginUrl);
    assert.ok(site.loginPathRe.test(u.pathname), `${id} loginUrl ${u.pathname} matches loginPathRe`);
    assert.ok(!site.uploadPathRe.test(u.pathname), `${id} loginUrl must not match uploadPathRe`);
  }
});

test('sites: entryUrl points at upload page (except xz/others that redirect to login)', () => {
  for (const [id, site] of Object.entries(SITES)) {
    const u = new URL(site.entryUrl);
    assert.ok(site.uploadPathRe.test(u.pathname), `${id} entryUrl ${u.pathname} matches uploadPathRe`);
  }
});

test('sites: TOGAphotos uses legacy password login redirect and autofill click', () => {
  const s = SITES.togaphotos;
  assert.equal(s.hostRe.test('togaphotos.com'), true);
  assert.equal(s.hostRe.test('togaphotos.com.evil.example'), false);
  assert.match(s.loginUrl, /legacy=1/);
  assert.ok(s.preferredLoginRedirectRe.test('/login'));
  assert.ok(s.preferredLoginRedirectRe.test('/login?redirect=/upload'));
  assert.ok(!s.preferredLoginRedirectRe.test('/upload'));
  assert.ok(s.afterMetaFillClickRe);
  assert.doesNotThrow(() => new RegExp(s.afterMetaFillClickRe));
});

test('sites: XZphotos upload/login paths', () => {
  const s = SITES.xzphotos;
  assert.equal(s.hostRe.test('xzphotos.cn'), true);
  assert.equal(s.hostRe.test('images.xzphotos.cn'), true);
  assert.ok(s.uploadPathRe.test('/gallery/upload.php'));
  assert.ok(s.loginPathRe.test('/gallery/login.php'));
  assert.ok(!s.loginPathRe.test('/gallery/upload.php'));
  assert.ok(!s.uploadPathRe.test('/gallery/login.php'));
});

test('sites: Airplane-Pictures uses the live /upload entry and the real form url', () => {
  const s = SITES.airplanepictures;
  assert.equal(new URL(s.entryUrl).pathname, '/upload');
  assert.ok(s.uploadUrls.includes('https://www.airplane-pictures.net/admin/photo-upload.php'));
  assert.ok(s.uploadPathRe.test('/admin/photo-upload.php'));
  assert.ok(!s.uploadUrls.some((u) => /\/upload\.php(\?|$)/.test(u)), 'dead upload.php is no longer a target');
  assert.ok(!s.uploadUrls.some((u) => /\/upload-photo\.php(\?|$)/.test(u)));
});

test('autofill script: Airplane-Pictures autofill row wins over details registration field', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'jp-upload', 'index.js'), 'utf8');
  const m = src.match(/function buildUploadMetaAutofillScript\(reg, airport\) \{[\s\S]*?\n\}\n\n\/\* 按按钮文字匹配/);
  assert.ok(m, 'buildUploadMetaAutofillScript found');
  const fnSrc = m[0].replace(/\n\n\/\* 按按钮文字匹配$/, '');
  const build = new Function('return (' + fnSrc + ')')();
  const script = build('B-1234', 'ZBAA');

  const proto = {};
  Object.defineProperty(proto, 'value', { set(v) { this._v = v; }, get() { return this._v || ''; }, configurable: true });
  const mk = (name, cellText) => {
    const cell = { textContent: cellText, previousElementSibling: null };
    const el = Object.create(proto);
    Object.assign(el, {
      name, id: '', placeholder: '', type: 'text', disabled: false, readOnly: false, title: '',
      getBoundingClientRect: () => ({ width: 60, height: 25 }),
      getAttribute: () => '',
      closest: (sel) => (sel === 'label' ? null : (sel.indexOf('td') >= 0 ? cell : null)),
      dispatchEvent: () => true
    });
    return el;
  };
  /* 与 2026-12-22 真实 AP 上传页（/admin/photo-upload.php）一致的字段顺序：
     Auto-fill 行：Registration(autofill_registration) + 3/4 字机场码(autofill_airport) + Get details
     下方详情表单：Aircraft registration(registration) */
  const regAuto = mk('autofill_registration', 'Registration:');
  const aptAuto = mk('autofill_airport', '3 or 4 letter airport code:');
  const regDetail = mk('registration', 'Aircraft registration:');
  const search = mk('p', '');
  const inputs = [search, regAuto, aptAuto, regDetail];
  const document = {
    querySelectorAll: (sel) => (sel === 'input' ? inputs : []),
    querySelector: () => null
  };
  const window = { HTMLInputElement: function () {} };
  window.HTMLInputElement.prototype = proto;
  const res = new Function('document', 'window', 'Event', 'return ' + script)(document, window, Event);
  assert.equal(res.regFilled, true);
  assert.equal(res.aptFilled, true);
  assert.equal(regAuto.value, 'B-1234', 'autofill_registration (same row as airport) is filled');
  assert.equal(aptAuto.value, 'ZBAA');
  assert.equal(regDetail.value, '', 'details registration field stays empty');
});

test('jp-upload/index.js uses the shared sites registry and exposes SITES', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'jp-upload', 'index.js'), 'utf8');
  assert.ok(src.includes("require('./sites')"), 'requires ./sites');
  assert.ok(!/const SITES = \{/.test(src), 'inline SITES removed');
  assert.ok(/module\.exports = \{[\s\S]*\bSITES\b/.test(src), 'exports SITES');
  assert.ok(src.includes('afterMetaFillClickRe'), 'supports site autofill click');
});

test('frontend upload modal lists every registered site', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'jetphotos-tools', 'index.html'), 'utf8');
  for (const id of EXPECTED_IDS) {
    assert.ok(html.includes(`data-up-site="${id}"`), `modal has card for ${id}`);
  }
  assert.ok(html.includes('TOGAphotos') && html.includes('XZphotos'));
});
