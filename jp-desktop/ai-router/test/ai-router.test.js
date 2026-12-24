'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createConfigStore, redactSecrets, sanitizeBaseUrl } = require('../config-store');
const { callHttpProvider, PROBE_PNG_B64 } = require('../provider-client');
const { buildCliArgs, buildCliEnv, ensureStrictSchema, parseAgyModels, parseCodebuddyModels, listCliModels, runCliAgent, candidateBinsFor, resolveWinShim } = require('../cli-agent-client');
const { createAiRouter } = require('../router');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jp-ai-test-'));
}

function makeMockSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.from('ENC:' + Buffer.from(s, 'utf8').toString('base64'), 'utf8'),
    decryptString: (b) => {
      const str = b.toString('utf8');
      if (!str.startsWith('ENC:')) throw new Error('bad cipher');
      return Buffer.from(str.slice(4), 'base64').toString('utf8');
    }
  };
}

test('config-store: presets, custom detection, and OCR locked local', () => {
  const dir = makeTmpDir();
  try {
    const store = createConfigStore({ userDataDir: dir, safeStorage: makeMockSafeStorage(true) });
    assert.equal(store.getConfig().preset, 'local');

    const hybrid = store.applyPreset('hybrid');
    assert.equal(hybrid.preset, 'hybrid');
    assert.equal(hybrid.capabilities.dust.mode, 'hybrid');
    assert.equal(hybrid.capabilities.verifier.enabled, true);

    // Attempt to inject external OCR or plaintext apiKey via setConfig — both must be blocked
    const after = store.setConfig({
      apiKey: 'sk-should-be-ignored-123456',
      capabilities: { ocr: { mode: 'external' }, dust: { strategy: 'grid' } }
    });
    assert.equal(after.preset, 'custom');
    assert.equal(after.capabilities.ocr, undefined);
    assert.equal(after.capabilities.segment, undefined);
    assert.equal(after.capabilities.center.mode, 'fuselage');
    const ctrSet = store.setConfig({ capabilities: { center: { mode: 'bbox' } } });
    assert.equal(ctrSet.capabilities.center.mode, 'bbox');
    assert.throws(() => store.applyPreset('external'));

    // Legacy segment migrates into unified subject capability when subject is absent
    const migDir = makeTmpDir();
    try {
      fs.writeFileSync(path.join(migDir, 'ai-config.json'), JSON.stringify({
        schemaVersion: 2,
        capabilities: { segment: { mode: 'external', providerId: 'deepseek-api' } }
      }));
      const migStore = createConfigStore({ userDataDir: migDir, safeStorage: makeMockSafeStorage(true) });
      const migrated = migStore.getConfig();
      assert.equal(migrated.capabilities.segment, undefined);
      assert.equal(migrated.capabilities.subject.mode, 'external');
      assert.equal(migrated.capabilities.subject.providerId, 'deepseek-api');
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }

    // Built-in default configs cannot be deleted (auto-restored on normalize/save)
    const stripped = store.setConfig({
      providers: [{ id: 'custom_1', name: 'My API', kind: 'http_api', baseUrl: 'https://api.example.com/v1', model: 'm1' }]
    });
    const ids = stripped.providers.map((p) => p.id);
    assert.equal(stripped.providers[0].id, 'api-default');
    assert.equal(stripped.providers[0].name, 'API 1');
    assert.equal(stripped.providers[0].builtIn, true);
    assert.ok(ids.includes('ollama-local'));
    assert.ok(ids.includes('deepseek-api'));
    assert.ok(ids.includes('codex-cli'));
    assert.ok(ids.includes('workbuddy-cli'));
    assert.ok(ids.includes('antigravity-cli'));
    assert.ok(ids.includes('custom_1'));
    assert.equal(stripped.providers.find((p) => p.id === 'ollama-local').builtIn, true);
    assert.equal(stripped.providers.find((p) => p.id === 'deepseek-api').builtIn, true);
    assert.equal(stripped.providers.find((p) => p.id === 'antigravity-cli').builtIn, true);
    assert.equal(stripped.providers.find((p) => p.id === 'custom_1').builtIn, false);
    // Resetting providers via [] restores all built-ins & removes customs while preserving built-in keys
    store.setProviderKey('deepseek-api', 'sk-ds-keep-1234');
    store.setProviderKey('custom_1', 'sk-custom-drop-5678');
    const reset = store.setConfig({ providers: [] });
    assert.equal(reset.providers.some((p) => p.id === 'custom_1'), false);
    assert.equal(reset.providers.some((p) => p.id === 'deepseek-api'), true);
    assert.equal(store.getProviderKey('deepseek-api'), 'sk-ds-keep-1234');
    assert.equal(store.getProviderKey('custom_1'), '');
    const rawDisk = fs.readFileSync(store.configPath, 'utf8');
    assert.equal(rawDisk.includes('sk-should-be-ignored'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config-store: safeStorage encrypts secrets with 0600 and never falls back to plaintext disk', () => {
  const dir1 = makeTmpDir();
  const dir2 = makeTmpDir();
  try {
    const secret = 'sk-test-secret-value-9876';
    const s1 = createConfigStore({ userDataDir: dir1, safeStorage: makeMockSafeStorage(true) });
    const saved = s1.setProviderKey('ollama-local', secret);
    assert.equal(saved.ok, true);
    assert.equal(saved.persisted, true);
    assert.equal(saved.keyHint, '••••9876');

    // Never returned in plaintext from getConfig()
    const cfgJson = JSON.stringify(s1.getConfig());
    assert.equal(cfgJson.includes(secret), false);
    assert.equal(s1.getProviderKey('ollama-local'), secret);

    // Raw encrypted file must not contain plaintext key
    const rawEnc = fs.readFileSync(s1.secretsPath, 'utf8');
    assert.equal(rawEnc.includes(secret), false);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(s1.secretsPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Without OS safeStorage: falls back to AES-256-GCM local encrypted store with 0600 master key (never plaintext)
    const s2 = createConfigStore({ userDataDir: dir2, safeStorage: makeMockSafeStorage(false) });
    const aesSaved = s2.setProviderKey('ollama-local', secret);
    assert.equal(aesSaved.ok, true);
    assert.equal(aesSaved.persisted, true);
    assert.equal(aesSaved.storage, 'local_aes');
    assert.equal(fs.existsSync(s2.secretsPath), true);
    assert.equal(fs.existsSync(s2.masterKeyPath), true);
    const rawAes = fs.readFileSync(s2.secretsPath, 'utf8');
    assert.equal(rawAes.includes(secret), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(s2.secretsPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(s2.masterKeyPath).mode & 0o777, 0o600);
    }
    // Reloading from disk recovers the encrypted key seamlessly
    const s2Reload = createConfigStore({ userDataDir: dir2, safeStorage: makeMockSafeStorage(false) });
    assert.equal(s2Reload.getProviderKey('ollama-local'), secret);
    const metaProv = s2Reload.getConfig().providers.find((p) => p.id === 'ollama-local');
    assert.equal(metaProv.keyStorage, 'local_aes');
    s2Reload.clearAllSecrets();
    assert.equal(fs.existsSync(s2.masterKeyPath), false);

    s1.clearAllSecrets();
    assert.equal(fs.existsSync(s1.secretsPath), false);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('sanitizeBaseUrl strips query/credentials & redactSecrets masks keys and home paths', () => {
  assert.equal(sanitizeBaseUrl('https://user:pass@api.example.com/v1/?key=secret#frag'), 'https://api.example.com/v1');
  const red = redactSecrets('Bearer sk-1234567890abcdef failed at ' + os.homedir() + '/RAW/IMG.CR3?key=abc', ['sk-1234567890abcdef']);
  assert.equal(red.includes('sk-1234567890abcdef'), false);
  assert.equal(red.includes('key=abc'), false);
  assert.equal(red.includes(os.homedir()), false);
});

test('provider-client: sends auth header (never URL query), blocks redirect, parses JSON', async () => {
  let seen = null;
  const mockFetch = async (url, init) => {
    seen = { url, init };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"ok":true,"tiles":[]}' } }] })
    };
  };
  const res = await callHttpProvider({
    protocol: 'openai_compat',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4.1',
    timeoutMs: 10000
  }, 'sk-live-abc123456789', { prompt: 'hi', images: [] }, { fetch: mockFetch });

  assert.equal(res.ok, true);
  assert.deepEqual(res.json, { ok: true, tiles: [] });
  assert.equal(seen.url.includes('sk-live'), false);
  assert.equal(seen.init.redirect, 'error');
  assert.equal(seen.init.headers.authorization, 'Bearer sk-live-abc123456789');

  // PROBE_PNG_B64 must be a complete, valid PNG ending in IEND with matching CRCs
  const png = Buffer.from(PROBE_PNG_B64, 'base64');
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const types = [];
  let off = 8;
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('ascii');
    types.push(type);
    off += 12 + len;
  }
  assert.equal(off, png.length);
  assert.equal(types[0], 'IHDR');
  assert.equal(types.includes('IDAT'), true);
  assert.equal(types[types.length - 1], 'IEND');
});

test('cli-agent-client: enforces read-only sandbox, deletes temp dir, detects wb-bridge exit 4', async () => {
  let capturedCwd = '';
  let capturedArgs = null;
  const mockExec = (bin, args, opts, cb) => {
    capturedCwd = opts.cwd;
    capturedArgs = args;
    assert.equal(fs.existsSync(capturedCwd), true);
    cb(null, JSON.stringify({ structured_output: { ok: true, vision: true } }), '');
  };
  const res = await runCliAgent({
    agentType: 'codex',
    executablePath: process.execPath, // exists locally so resolveExecutable passes
    model: 'o4-mini',
    timeoutMs: 15000
  }, {
    prompt: 'check',
    images: [{ label: 'T1', mime: 'image/png', buffer: Buffer.from([1, 2, 3]) }],
    jsonSchema: { type: 'object' }
  }, { execFile: mockExec });

  assert.equal(res.ok, true);
  assert.deepEqual(res.json, { ok: true, vision: true });
  assert.equal(capturedArgs.includes('--sandbox'), true);
  assert.equal(capturedArgs.includes('read-only'), true);
  assert.equal(capturedArgs.includes('-o'), true);
  assert.equal(fs.existsSync(capturedCwd), false); // cleaned up!

  // Codex strict schema recursively adds additionalProperties:false + required
  const strict = ensureStrictSchema({
    type: 'object',
    properties: { ok: { type: 'boolean' }, meta: { type: 'object', properties: { note: { type: 'string' } } } }
  });
  assert.equal(strict.additionalProperties, false);
  assert.deepEqual(strict.required, ['ok', 'meta']);
  assert.equal(strict.properties.meta.additionalProperties, false);
  assert.deepEqual(strict.properties.meta.required, ['note']);

  const wbArgs = buildCliArgs({ agentType: 'workbuddy', _resolvedBin: '/usr/local/bin/wb-bridge' }, 'hi', ['/tmp/a.png'], '');
  assert.equal(wbArgs.includes('--tools'), true);
  assert.equal(wbArgs.includes('Read,ViewImage'), true);

  const cbArgs = buildCliArgs({ agentType: 'workbuddy', model: 'deepseek-v4.1-flash', _resolvedBin: '/Users/u/.local/bin/codebuddy' }, 'hi', ['/tmp/a.png'], '/tmp/schema.json');
  assert.equal(cbArgs[0], '-p');
  assert.equal(cbArgs[1].includes('a.png'), true);
  assert.equal(cbArgs.includes('--allowedTools'), true);
  assert.equal(cbArgs.includes('Read,ViewImage'), true);
  assert.equal(cbArgs.includes('--model'), true);
  assert.equal(cbArgs.includes('deepseek-v4.1-flash'), true);
  assert.equal(cbArgs.includes('--json-schema'), false);

  const cbArrRes = await runCliAgent({
    agentType: 'workbuddy',
    executablePath: process.execPath,
    model: 'deepseek-v4.1-flash',
    timeoutMs: 15000
  }, { prompt: 'check', images: [] }, {
    execFile: (bin, args, opts, cb) => cb(null, JSON.stringify([{ type: 'system' }, { type: 'result', structured_output: { ok: true, vision: true } }]), '')
  });
  assert.equal(cbArrRes.ok, true);
  assert.deepEqual(cbArrRes.json, { ok: true, vision: true });

  const agyArgs = buildCliArgs({ agentType: 'antigravity', model: 'gemini-4-hydrogen-low', timeoutMs: 90000, _resolvedBin: '/Users/u/.local/bin/agy' }, 'check', ['/tmp/a.png'], '');
  assert.equal(agyArgs[0], '-p');
  assert.equal(agyArgs.includes('--output-format'), true);
  assert.equal(agyArgs.includes('json'), true);
  assert.equal(agyArgs.includes('--sandbox'), true);
  assert.equal(agyArgs.includes('--disable-slash-commands'), true);
  assert.equal(agyArgs.includes('--print-timeout'), true);
  assert.equal(agyArgs.includes('90s'), true);
  assert.equal(agyArgs.includes('--effort'), true);
  assert.equal(agyArgs.includes('low'), true);
  assert.equal(agyArgs.includes('--model'), true);
  assert.equal(agyArgs.includes('gemini-4-hydrogen-low'), true);

  const agyRes = await runCliAgent({
    agentType: 'antigravity',
    executablePath: process.execPath,
    timeoutMs: 15000
  }, { prompt: 'check', images: [] }, {
    execFile: (bin, args, opts, cb) => cb(null, JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: '```json\n{"ok":true,"vision":true}\n```' }), '')
  });
  assert.equal(agyRes.ok, true);
  assert.deepEqual(agyRes.json, { ok: true, vision: true });

  // CLI model parsers & listCliModels
  assert.deepEqual(
    parseAgyModels('Fetching available models...\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\ngemini-4-neon-high\tGemini Neon (High)\n'),
    ['gemini-4-hydrogen-low', 'gemini-4-neon-high']
  );
  assert.deepEqual(
    parseCodebuddyModels('  --model <model>  Currently supported: (hy4flash-free, deepseek-v4.1-flash, glm-5.4)'),
    ['hy4flash-free', 'deepseek-v4.1-flash', 'glm-5.4']
  );
  const claudeList = await listCliModels({ agentType: 'claude' });
  assert.equal(claudeList.ok, true);
  assert.equal(claudeList.models.includes('sonnet'), true);

  // candidateBinsFor prioritizes binary name over directory (codebuddy anywhere > wb-bridge in first dir; .exe > .cmd on Win)
  const macCands = candidateBinsFor('workbuddy', { platform: 'darwin', extraDirs: ['/first/bin', '/second/bin'] });
  assert.equal(macCands.paths[0], path.join('/first/bin', 'codebuddy'));
  assert.equal(macCands.paths[1], path.join('/second/bin', 'codebuddy'));
  assert.equal(macCands.paths[2], path.join('/first/bin', 'wb-bridge'));
  const winCands = candidateBinsFor('workbuddy', { platform: 'win32', extraDirs: ['C:\\npm'] });
  assert.equal(winCands.names[0], 'codebuddy.exe');
  assert.equal(winCands.names[1], 'codebuddy.cmd');

  // resolveWinShim unwraps npm .cmd shims to invoke the underlying .js script directly (avoids Node 22 EINVAL & cmd.exe escaping bugs)
  const shimDir = makeTmpDir();
  try {
    const jsDir = path.join(shimDir, 'node_modules', 'demo');
    fs.mkdirSync(jsDir, { recursive: true });
    const jsPath = path.join(jsDir, 'cli.js');
    fs.writeFileSync(jsPath, 'console.log("ok");');
    const cmdPath = path.join(shimDir, 'demo.cmd');
    fs.writeFileSync(cmdPath, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\demo\\cli.js" %*\r\n');
    const inv = resolveWinShim(cmdPath, ['-p', 'hello'], { PATH: '' }, { platform: 'win32' });
    assert.equal(inv.shell, false);
    assert.equal(inv.args[0], jsPath);
    assert.equal(inv.args[1], '-p');
    assert.equal(inv.args[2], 'hello');
  } finally {
    fs.rmSync(shimDir, { recursive: true, force: true });
  }

  // GUI-launched Electron env lacks /usr/local/bin & ~/.nvm; buildCliEnv must enrich PATH
  const cliEnv = buildCliEnv('/Users/u/bin/wb-bridge');
  assert.equal(typeof cliEnv.PATH, 'string');
  assert.equal(cliEnv.PATH.includes('/Users/u/bin'), true);
  if (process.platform !== 'win32') {
    assert.equal(cliEnv.PATH.includes('/usr/local/bin'), true);
    assert.equal(cliEnv.PATH.includes('/opt/homebrew/bin'), true);
  }

  const dir = makeTmpDir();
  try {
    const router = createAiRouter({ userDataDir: dir, safeStorage: makeMockSafeStorage(true) });
    assert.equal(router.resolveCapabilityBackend('ocr').mode, 'local');
    assert.equal(router.resolveCapabilityBackend('ocr').provider, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
