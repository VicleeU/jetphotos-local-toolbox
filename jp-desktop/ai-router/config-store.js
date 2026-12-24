'use strict';

/**
 * ai-router · config-store.js
 *
 * Strictly local-only configuration & secret storage:
 *   - Non-sensitive settings: <userData>/ai-config.json (0600)
 *   - Secrets (API keys):     <userData>/ai-secrets.bin encrypted via OS keychain / DPAPI (0600)
 *   - NO plaintext secret fallback to disk: if safeStorage is unavailable, keys stay in memory only.
 *   - getConfig() NEVER returns plaintext API keys — only { hasKey, keyHint }.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PRESETS, detectPreset } = require('./capability-registry');

const CONFIG_SCHEMA_VERSION = 2;

const ALLOWED_DUST_MODES = ['local', 'hybrid', 'external', 'dual_fuse'];
const ALLOWED_SEG_MODES = ['local_ai', 'heuristic', 'hybrid', 'external'];
const ALLOWED_SUBJ_MODES = ['local', 'hybrid', 'sam_hybrid', 'external'];
const ALLOWED_CENTER_MODES = ['fuselage', 'bbox'];
const ALLOWED_HOR_MODES = ['local', 'external'];
const ALLOWED_VER_MODES = ['math_only', 'math_then_vlm', 'all_vlm'];
const ALLOWED_STRATEGIES = ['focus_crop', 'sky_adaptive', 'grid', 'sliding', 'full'];
const ALLOWED_DELIVERY = ['multi_image', 'contact_sheet'];
const ALLOWED_INPUT_VIEWS = ['dual_orig_eq', 'eq_only'];
const ALLOWED_MERGE = ['nms_distance', 'iou', 'weighted'];
const ALLOWED_SENS = ['low', 'std', 'high'];
const ALLOWED_KINDS = ['http_api', 'cli_agent'];
const ALLOWED_PROTOCOLS = ['openai_compat', 'gemini'];
const ALLOWED_AGENT_TYPES = ['codex', 'workbuddy', 'antigravity', 'claude', 'custom'];
const ALLOWED_IMAGE_PASS = ['native_flag', 'sandbox_read', 'stream_json'];

const BUILTIN_PROVIDER_IDS = Object.freeze(['api-default', 'deepseek-api', 'ollama-local', 'codex-cli', 'workbuddy-cli', 'antigravity-cli', 'claude-cli']);

function defaultProviders() {
  return [
    {
      id: 'api-default',
      name: 'API 1',
      kind: 'http_api',
      protocol: 'openai_compat',
      baseUrl: '',
      model: '',
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 60000,
      maxConcurrency: 2
    },
    {
      id: 'deepseek-api',
      name: 'DeepSeek 官方',
      kind: 'http_api',
      protocol: 'openai_compat',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 60000,
      maxConcurrency: 2
    },
    {
      id: 'ollama-local',
      name: 'Ollama',
      kind: 'http_api',
      protocol: 'openai_compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5-vl:7b',
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 45000,
      maxConcurrency: 2
    },
    {
      id: 'codex-cli',
      name: 'Codex CLI',
      kind: 'cli_agent',
      agentType: 'codex',
      executablePath: '',
      model: '',
      imagePassMode: 'native_flag',
      readOnlySandbox: true,
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 240000,
      maxConcurrency: 1
    },
    {
      id: 'workbuddy-cli',
      name: 'WorkBuddy CLI',
      kind: 'cli_agent',
      agentType: 'workbuddy',
      executablePath: '',
      model: 'deepseek-v4.1-flash',
      imagePassMode: 'sandbox_read',
      readOnlySandbox: true,
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 240000,
      maxConcurrency: 1
    },
    {
      id: 'antigravity-cli',
      name: 'Antigravity CLI',
      kind: 'cli_agent',
      agentType: 'antigravity',
      executablePath: '',
      model: 'gemini-4-hydrogen-low',
      imagePassMode: 'sandbox_read',
      readOnlySandbox: true,
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 240000,
      maxConcurrency: 1
    },
    {
      id: 'claude-cli',
      name: 'Claude Code',
      kind: 'cli_agent',
      agentType: 'claude',
      executablePath: '',
      model: 'sonnet',
      imagePassMode: 'sandbox_read',
      readOnlySandbox: true,
      builtIn: true,
      hasKey: false,
      keyHint: '',
      timeoutMs: 240000,
      maxConcurrency: 1
    }
  ];
}

function defaultConfig() {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    preset: 'local',
    fallbackToLocal: true,
    training: {
      captureExternalAi: false,
      stripMetadata: true
    },
    providers: defaultProviders(),
    capabilities: {
      dust: {
        mode: 'local',
        providerId: '',
        sensitivity: 'std',
        targets: {
          dust: true,
          foreignSpeck: true,
          maxSpeckShortEdgePct: 2.5
        },
        strategy: 'focus_crop',
        deliveryMode: 'multi_image',
        inputView: 'dual_orig_eq',
        tiling: {
          gridRows: 3,
          gridCols: 3,
          windowPx: 640,
          overlapPct: 20,
          minSkyRatio: 0.15,
          refineEdgeTiles: true,
          focusCropPx: 384,
          focusMaxSpots: 20,
          contactSheetMaxTiles: 4,
          contactSheetDualSplit: true,
          mergeMethod: 'nms_distance',
          mergeRadiusFactor: 1.15
        }
      },
      subject: { mode: 'local', providerId: '' },
      center: { mode: 'fuselage' },
      horizon: { mode: 'local', providerId: '' },
      verifier: {
        enabled: false,
        mode: 'math_only',
        providerId: '',
        maxRounds: 1,
        reexportLrFinal: false
      }
    }
  };
}

function clamp(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n < lo ? lo : (n > hi ? hi : n);
}

function pickEnum(val, list, fallback) {
  return list.indexOf(val) >= 0 ? val : fallback;
}

function safeId(raw) {
  return String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
}

function maskKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return '••••' + s.slice(-4);
}

/**
 * Redact bearer tokens, API keys, query keys and user home absolute paths
 * from any string destined for logs, diagnostics, or renderer error banners.
 */
