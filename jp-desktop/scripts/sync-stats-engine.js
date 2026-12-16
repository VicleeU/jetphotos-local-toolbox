#!/usr/bin/env node
'use strict';

/**
 * 一键同步 JP 统计台引擎到图片试车台（P0）
 * ------------------------------------------------------------
 * 用法：
 *   npm run sync:stats                 # 构建上游引擎 → 校验契约 → 同步两份副本 → 写 manifest
 *   npm run check:stats                # 只校验（check.sh 也会调用）
 *   node scripts/sync-stats-engine.js --allow-dirty   # 紧急情况允许上游工作区不干净
 *
 * 上游仓库默认：~/Documents/jetphotos-stats/jetphotos-stats-public
 * 可用环境变量 JP_STATS_UPSTREAM 覆盖；JP_STATS_ENGINE_URL 会透传给 build-dist.py。
 *
 * 校验失败时不会覆盖现有引擎，避免上游大改把桌面端适配/防封修复冲掉。
 */

const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DESKTOP_DIR = path.resolve(__dirname, '..');
const PROJECT_DIR = path.resolve(DESKTOP_DIR, '..');
const ENGINE_REL = path.join('jp-stats', 'engine', 'jp-stats-engine.js');
const MANIFEST_REL = path.join('jp-stats', 'engine', 'manifest.json');

const TARGETS = [
  {
    label: '主工程',
    engineDir: path.join(DESKTOP_DIR, 'jp-stats', 'engine')
  },
  {
    label: '下载站源码镜像',
    engineDir: path.join(PROJECT_DIR, 'download-site', 'jp-desktop', 'jp-stats', 'engine'),
    optional: true
  }
];

// 上游引擎必须保留的标记：前 8 项是桌面宿主与引擎的隐式契约，后 3 项是 1.0.5 的 Cookie 溢出修复。
// 上游大更新若重写 dashboard / bootstrap，任何一项缺失都会在这里被拦截。
const REQUIRED_MARKERS = [
  { label: 'DASH_HTML 离线模板变量', needle: 'var DASH_HTML = ' },
  { label: '统计台全局入口 __JP_STATS__', needle: '__JP_STATS__' },
  { label: '面板打开钩子 __JP_OPEN_PANEL', needle: '__JP_OPEN_PANEL' },
  { label: '面板关闭钩子 __JP_CLOSE', needle: '__JP_CLOSE' },
  { label: '快照导出钩子 __JP_EXPORT_SNAPSHOT__', needle: '__JP_EXPORT_SNAPSHOT__' },
  { label: '快照注入钩子 __JP_OFFLINE_SNAPSHOT__', needle: '__JP_OFFLINE_SNAPSHOT__' },
  { label: '默认主题钩子 __JP_DEFAULT_THEME__', needle: '__JP_DEFAULT_THEME__' },
  { label: 'GM_xmlhttpRequest 请求桥接', needle: 'GM_xmlhttpRequest' },
  { label: 'Cookie 溢出错误码 cookie-overflow', needle: 'cookie-overflow' },
  { label: 'HTTP 400 溢出响应文本识别', needle: 'Request Header Or Cookie Too Large' },
  { label: 'Cookie 溢出中文错误提示', needle: '统计台本地 Cookie 已超出' }
];

function log(msg) {
  process.stdout.write(msg + '\n');
}

