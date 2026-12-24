'use strict';

/**
 * ai-router · router.js
 * Unified entry point for resolving backends, invoking HTTP API / CLI Agents,
 * handling fallback-to-local, and triggering optional training capture hooks.
 */

const { createConfigStore } = require('./config-store');
const { getRegistrySnapshot } = require('./capability-registry');
const providerClient = require('./provider-client');
const cliAgentClient = require('./cli-agent-client');

function createAiRouter(opts) {
  const o = opts || {};
  const store = createConfigStore({ userDataDir: o.userDataDir, safeStorage: o.safeStorage });
  const captureHook = typeof o.onExternalResult === 'function' ? o.onExternalResult : null;

  function findProvider(providerId) {
    const cfg = store.getConfig();
    if (!providerId) return null;
    return cfg.providers.find((p) => p.id === providerId) || null;
  }

  function resolveCapabilityBackend(capId) {
    const cfg = store.getConfig();
    if (capId === 'ocr') return { mode: 'local', provider: null, fallbackToLocal: true, config: cfg };
    const cap = cfg.capabilities[capId] || { mode: 'local', providerId: '' };
    const isLocalMode = (capId === 'segment' && (cap.mode === 'local_ai' || cap.mode === 'heuristic')) ||
      (capId === 'verifier' && (!cap.enabled || cap.mode === 'math_only')) ||
      (cap.mode === 'local');
    if (isLocalMode) {
      return { mode: cap.mode, provider: null, fallbackToLocal: cfg.fallbackToLocal, config: cfg };
    }
    const provider = findProvider(cap.providerId) || cfg.providers.find((p) => p.kind === 'http_api' && p.baseUrl && p.model) || cfg.providers[0] || null;
    return { mode: cap.mode, provider, fallbackToLocal: cfg.fallbackToLocal, config: cfg };
  }

  async function invokeBackend(provider, req, callOpts) {
    if (!provider) return { ok: false, error: 'no_provider_configured' };
    if (provider.kind === 'cli_agent') {
      return cliAgentClient.runCliAgent(provider, req, callOpts);
    }
    const apiKey = store.getProviderKey(provider.id);
    return providerClient.callHttpProvider(provider, apiKey, req, callOpts);
  }

  async function invokeForCapability(capId, req, metaForCapture, callOpts) {
    const resolved = resolveCapabilityBackend(capId);
    if (!resolved.provider) {
      return { ok: false, error: 'local_only_or_unconfigured', fallback: true };
    }
    const res = await invokeBackend(resolved.provider, req, callOpts);
    if (res.ok && captureHook && resolved.config.training && resolved.config.training.captureExternalAi && metaForCapture) {
      try {
        captureHook({
          task: capId,
          provider: { kind: resolved.provider.kind, id: resolved.provider.id, model: resolved.provider.model || resolved.provider.agentType || '' },
          result: res,
          meta: metaForCapture
        });
      } catch {}
    }
    return Object.assign({}, res, {
      providerId: resolved.provider.id,
      providerKind: resolved.provider.kind,
      fallbackAllowed: resolved.fallbackToLocal
    });
  }

  async function testProvider(providerId, callOpts) {
    const p = findProvider(providerId);
    if (!p) return { ok: false, error: 'provider_not_found' };
    if (p.kind === 'cli_agent') return cliAgentClient.testCliAgent(p, callOpts);
    const key = store.getProviderKey(p.id);
    return providerClient.testHttpProvider(p, key, callOpts);
  }

  async function listProviderModels(providerId, callOpts) {
    const p = findProvider(providerId);
    if (!p) return { ok: false, error: 'provider_not_found', models: [] };
    if (p.kind === 'cli_agent') return cliAgentClient.listCliModels(p, callOpts);
    const key = store.getProviderKey(p.id);
    return providerClient.listModels(p, key, callOpts);
  }

  return {
    store,
    getRegistry: getRegistrySnapshot,
    getConfig: () => store.getConfig(),
    setConfig: (patch) => store.setConfig(patch),
    applyPreset: (id) => store.applyPreset(id),
    setProviderKey: (id, key) => store.setProviderKey(id, key),
    deleteProviderKey: (id) => store.deleteProviderKey(id),
    clearAllSecrets: () => store.clearAllSecrets(),
    detectCliAgents: () => cliAgentClient.detectCliAgents(),
    resolveCapabilityBackend,
    invokeBackend,
    invokeForCapability,
    testProvider,
    listProviderModels
  };
}

module.exports = { createAiRouter };
