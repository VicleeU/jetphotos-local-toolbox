'use strict';

/**
 * ai-router · cli-agent-client.js
 *
 * Adapter for local CLI Agents (Codex CLI, WorkBuddy / CodeBuddy CLI, Claude Code, custom).
 *
 * Security invariants:
 *   - Runs every job inside a fresh empty temp sandbox directory (`os.tmpdir()/jp-agent-*`).
 *   - Copies ONLY EXIF-stripped temporary images into the sandbox; NEVER sets cwd to a user RAW dir.
 *   - Enforces read-only tool restrictions (no Bash/Write/Edit).
 *   - Deletes sandbox directory on exit/error/timeout.
 *   - Redacts user paths and tokens from error outputs.
 *   - Detects WorkBuddy exit code 4 (free-status gate) cleanly.
 */

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { redactSecrets } = require('./config-store');
const { parseJsonFromText, PROBE_PNG_B64 } = require('./provider-client');

function collectExtraBinDirs(binPath) {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const dirs = [];
  if (binPath) dirs.push(path.dirname(binPath));
  if (isWin) {
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roamingApp = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    dirs.push(
      path.join(home, '.local', 'bin'),
      path.join(home, '.codebuddy', 'bin'),
      path.join(localApp, 'codebuddy', 'bin'),
      path.join(localApp, 'Programs', 'WorkBuddy', 'resources', 'app', 'bin'),
      path.join(localApp, 'Programs', 'Antigravity', 'resources', 'app', 'bin'),
      path.join(localApp, 'Programs', 'antigravity', 'bin'),
      path.join(home, '.antigravity', 'antigravity', 'bin'),
      path.join(home, '.claude', 'local'),
      path.join(localApp, 'Programs', 'claude-code'),
      path.join(roamingApp, 'npm'),
      path.join(home, '.npm-global'),
      path.join(localApp, 'pnpm'),
      path.join(home, '.pnpm'),
      path.join(home, '.volta', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links'),
      'C:\\Program Files\\nodejs'
    );
    if (process.env.NVM_SYMLINK) dirs.push(process.env.NVM_SYMLINK);
    return dirs;
  }
  dirs.push(
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.antigravity', 'antigravity', 'bin'),
    '/Applications/Antigravity.app/Contents/Resources/app/bin',
    path.join(home, '.local', 'share', 'codebuddy', 'bin'),
    '/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin',
    '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin',
    path.join(home, '.claude', 'local'),
    path.join(home, 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.pnpm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.fnm', 'current', 'bin')
  );
  // GUI-launched Electron apps on macOS drop nvm paths from PATH; add installed node bins (newest first)
  try {
    const nvmDir = path.join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      const vers = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of vers) {
        const b = path.join(nvmDir, v, 'bin');
        if (fs.existsSync(b)) dirs.push(b);
      }
    }
  } catch {}
  return dirs;
}

function buildCliEnv(binPath) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const env = Object.assign({}, process.env);
  const existing = String(env.PATH || '').split(sep).filter(Boolean);
  const merged = [];
  const seen = new Set();
  for (const d of collectExtraBinDirs(binPath).concat(existing)) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    merged.push(d);
  }
  env.PATH = merged.join(sep);
  if (binPath && String(binPath).includes('.app/Contents/Resources/') && path.basename(binPath).toLowerCase().includes('codebuddy')) {
    env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  }
  return env;
}

function candidateBinsFor(agentType, opts) {
  const o = opts || {};
  const isWin = o.platform ? o.platform === 'win32' : process.platform === 'win32';
  const ext = isWin ? '.cmd' : '';
  const extraDirs = Array.isArray(o.extraDirs) ? o.extraDirs : collectExtraBinDirs('');

  const namesMap = {
    codex: isWin ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'],
    workbuddy: isWin ? ['codebuddy.exe', 'codebuddy.cmd', 'wb-bridge.cmd'] : ['codebuddy', 'wb-bridge'],
    antigravity: isWin ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'],
    claude: isWin ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']
  };
  let names = namesMap[agentType] || [agentType + ext];
  if (o.excludeWbBridge) {
    names = names.filter((n) => !n.toLowerCase().includes('wb-bridge'));
  }
  // Iterate by binary-name priority FIRST, then directory: ensures `codebuddy` anywhere on the
  // machine always beats `wb-bridge`, and native `.exe` on Windows always beats `.cmd` shims.
  const paths = [];
  for (const n of names) {
    for (const dir of extraDirs) {
      if (!dir) continue;
      paths.push(path.join(dir, n));
    }
  }
  return { names, paths };
}