function fail(msg) {
  const err = new Error(msg);
  err.userFacing = true;
  throw err;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getUpstreamDir() {
  return process.env.JP_STATS_UPSTREAM
    ? path.resolve(process.env.JP_STATS_UPSTREAM)
    : path.join(os.homedir(), 'Documents', 'jetphotos-stats', 'jetphotos-stats-public');
}

function runGit(upstream, args) {
  try {
    return execFileSync('git', ['-C', upstream, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch {
    return '';
  }
}

function readEngineVersion(code) {
  const m = /var VERSION = '([^']+)';/.exec(code);
  return m ? m[1] : '';
}

function validateEngine(code, label) {
  const missing = REQUIRED_MARKERS.filter((m) => !code.includes(m.needle));
  if (missing.length) {
    fail(
      `${label}缺少必需标记，已中止（不会覆盖现有引擎）：\n` +
      missing.map((m) => `  - ${m.label}（${m.needle}）`).join('\n') +
      '\n这通常意味着上游大更新改写了桌面端契约或覆盖了防封/溢出自愈补丁；' +
      '请先在本文件 REQUIRED_MARKERS 或上游补丁中对齐后再同步。'
    );
  }
  const version = readEngineVersion(code);
  if (!version) fail(`${label}中找不到 var VERSION = '...';`);
  return version;
}

function parseArgs(argv) {
  return {
    check: argv.includes('--check'),
    allowDirty: argv.includes('--allow-dirty'),
    noBuild: argv.includes('--no-build')
  };
}

function checkManifestAt(target, expectedSha) {
  const enginePath = path.join(target.engineDir, 'jp-stats-engine.js');
  const manifestPath = path.join(target.engineDir, 'manifest.json');
  if (!fs.existsSync(enginePath)) {
    return { ok: false, errors: [`缺少引擎文件：${enginePath}`] };
  }
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, errors: [`缺少 manifest：${manifestPath}`] };
  }
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return { ok: false, errors: [`manifest 不是合法 JSON：${manifestPath}（${e.message}）`] };
  }
  const buf = fs.readFileSync(enginePath);
  const code = buf.toString('utf8');
  const actualSha = sha256(buf);
  if (manifest.engineVersion !== readEngineVersion(code)) {
    errors.push(`manifest 版本 ${manifest.engineVersion} 与产物版本 ${readEngineVersion(code) || '?'} 不一致`);
  }
  if (manifest.sha256 !== actualSha) {
    errors.push(`引擎 SHA-256 与 manifest 不一致（manifest ${String(manifest.sha256).slice(0, 12)} / 实际 ${actualSha.slice(0, 12)}）`);
  }
  if (manifest.size !== buf.length) {
    errors.push(`引擎体积与 manifest 不一致（manifest ${manifest.size} / 实际 ${buf.length}）`);
  }
  if (expectedSha && actualSha !== expectedSha) {
    errors.push(`与主工程引擎不一致（主工程 ${expectedSha.slice(0, 12)} / 当前 ${actualSha.slice(0, 12)}）`);
  }
  for (const m of REQUIRED_MARKERS) {
    if (!code.includes(m.needle)) errors.push(`缺少标记：${m.label}`);
  }
  return { ok: errors.length === 0, errors, manifest, sha: actualSha, size: buf.length };
}

function runCheck() {
  let failed = false;
  const print = (ok, text) => {
    log(`  ${ok ? 'OK  ' : 'FAIL'} ${text}`);
    if (!ok) failed = true;
  };

  const primary = checkManifestAt(TARGETS[0]);
  if (!primary.ok) {
    for (const e of primary.errors) print(false, `主工程：${e}`);
    return 1;
  }
  const m = primary.manifest;
  print(true, `主工程引擎 v${m.engineVersion} · ${primary.size} B · sha256 ${primary.sha.slice(0, 12)}`);
  print(true, `上游 ${m.upstream && m.upstream.repo ? m.upstream.repo : '未知'} @ ${m.upstream && m.upstream.commit ? m.upstream.commit.slice(0, 7) : '?'}${m.upstream && m.upstream.tag ? ' (' + m.upstream.tag + ')' : ''}`);
  print(true, `契约标记 ${REQUIRED_MARKERS.length}/${REQUIRED_MARKERS.length} 齐全（含 Cookie 溢出修复）`);

  const mirror = TARGETS[1];
  if (!mirror.optional || fs.existsSync(mirror.engineDir)) {
    const second = checkManifestAt(mirror, primary.sha);
    if (!second.ok) {
      for (const e of second.errors) print(false, `${mirror.label}：${e}`);
    } else {
      print(true, `${mirror.label}已同步且与主工程一致`);
    }
  }
  return failed ? 1 : 0;
}