function redactSecrets(text, knownSecrets) {
  let out = String(text == null ? '' : text);
  if (Array.isArray(knownSecrets)) {
    for (const s of knownSecrets) {
      if (s && s.length >= 6) {
        out = out.split(s).join('[REDACTED]');
      }
    }
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|api_key|apiKey|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/((?:x-api-key|x-goog-api-key|authorization)\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_\-]{12,}/g, 'sk-[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_\-]{20,}/g, 'AIza[REDACTED]');
  const home = os.homedir();
  if (home && home.length > 3) {
    out = out.split(home).join('~');
    const winHome = home.replace(/\//g, '\\');
    if (winHome !== home) out = out.split(winHome).join('~');
  }
  return out;
}

function sanitizeBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    // Strip embedded credentials / query strings (API keys must NEVER live in URLs).
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function normalizeProvider(raw, secretMeta) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const id = safeId(p.id) || ('prov_' + Date.now().toString(36));
  const kind = pickEnum(p.kind, ALLOWED_KINDS, 'http_api');
  const name = String(p.name || id).trim().slice(0, 48);
  const meta = (secretMeta && secretMeta[id]) || null;
  const builtIn = BUILTIN_PROVIDER_IDS.indexOf(id) >= 0;
  if (kind === 'cli_agent') {
    const agentType = pickEnum(p.agentType, ALLOWED_AGENT_TYPES, 'codex');
    return {
      id,
      name,
      kind: 'cli_agent',
      agentType,
      executablePath: String(p.executablePath || '').trim().slice(0, 512),
      model: String(p.model || '').trim().slice(0, 128),
      imagePassMode: pickEnum(p.imagePassMode, ALLOWED_IMAGE_PASS, agentType === 'codex' ? 'native_flag' : 'sandbox_read'),
      readOnlySandbox: true, // Always locked read-only for safety
      builtIn,
      hasKey: false,
      keyHint: '',
      timeoutMs: Math.round(clamp(p.timeoutMs, 10000, 600000, 240000)),
      maxConcurrency: 1 // CLI agents always run sequentially to avoid thrashing cold starts
    };
  }
  return {
    id,
    name,
    kind: 'http_api',
    protocol: pickEnum(p.protocol, ALLOWED_PROTOCOLS, 'openai_compat'),
    baseUrl: sanitizeBaseUrl(p.baseUrl || ''),
    model: String(p.model || '').trim().slice(0, 128),
    builtIn,
    hasKey: !!(meta && meta.hasKey),
    keyHint: (meta && meta.keyHint) || '',
    keyStorage: (meta && meta.keyStorage) || '',
    timeoutMs: Math.round(clamp(p.timeoutMs, 5000, 180000, 45000)),
    maxConcurrency: Math.round(clamp(p.maxConcurrency, 1, 6, 3))
  };
}

function normalizeConfig(input, secretMeta) {
  const base = defaultConfig();
  const src = input && typeof input === 'object' ? input : {};
  const out = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    preset: 'local',
    fallbackToLocal: src.fallbackToLocal !== false,
    training: {
      captureExternalAi: !!(src.training && src.training.captureExternalAi),
      stripMetadata: !(src.training && src.training.stripMetadata === false)
    },
    providers: [],
    capabilities: {
      subject: Object.assign({}, base.capabilities.subject),
      center: Object.assign({}, base.capabilities.center),
      dust: Object.assign({}, base.capabilities.dust),
      horizon: Object.assign({}, base.capabilities.horizon),
      verifier: Object.assign({}, base.capabilities.verifier)
    }
  };

  const provs = Array.isArray(src.providers) && src.providers.length ? src.providers : base.providers;
  const byId = new Map();
  const customList = [];
  for (const item of provs) {
    const np = normalizeProvider(item, secretMeta);
    if (byId.has(np.id)) continue;
    byId.set(np.id, np);
    if (!np.builtIn) customList.push(np);
  }
  // Always keep every built-in default provider (auto-restored if missing, never deletable)
  const builtins = defaultProviders().map((def) => {
    return byId.has(def.id) ? byId.get(def.id) : normalizeProvider(def, secretMeta);
  });
  out.providers = builtins.concat(customList);
  const seen = new Set(out.providers.map((p) => p.id));

  const sc = src.capabilities && typeof src.capabilities === 'object' ? src.capabilities : {};
  const sd = sc.dust && typeof sc.dust === 'object' ? sc.dust : {};
  const st = sd.tiling && typeof sd.tiling === 'object' ? sd.tiling : {};
  const stg = sd.targets && typeof sd.targets === 'object' ? sd.targets : {};

  out.capabilities.dust = {
    mode: pickEnum(sd.mode, ALLOWED_DUST_MODES, 'local'),
    providerId: seen.has(safeId(sd.providerId)) ? safeId(sd.providerId) : '',
    sensitivity: pickEnum(sd.sensitivity, ALLOWED_SENS, 'std'),
    targets: {
      dust: stg.dust !== false,
      foreignSpeck: stg.foreignSpeck !== false,
      maxSpeckShortEdgePct: Math.round(clamp(stg.maxSpeckShortEdgePct, 0.5, 8, 2.5) * 10) / 10
    },
    strategy: pickEnum(sd.strategy, ALLOWED_STRATEGIES, 'focus_crop'),
    deliveryMode: pickEnum(sd.deliveryMode, ALLOWED_DELIVERY, 'multi_image'),
    inputView: pickEnum(sd.inputView, ALLOWED_INPUT_VIEWS, 'dual_orig_eq'),
    tiling: {
      gridRows: Math.round(clamp(st.gridRows, 1, 4, 3)),
      gridCols: Math.round(clamp(st.gridCols, 1, 4, 3)),
      windowPx: Math.round(clamp(st.windowPx, 384, 1024, 640)),
      overlapPct: Math.round(clamp(st.overlapPct, 0, 40, 20)),
      minSkyRatio: Math.round(clamp(st.minSkyRatio, 0.05, 0.6, 0.15) * 100) / 100,
      refineEdgeTiles: st.refineEdgeTiles !== false,
      focusCropPx: Math.round(clamp(st.focusCropPx, 192, 640, 384)),
      focusMaxSpots: Math.round(clamp(st.focusMaxSpots, 5, 40, 20)),
      contactSheetMaxTiles: Math.round(clamp(st.contactSheetMaxTiles, 2, 4, 4)),
      contactSheetDualSplit: st.contactSheetDualSplit !== false,
      mergeMethod: pickEnum(st.mergeMethod, ALLOWED_MERGE, 'nms_distance'),
      mergeRadiusFactor: Math.round(clamp(st.mergeRadiusFactor, 0.6, 2.5, 1.15) * 100) / 100
    }
  };

  // Migrate legacy capabilities.segment into unified capabilities.subject when absent
  const sSeg = sc.segment && typeof sc.segment === 'object' ? sc.segment : null;
  const sSubj = sc.subject && typeof sc.subject === 'object' ? sc.subject : {};
  let subjMode = sSubj.mode;
  let subjProv = sSubj.providerId;
  if (!subjMode && sSeg) {
    if (sSeg.mode === 'hybrid' || sSeg.mode === 'external') subjMode = sSeg.mode;
    if (!subjProv && sSeg.providerId) subjProv = sSeg.providerId;
  }
  out.capabilities.subject = {
    mode: pickEnum(subjMode, ALLOWED_SUBJ_MODES, 'local'),
    providerId: seen.has(safeId(subjProv)) ? safeId(subjProv) : ''
  };

  const sCtr = sc.center && typeof sc.center === 'object' ? sc.center : {};
  out.capabilities.center = {
    mode: pickEnum(sCtr.mode, ALLOWED_CENTER_MODES, 'fuselage')
  };

  const sHor = sc.horizon && typeof sc.horizon === 'object' ? sc.horizon : {};
  out.capabilities.horizon = {
    mode: pickEnum(sHor.mode, ALLOWED_HOR_MODES, 'local'),
    providerId: seen.has(safeId(sHor.providerId)) ? safeId(sHor.providerId) : ''
  };

  const sVer = sc.verifier && typeof sc.verifier === 'object' ? sc.verifier : {};
  out.capabilities.verifier = {
    enabled: !!sVer.enabled,
    mode: pickEnum(sVer.mode, ALLOWED_VER_MODES, 'math_only'),
    providerId: seen.has(safeId(sVer.providerId)) ? safeId(sVer.providerId) : '',
    maxRounds: Math.round(clamp(sVer.maxRounds, 1, 3, 1)),
    reexportLrFinal: !!sVer.reexportLrFinal
  };

  // Explicit invariant: OCR is NEVER routed externally.
  out.preset = detectPreset(out.capabilities);
  return out;
}