function whichSync(names, extraPaths) {
  for (const p of extraPaths) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  const pathEnv = String(process.env.PATH || '');
  const sep = process.platform === 'win32' ? ';' : ':';
  const pathDirs = pathEnv.split(sep).filter(Boolean);
  for (const n of names) {
    for (const dir of pathDirs) {
      const full = path.join(dir, n);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return '';
}

/**
 * Node 22 / Electron 45 rejects `execFile` on `.cmd`/`.bat` files on Windows (CVE-2024-27980 -> EINVAL).
 * For npm-generated `.cmd` shims, extract the underlying `.js` entry and invoke via `node.exe`
 * (or Electron's bundled Node runtime with `ELECTRON_RUN_AS_NODE=1`) so multiline prompts & JSON
 * schemas pass cleanly without `cmd.exe` quoting corruption; fall back to `shell: true` for non-npm `.cmd`.
 */
function resolveWinShim(bin, args, env, opts) {
  const o = opts || {};
  const isWin = o.platform ? o.platform === 'win32' : process.platform === 'win32';
  if (!isWin || !/\.(cmd|bat)$/i.test(String(bin || ''))) {
    return { bin, args, env, shell: false };
  }
  try {
    const content = fs.readFileSync(bin, 'utf8').slice(0, 4096);
    const m = /"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+\.(?:m?js|cjs))"/i.exec(content);
    if (m && m[1]) {
      const targetJs = path.resolve(path.dirname(bin), m[1].replace(/\\/g, path.sep));
      if (fs.existsSync(targetJs)) {
        const nodePaths = [];
        const pathDirs = String((env && env.PATH) || process.env.PATH || '').split(';').filter(Boolean);
        for (const d of pathDirs) nodePaths.push(path.join(d, 'node.exe'));
        let nodeBin = '';
        for (const np of nodePaths) {
          try { if (fs.existsSync(np) && fs.statSync(np).isFile()) { nodeBin = np; break; } } catch {}
        }
        if (nodeBin) {
          return { bin: nodeBin, args: [targetJs].concat(args), env, shell: false };
        }
        const runEnv = Object.assign({}, env, { ELECTRON_RUN_AS_NODE: '1' });
        return { bin: process.execPath, args: [targetJs].concat(args), env: runEnv, shell: false };
      }
    }
  } catch {}
  return { bin, args, env, shell: true };
}

function detectCliAgents() {
  const types = ['codex', 'workbuddy', 'antigravity', 'claude'];
  const labelMap = {
    codex: 'Codex CLI',
    workbuddy: 'WorkBuddy CLI',
    antigravity: 'Antigravity CLI',
    claude: 'Claude Code'
  };
  return types.map((agentType) => {
    const { names, paths } = candidateBinsFor(agentType);
    const executablePath = whichSync(names, paths);
    return {
      agentType,
      found: !!executablePath,
      executablePath,
      name: labelMap[agentType] || agentType
    };
  });
}

function resolveExecutable(provider) {
  const explicit = String((provider && provider.executablePath) || '').trim();
  const model = String((provider && provider.model) || '').trim();
  const isWbBridge = explicit && path.basename(explicit).toLowerCase().includes('wb-bridge');
  // wb-bridge is hy4flash-only; when user explicitly picks another model (e.g. deepseek-v4.1-flash), prefer codebuddy directly
  const preferDirect = provider && provider.agentType === 'workbuddy' && isWbBridge && model && !model.toLowerCase().includes('hy4flash');
  if (explicit && !preferDirect && fs.existsSync(explicit)) return explicit;
  const { names, paths } = candidateBinsFor(provider.agentType || 'codex');
  const found = whichSync(names, paths);
  if (found) return found;
  return (explicit && fs.existsSync(explicit)) ? explicit : '';
}

function ensureStrictSchema(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(ensureStrictSchema);
  const out = {};
  for (const k of Object.keys(node)) out[k] = ensureStrictSchema(node[k]);
  if (out.type === 'object' && out.properties && typeof out.properties === 'object') {
    if (out.additionalProperties === undefined) out.additionalProperties = false;
    if (!Array.isArray(out.required)) out.required = Object.keys(out.properties);
  }
  return out;
}

function buildCliArgs(provider, prompt, imageFiles, schemaPath, outPath) {
  const t = provider.agentType || 'codex';
  const binName = path.basename(provider._resolvedBin || '').toLowerCase();
  if (t === 'codex') {
    const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check'];
    if (provider.model) args.push('-m', provider.model);
    if (schemaPath) args.push('--output-schema', schemaPath);
    if (outPath) args.push('-o', outPath);
    for (const f of imageFiles) args.push('-i', f);
    args.push(prompt);
    return args;
  }
  if (t === 'workbuddy') {
    const fileList = imageFiles.map((f) => path.basename(f)).join(', ');
    const fullPrompt = fileList
      ? `Inspect the local image file(s) in current directory using ViewImage: ${fileList}. ${prompt}`
      : prompt;
    if (binName.includes('wb-bridge')) {
      const args = ['--free', '-f', 'json', '--tools', 'Read,ViewImage', '--allowedTools', 'Read,ViewImage'];
      if (provider.model) args.push('--model', provider.model);
      args.push('--', fullPrompt);
      return args;
    }
    // IMPORTANT for codebuddy CLI:
    //   1) Place `-p <prompt>` FIRST and `--model` BEFORE variadic `--allowedTools <tools...>`,
    //      otherwise Commander swallows trailing options/prompt and exits with empty output.
    //   2) Do NOT pass `--json-schema` (conflicts with restricted `--tools Read,ViewImage` and hangs)
    //      or `--no-session-persistence` (slows/stalls headless tool turns in codebuddy 2.189).
    const args = ['-p', fullPrompt, '--output-format', 'json'];
    if (provider.model) args.push('--model', provider.model);
    args.push('--tools', 'Read,ViewImage', '--allowedTools', 'Read,ViewImage');
    return args;
  }
  if (t === 'antigravity') {
    const fileList = imageFiles.map((f) => path.basename(f)).join(', ');
    const fullPrompt = fileList
      ? `Read the local image file(s) in current directory: ${fileList}. ${prompt}`
      : prompt;
    const timeoutSec = Math.max(15, Math.min(600, Math.round((Number(provider.timeoutMs) || 240000) / 1000)));
    const args = ['-p', fullPrompt, '--output-format', 'json', '--sandbox', '--disable-slash-commands', '--print-timeout', `${timeoutSec}s`];
    const model = String(provider.model || '').trim();
    if (model) args.push('--model', model);
    // Use low reasoning effort unless user explicitly chose a high/xhigh/max/medium model variant
    if (!/(?:^|-)(?:high|xhigh|max|medium)$/i.test(model)) {
      args.push('--effort', 'low');
    }
    return args;
  }
  if (t === 'claude') {
    const fileList = imageFiles.map((f) => path.basename(f)).join(', ');
    const fullPrompt = fileList
      ? `Read the local image file(s) in current directory: ${fileList}. ${prompt}`
      : prompt;
    const args = ['-p', fullPrompt, '--output-format', 'json'];
    if (provider.model) args.push('--model', provider.model);
    args.push('--allowedTools', 'Read');
    return args;
  }
  throw new Error('unsupported_cli_agent_type:' + t);
}

function extractCliOutput(stdout) {
  const s = String(stdout || '').trim();
  if (!s) return { text: '', json: null };
  // Some CLIs emit an outer JSON envelope { result: "...", structured_output: {...} }
  try {
    let env = JSON.parse(s);
    if (Array.isArray(env)) {
      const resEvt = env.slice().reverse().find((x) => x && typeof x === 'object' && (x.type === 'result' || x.structured_output || typeof x.result === 'string'));
      env = resEvt || env[env.length - 1];
    }
    if (env && typeof env === 'object') {
      if (env.structured_output && typeof env.structured_output === 'object') {
        return { text: JSON.stringify(env.structured_output), json: env.structured_output };
      }
      if (typeof env.result === 'string') {
        return { text: env.result, json: parseJsonFromText(env.result) };
      }
      if (typeof env.response === 'string') {
        return { text: env.response, json: parseJsonFromText(env.response) };
      }
      return { text: s, json: env };
    }
  } catch {}
  return { text: s, json: parseJsonFromText(s) };
}

async function runCliAgent(provider, req, opts) {
  const o = opts || {};
  const execFn = o.execFile || execFile;
  const bin = resolveExecutable(provider);
  if (!bin) return { ok: false, error: 'cli_not_found' };

  const sandboxDir = path.join(os.tmpdir(), 'jp-agent-' + crypto.randomBytes(8).toString('hex'));
  const t0 = Date.now();
  try {
    fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o700 });
    const imageFiles = [];
    const imgs = Array.isArray(req.images) ? req.images : [];
    for (let i = 0; i < imgs.length; i++) {
      const im = imgs[i];
      const ext = (im.mime === 'image/jpeg' || im.mime === 'image/jpg') ? '.jpg' : '.png';
      const safeLabel = String(im.label || ('img_' + (i + 1))).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || ('img_' + (i + 1));
      const fpath = path.join(sandboxDir, `${String(i + 1).padStart(2, '0')}_${safeLabel}${ext}`);
      const buf = im.buffer ? Buffer.from(im.buffer) : Buffer.from(String(im.base64 || ''), 'base64');
      fs.writeFileSync(fpath, buf, { mode: 0o600 });
      imageFiles.push(fpath);
    }

    let schemaPath = '';
    if (req.jsonSchema && typeof req.jsonSchema === 'object') {
      schemaPath = path.join(sandboxDir, 'schema.json');
      const schemaObj = (provider.agentType === 'codex') ? ensureStrictSchema(req.jsonSchema) : req.jsonSchema;
      fs.writeFileSync(schemaPath, JSON.stringify(schemaObj), { mode: 0o600 });
    }

    const codexOutPath = (provider.agentType === 'codex') ? path.join(sandboxDir, 'codex_out.txt') : '';
    const args = buildCliArgs(Object.assign({}, provider, { _resolvedBin: bin }), req.prompt || '', imageFiles, schemaPath, codexOutPath);
    const timeoutMs = Number(o.timeoutMs || provider.timeoutMs || 240000);

    const execRes = await new Promise((resolve) => {
      const inv = resolveWinShim(bin, args, buildCliEnv(bin));
      const execOpts = {
        cwd: sandboxDir,
        env: inv.env,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      };
      if (inv.shell) execOpts.shell = true;
      const child = execFn(inv.bin, inv.args, execOpts, (err, stdout, stderr) => {
        resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
      // Immediately send EOF on stdin so CLIs like codebuddy/claude/agy running in -p mode
      // never hang waiting for piped stdin (same reason wb-bridge uses stdio: ['ignore', ...]).
      if (child && child.stdin && typeof child.stdin.end === 'function') {
        try { child.stdin.end(); } catch {}
      }
    });

    const latencyMs = Date.now() - t0;
    if (execRes.err) {
      const code = execRes.err.code;
      if (code === 4 && path.basename(bin).toLowerCase().includes('wb-bridge')) {
        return { ok: false, code: 4, latencyMs, error: 'wb_free_gate_blocked' };
      }
      if (execRes.err.killed || code === 'ETIMEDOUT') {
        return { ok: false, latencyMs, error: 'cli_timeout' };
      }
      return {
        ok: false,
        code: typeof code === 'number' ? code : -1,
        latencyMs,
        error: redactSecrets((execRes.stderr || execRes.err.message || 'cli_failed').slice(0, 260))
      };
    }

    let rawOutput = execRes.stdout;
    if (codexOutPath) {
      try {
        if (fs.existsSync(codexOutPath)) {
          const fromFile = fs.readFileSync(codexOutPath, 'utf8').trim();
          if (fromFile) rawOutput = fromFile;
        }
      } catch {}
    }
    const out = extractCliOutput(rawOutput);
    if (!out.text && !out.json) {
      if (latencyMs >= timeoutMs - 1500) {
        return { ok: false, latencyMs, error: 'cli_timeout' };
      }
      return { ok: false, latencyMs, error: 'cli_empty_output' };
    }
    return {
      ok: true,
      latencyMs,
      text: out.text,
      json: out.json
    };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - t0, error: redactSecrets((err && err.message) || String(err)) };
  } finally {
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch {}
  }
}

async function testCliAgent(provider, opts) {
  const res = await runCliAgent(provider, {
    prompt: 'Respond with JSON only: {"ok":true,"vision":true,"note":"ok"}',
    images: [{ mime: 'image/png', base64: PROBE_PNG_B64, label: 'probe' }],
    jsonSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, vision: { type: 'boolean' } },
      required: ['ok', 'vision'],
      additionalProperties: false
    }
  }, Object.assign({}, opts, { timeoutMs: Math.min(45000, provider.timeoutMs || 45000) }));
  if (!res.ok) return res;
  const visionOk = !!(res.json && res.json.vision === true && res.json.ok === true);
  return {
    ok: true,
    latencyMs: res.latencyMs,
    vision: visionOk,
    jsonMode: !!res.json,
    sample: res.json || String(res.text || '').slice(0, 120)
  };
}