function runSync(opts) {
  const upstream = getUpstreamDir();
  const buildScript = path.join(upstream, 'tools', 'build-dist.py');
  if (!fs.existsSync(buildScript)) {
    fail(`找不到上游构建脚本：${buildScript}（可用 JP_STATS_UPSTREAM 指定上游仓库）`);
  }

  const dirty = runGit(upstream, ['status', '--porcelain']);
  if (dirty && !opts.allowDirty) {
    fail(
      '上游工作区不干净，先提交或清理再同步（或临时加 --allow-dirty）：\n' +
      dirty.split('\n').map((l) => '  ' + l).join('\n')
    );
  }

  const commit = runGit(upstream, ['rev-parse', 'HEAD']);
  const branch = runGit(upstream, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const tag = runGit(upstream, ['describe', '--tags', '--exact-match', 'HEAD']);
  const remote = runGit(upstream, ['remote', 'get-url', 'origin']);
  const repoName = remote.replace(/^git@github\.com:/, '').replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');

  if (!opts.noBuild) {
    log(`== 构建上游引擎：${upstream}`);
    // -S 跳过 sitecustomize：避免部分沙箱外壳拦截已存在目录的 mkdir(exist_ok=True)
    const args = ['-S', buildScript];
    if (process.env.JP_STATS_ENGINE_URL) args.push(process.env.JP_STATS_ENGINE_URL);
    execFileSync('python3', args, { cwd: upstream, stdio: 'inherit' });
  }

  const distEngine = path.join(upstream, 'dist', 'jp-stats-engine.js');
  if (!fs.existsSync(distEngine)) fail(`上游未生成 ${distEngine}`);
  const buf = fs.readFileSync(distEngine);
  const code = buf.toString('utf8');
  const version = validateEngine(code, '上游引擎');
  const buildPy = fs.readFileSync(buildScript, 'utf8');
  const pyVer = (/^VERSION\s*=\s*'([^']+)'/m.exec(buildPy) || [])[1] || '';
  if (pyVer && pyVer !== version) {
    fail(`版本不一致：build-dist.py VERSION=${pyVer}，引擎内 VERSION=${version}`);
  }

  const digest = sha256(buf);
  const primaryManifestPath = path.join(TARGETS[0].engineDir, 'manifest.json');
  let builtAt = new Date().toISOString();
  try {
    const prev = JSON.parse(fs.readFileSync(primaryManifestPath, 'utf8'));
    if (prev.sha256 === digest && prev.engineVersion === version &&
        prev.upstream && prev.upstream.commit === commit && prev.builtAt) {
      builtAt = prev.builtAt;
    }
  } catch { /* 首次同步 */ }

  const manifest = {
    schema: 1,
    engine: 'jp-stats-engine',
    engineVersion: version,
    sha256: digest,
    size: buf.length,
    builtAt,
    upstream: {
      repo: repoName || 'VicleeU/jetphotos-stats',
      branch,
      commit,
      tag,
      dirty: !!dirty
    },
    requiredMarkers: REQUIRED_MARKERS.map((m) => m.needle)
  };
  const manifestText = JSON.stringify(manifest, null, 2) + '\n';

  for (const t of TARGETS) {
    if (t.optional && !fs.existsSync(t.engineDir)) continue;
    fs.mkdirSync(t.engineDir, { recursive: true });
    fs.writeFileSync(path.join(t.engineDir, 'jp-stats-engine.js'), buf);
    fs.writeFileSync(path.join(t.engineDir, 'manifest.json'), manifestText, 'utf8');
    log(`== 已写入 ${t.label}：${path.join(t.engineDir, 'jp-stats-engine.js')}`);
  }

  log('');
  log(`统计台引擎 v${version}`);
  log(`  sha256 : ${digest}`);
  log(`  size   : ${buf.length} bytes`);
  log(`  commit : ${commit.slice(0, 7)}${tag ? ' (' + tag + ')' : ''}${dirty ? ' [dirty]' : ''}`);
  log(`  契约   : ${REQUIRED_MARKERS.length} 项标记全部通过（含 Cookie 溢出修复）`);
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const code = opts.check ? runCheck() : runSync(opts);
    process.exitCode = code;
  } catch (err) {
    console.error('\n[stats-sync] ' + (err && err.userFacing ? err.message : (err && err.stack) || String(err)));
    process.exitCode = 1;
  }
}

main();