function writeFilePrivate(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

/**
 * Create a local-only config & encrypted secret store bound to `userDataDir`.
 * @param {object} opts
 * @param {string} opts.userDataDir
 * @param {object} [opts.safeStorage] Electron safeStorage (optional; if absent/unavailable, secrets stay in memory only)
 */
function createConfigStore(opts) {
  const o = opts || {};
  const userDataDir = String(o.userDataDir || '');
  if (!userDataDir) throw new Error('config-store: userDataDir required');
  const configPath = path.join(userDataDir, 'ai-config.json');
  const secretsPath = path.join(userDataDir, 'ai-secrets.bin');
  const masterKeyPath = path.join(userDataDir, 'ai-master.key');
  const safeStorage = o.safeStorage || null;

  // In-memory map of secrets when both safeStorage and local AES file persistence fail.
  const memorySecrets = new Map();
  let encCache = null; // { [providerId]: { scheme?, cipherB64, ivB64?, tagB64?, keyHint } }

  function canEncrypt() {
    try {
      return !!(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function loadOrCreateMasterKey() {
    try {
      if (fs.existsSync(masterKeyPath)) {
        const buf = Buffer.from(fs.readFileSync(masterKeyPath, 'utf8').trim(), 'base64');
        if (buf.length === 32) return buf;
      }
      const key = crypto.randomBytes(32);
      writeFilePrivate(masterKeyPath, key.toString('base64'));
      return key;
    } catch {
      return null;
    }
  }

  function encryptLocalAes(plaintext) {
    const mk = loadOrCreateMasterKey();
    if (!mk) return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', mk, iv);
    const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      scheme: 'aes-256-gcm',
      ivB64: iv.toString('base64'),
      tagB64: tag.toString('base64'),
      cipherB64: enc.toString('base64')
    };
  }

  function decryptLocalAes(entry) {
    if (!entry || !entry.ivB64 || !entry.tagB64 || !entry.cipherB64) return '';
    try {
      if (!fs.existsSync(masterKeyPath)) return '';
      const mk = Buffer.from(fs.readFileSync(masterKeyPath, 'utf8').trim(), 'base64');
      if (mk.length !== 32) return '';
      const decipher = crypto.createDecipheriv('aes-256-gcm', mk, Buffer.from(entry.ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(entry.tagB64, 'base64'));
      const dec = Buffer.concat([decipher.update(Buffer.from(entry.cipherB64, 'base64')), decipher.final()]);
      return dec.toString('utf8');
    } catch {
      return '';
    }
  }

  function loadSecretMap() {
    if (encCache) return encCache;
    encCache = {};
    try {
      if (fs.existsSync(secretsPath)) {
        const raw = fs.readFileSync(secretsPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          encCache = parsed.entries;
        }
      }
    } catch {
      encCache = {};
    }
    return encCache;
  }

  function persistSecretMap() {
    const entries = loadSecretMap();
    const payload = JSON.stringify({ schemaVersion: 1, entries });
    writeFilePrivate(secretsPath, payload);
  }

  function getSecretMeta() {
    const out = {};
    const enc = loadSecretMap();
    for (const id of Object.keys(enc)) {
      if (enc[id] && enc[id].cipherB64) {
        const keyStorage = enc[id].scheme === 'aes-256-gcm' ? 'local_aes' : 'safeStorage';
        out[id] = { hasKey: true, keyHint: String(enc[id].keyHint || '••••'), keyStorage };
      }
    }
    for (const [id, val] of memorySecrets.entries()) {
      if (val) out[id] = { hasKey: true, keyHint: maskKey(val), keyStorage: 'memory_only' };
    }
    return out;
  }

  function readRawConfig() {
    try {
      if (fs.existsSync(configPath)) {
        return JSON.parse(fs.readFileSync(configPath, 'utf8'));
      }
    } catch {}
    return null;
  }

  function getConfig() {
    return normalizeConfig(readRawConfig(), getSecretMeta());
  }

  function saveConfig(next) {
    const clean = normalizeConfig(next, getSecretMeta());
    // Strip transient display flags if any? Keep hasKey/keyHint synced for convenience?
    // Better: persist without any plaintext keys; normalizeConfig never includes plaintext keys.
    const toWrite = JSON.parse(JSON.stringify(clean));
    if (Array.isArray(toWrite.providers)) {
      toWrite.providers = toWrite.providers.map((p) => {
        const copy = Object.assign({}, p);
        delete copy.apiKey;
        delete copy.hasKey;
        delete copy.keyHint;
        delete copy.keyStorage;
        return copy;
      });
    }
    writeFilePrivate(configPath, JSON.stringify(toWrite, null, 2));
    return clean;
  }

  function deepMerge(target, patch) {
    const out = Object.assign({}, target);
    for (const k of Object.keys(patch || {})) {
      if (k === 'apiKey' || k === 'ocr') continue; // API keys only via setProviderKey; ocr locked local
      const pv = patch[k];
      if (pv && typeof pv === 'object' && !Array.isArray(pv) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
        out[k] = deepMerge(target[k], pv);
      } else {
        out[k] = pv;
      }
    }
    return out;
  }

  function setConfig(patch) {
    const cur = getConfig();
    const p = patch && typeof patch === 'object' ? patch : {};
    const merged = deepMerge(cur, p);
    // Clean up secrets for any removed providers
    if (Array.isArray(p.providers)) {
      const keepIds = new Set(merged.providers.map((x) => safeId(x.id)).filter(Boolean));
      for (const bid of BUILTIN_PROVIDER_IDS) keepIds.add(bid);
      const enc = loadSecretMap();
      let changed = false;
      for (const id of Object.keys(enc)) {
        if (!keepIds.has(id)) { delete enc[id]; changed = true; }
      }
      for (const id of Array.from(memorySecrets.keys())) {
        if (!keepIds.has(id)) memorySecrets.delete(id);
      }
      if (changed) { try { persistSecretMap(); } catch {} }
    }
    return saveConfig(merged);
  }

  function applyPreset(presetId) {
    const preset = PRESETS[presetId];
    if (!preset) throw new Error('unknown preset: ' + presetId);
    const cur = getConfig();
    const next = deepMerge(cur, { capabilities: preset.apply });
    return saveConfig(next);
  }

  function setProviderKey(providerId, apiKey) {
    const id = safeId(providerId);
    if (!id) throw new Error('invalid providerId');
    const key = String(apiKey || '').trim();
    if (!key) return deleteProviderKey(id);
    if (canEncrypt()) {
      try {
        const cipher = safeStorage.encryptString(key);
        const enc = loadSecretMap();
        enc[id] = { scheme: 'safeStorage', cipherB64: cipher.toString('base64'), keyHint: maskKey(key), updatedAt: new Date().toISOString() };
        persistSecretMap();
        memorySecrets.delete(id);
        return { ok: true, persisted: true, keyHint: enc[id].keyHint, storage: 'safeStorage' };
      } catch {}
    }
    // Fallback: AES-256-GCM encrypted local store with 0600 master key (never plaintext on disk)
    const aes = encryptLocalAes(key);
    if (aes) {
      try {
        const enc = loadSecretMap();
        enc[id] = Object.assign({}, aes, { keyHint: maskKey(key), updatedAt: new Date().toISOString() });
        persistSecretMap();
        memorySecrets.delete(id);
        return { ok: true, persisted: true, keyHint: enc[id].keyHint, storage: 'local_aes' };
      } catch {}
    }
    // Last resort if disk is unwritable: memory only
    memorySecrets.set(id, key);
    return { ok: true, persisted: false, keyHint: maskKey(key), storage: 'memory_only' };
  }

  function getProviderKey(providerId) {
    const id = safeId(providerId);
    if (!id) return '';
    if (memorySecrets.has(id)) return memorySecrets.get(id) || '';
    const enc = loadSecretMap();
    const entry = enc[id];
    if (!entry || !entry.cipherB64) return '';
    if (entry.scheme === 'aes-256-gcm') {
      return decryptLocalAes(entry);
    }
    if (!canEncrypt()) return '';
    try {
      return safeStorage.decryptString(Buffer.from(entry.cipherB64, 'base64'));
    } catch {
      return '';
    }
  }

  function deleteProviderKey(providerId) {
    const id = safeId(providerId);
    if (!id) return { ok: true };
    memorySecrets.delete(id);
    const enc = loadSecretMap();
    if (enc[id]) {
      delete enc[id];
      try { persistSecretMap(); } catch {}
    }
    return { ok: true };
  }

  function clearAllSecrets() {
    memorySecrets.clear();
    encCache = {};
    try {
      if (fs.existsSync(secretsPath)) fs.unlinkSync(secretsPath);
    } catch {}
    try {
      if (fs.existsSync(masterKeyPath)) fs.unlinkSync(masterKeyPath);
    } catch {}
    return { ok: true };
  }

  function listKnownSecrets() {
    const out = [];
    for (const v of memorySecrets.values()) if (v) out.push(v);
    const enc = loadSecretMap();
    for (const id of Object.keys(enc)) {
      const k = getProviderKey(id);
      if (k) out.push(k);
    }
    return out;
  }

  return {
    configPath,
    secretsPath,
    masterKeyPath,
    getConfig,
    setConfig,
    applyPreset,
    setProviderKey,
    getProviderKey,
    deleteProviderKey,
    clearAllSecrets,
    listKnownSecrets,
    canEncrypt,
    redact: (text) => redactSecrets(text, listKnownSecrets())
  };
}

module.exports = {
  CONFIG_SCHEMA_VERSION,
  BUILTIN_PROVIDER_IDS,
  defaultConfig,
  normalizeConfig,
  maskKey,
  redactSecrets,
  sanitizeBaseUrl,
  createConfigStore
};