function parseAgyModels(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const models = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const id = line.split(/\s+/)[0];
    if (id && /^[a-zA-Z0-9._:-]+$/.test(id) && !models.includes(id)) models.push(id);
  }
  return models;
}

function parseCodebuddyModels(helpText) {
  const s = String(helpText || '');
  const m = /--model\s+<[^>]+>[\s\S]{0,240}?Currently supported:\s*\(([^)]+)\)/i.exec(s);
  if (!m) return [];
  return m[1].split(',').map((x) => x.trim()).filter(Boolean);
}

async function listCliModels(provider, opts) {
  const o = opts || {};
  const execFn = o.execFile || execFile;
  const t = (provider && provider.agentType) || 'codex';
  const bin = resolveExecutable(provider || {});
  const env = buildCliEnv(bin);

  if (t === 'antigravity') {
    if (!bin) return { ok: false, error: 'cli_not_found', models: [] };
    return new Promise((resolve) => {
      const inv = resolveWinShim(bin, ['models'], env);
      const execOpts = { env: inv.env, timeout: 20000, maxBuffer: 2 * 1024 * 1024, windowsHide: true };
      if (inv.shell) execOpts.shell = true;
      const child = execFn(inv.bin, inv.args, execOpts, (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: redactSecrets((stderr || err.message || 'agy_models_failed').slice(0, 180)), models: [] });
          return;
        }
        const models = parseAgyModels(stdout);
        resolve({ ok: true, models, source: 'cli_live' });
      });
      if (child && child.stdin && typeof child.stdin.end === 'function') {
        try { child.stdin.end(); } catch {}
      }
    });
  }

  if (t === 'workbuddy') {
    if (!bin) return { ok: false, error: 'cli_not_found', models: [] };
    let queryBin = bin;
    if (path.basename(bin).toLowerCase().includes('wb-bridge')) {
      // Even if user's saved path points to wb-bridge, prefer querying sibling `codebuddy`
      // so all 18+ models are surfaced (resolveExecutable auto-switches to codebuddy for non-hy4 models).
      const direct = candidateBinsFor('workbuddy', { excludeWbBridge: true });
      const cbBin = whichSync(direct.names, direct.paths);
      if (!cbBin) {
        return { ok: true, models: ['hy4flash-free'], source: 'wb_bridge_fixed' };
      }
      queryBin = cbBin;
    }
    const qEnv = buildCliEnv(queryBin);
    return new Promise((resolve) => {
      const inv = resolveWinShim(queryBin, ['--help'], qEnv);
      const execOpts = { env: inv.env, timeout: 15000, maxBuffer: 2 * 1024 * 1024, windowsHide: true };
      if (inv.shell) execOpts.shell = true;
      const child = execFn(inv.bin, inv.args, execOpts, (err, stdout, stderr) => {
        const models = parseCodebuddyModels(String(stdout || '') + '\n' + String(stderr || ''));
        if (models.length) {
          resolve({ ok: true, models, source: 'cli_help', resolvedBin: queryBin });
        } else if (err) {
          resolve({ ok: false, error: redactSecrets((stderr || err.message || 'codebuddy_help_failed').slice(0, 180)), models: [] });
        } else {
          resolve({ ok: true, models: ['deepseek-v4.1-flash', 'deepseek-v4-pro', 'hy4flash-free'], source: 'builtin_hint' });
        }
      });
      if (child && child.stdin && typeof child.stdin.end === 'function') {
        try { child.stdin.end(); } catch {}
      }
    });
  }

  if (t === 'claude') {
    return { ok: true, models: ['sonnet', 'opus', 'haiku'], source: 'builtin_hint' };
  }

  if (t === 'codex') {
    return { ok: true, models: ['gpt-5.4', 'gpt-5-codex', 'gpt-5', 'o4-mini', 'o3'], source: 'builtin_hint' };
  }

  return { ok: true, models: [], source: 'none' };
}

module.exports = {
  detectCliAgents,
  resolveExecutable,
  candidateBinsFor,
  whichSync,
  resolveWinShim,
  ensureStrictSchema,
  buildCliArgs,
  buildCliEnv,
  parseAgyModels,
  parseCodebuddyModels,
  listCliModels,
  runCliAgent,
  testCliAgent
};
