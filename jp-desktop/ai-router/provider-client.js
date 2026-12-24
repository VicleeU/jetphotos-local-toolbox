'use strict';

/**
 * ai-router · provider-client.js
 *
 * HTTP API adapter supporting:
 *   - openai_compat (OpenAI, Qwen-VL, SiliconFlow, Ollama, LM Studio, ...)
 *   - gemini        (Google Gemini native generateContent)
 *
 * Security invariants:
 *   - API keys are ONLY placed in HTTP headers, NEVER in URL query strings.
 *   - Redirects are blocked (`redirect: 'error'`) so auth headers cannot leak cross-origin.
 *   - Errors are redacted before returning.
 */

const { redactSecrets, sanitizeBaseUrl } = require('./config-store');

function parseJsonFromText(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch {}
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) {
    try { return JSON.parse(fence[1].trim()); } catch {}
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(s.slice(first, last + 1)); } catch {}
  }
  return null;
}

function makeAbortSignal(timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), Math.max(3000, timeoutMs || 45000));
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}

function buildHeaders(provider, apiKey) {
  const headers = { 'content-type': 'application/json' };
  if (!apiKey) return headers;
  if (provider.protocol === 'gemini') {
    headers['x-goog-api-key'] = apiKey;
  } else {
    headers['authorization'] = 'Bearer ' + apiKey;
  }
  return headers;
}

function toBase64(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('base64') : Buffer.from(buf).toString('base64');
}

function buildOpenAiPayload(provider, prompt, images, opts) {
  const content = [{ type: 'text', text: prompt }];
  for (const img of (images || [])) {
    const mime = img.mime || 'image/png';
    const b64 = img.base64 || toBase64(img.buffer);
    if (img.label) content.push({ type: 'text', text: `[${img.label}]` });
    content.push({
      type: 'image_url',
      image_url: { url: `data:${mime};base64,${b64}`, detail: (opts && opts.detail) || 'high' }
    });
  }
  const body = {
    model: provider.model || '',
    temperature: (opts && opts.temperature != null) ? opts.temperature : 0,
    messages: [{ role: 'user', content }]
  };
  if (opts && opts.jsonMode !== false) {
    body.response_format = { type: 'json_object' };
  }
  return body;
}

function buildGeminiPayload(prompt, images, opts) {
  const parts = [{ text: prompt }];
  for (const img of (images || [])) {
    const mime = img.mime || 'image/png';
    const b64 = img.base64 || toBase64(img.buffer);
    if (img.label) parts.push({ text: `[${img.label}]` });
    parts.push({ inline_data: { mime_type: mime, data: b64 } });
  }
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: (opts && opts.temperature != null) ? opts.temperature : 0
    }
  };
  if (opts && opts.jsonMode !== false) {
    body.generationConfig.responseMimeType = 'application/json';
  }
  return body;
}

async function callHttpProvider(provider, apiKey, req, opts) {
  const o = opts || {};
  const fetchFn = o.fetch || global.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, error: 'fetch_unavailable' };
  }
  const baseUrl = sanitizeBaseUrl(provider.baseUrl);
  if (!baseUrl) return { ok: false, error: 'invalid_base_url' };
  if (!provider.model) return { ok: false, error: 'missing_model' };

  const timeoutMs = Number(o.timeoutMs || provider.timeoutMs || 45000);
  const { signal, clear } = makeAbortSignal(timeoutMs);
  const t0 = Date.now();
  const secrets = apiKey ? [apiKey] : [];

  try {
    let url, body;
    if (provider.protocol === 'gemini') {
      const modelSeg = encodeURIComponent(provider.model);
      url = `${baseUrl}/models/${modelSeg}:generateContent`;
      body = buildGeminiPayload(req.prompt || '', req.images || [], req);
    } else {
      url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
      body = buildOpenAiPayload(provider, req.prompt || '', req.images || [], req);
    }

    const res = await fetchFn(url, {
      method: 'POST',
      headers: buildHeaders(provider, apiKey),
      body: JSON.stringify(body),
      signal,
      redirect: 'error'
    });

    const rawText = await res.text();
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: redactSecrets(`HTTP ${res.status}: ${rawText.slice(0, 240)}`, secrets)
      };
    }

    let data = null;
    try { data = JSON.parse(rawText); } catch {
      return { ok: false, latencyMs, error: 'invalid_response_json' };
    }

    let text = '';
    if (provider.protocol === 'gemini') {
      const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      if (Array.isArray(parts)) text = parts.map((p) => p.text || '').join('\n');
    } else {
      const msg = data && data.choices && data.choices[0] && data.choices[0].message;
      if (msg) {
        if (typeof msg.content === 'string') text = msg.content;
        else if (Array.isArray(msg.content)) text = msg.content.map((c) => c.text || '').join('\n');
      }
    }

    const parsed = parseJsonFromText(text);
    return {
      ok: true,
      latencyMs,
      text,
      json: parsed,
      usage: data.usage || data.usageMetadata || null
    };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? 'request_timeout' : ((err && err.message) || String(err));
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: redactSecrets(msg, secrets)
    };
  } finally {
    clear();
  }
}

async function listModels(provider, apiKey, opts) {
  const o = opts || {};
  const fetchFn = o.fetch || global.fetch;
  const baseUrl = sanitizeBaseUrl(provider.baseUrl);
  if (!baseUrl) return { ok: false, error: 'invalid_base_url', models: [] };
  const { signal, clear } = makeAbortSignal(o.timeoutMs || 15000);
  const secrets = apiKey ? [apiKey] : [];
  try {
    const url = provider.protocol === 'gemini' ? `${baseUrl}/models` : `${baseUrl}/models`;
    const res = await fetchFn(url, {
      method: 'GET',
      headers: buildHeaders(provider, apiKey),
      signal,
      redirect: 'error'
    });
    const raw = await res.text();
    if (!res.ok) return { ok: false, error: redactSecrets(`HTTP ${res.status}`, secrets), models: [] };
    const data = JSON.parse(raw);
    let models = [];
    if (provider.protocol === 'gemini' && Array.isArray(data.models)) {
      models = data.models.map((m) => String(m.name || '').replace(/^models\//, '')).filter(Boolean);
    } else if (Array.isArray(data.data)) {
      models = data.data.map((m) => String(m.id || '')).filter(Boolean);
    }
    return { ok: true, models: models.slice(0, 120) };
  } catch (err) {
    return { ok: false, error: redactSecrets((err && err.message) || String(err), secrets), models: [] };
  } finally {
    clear();
  }
}

// 16x16 valid solid-red RGB PNG for vision capability probe (minimal bytes/tokens)
const PROBE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4o6BAEmIY1TCqYfhqAAC4jRwQHHBtnAAAAABJRU5ErkJggg==';

async function testHttpProvider(provider, apiKey, opts) {
  const res = await callHttpProvider(provider, apiKey, {
    prompt: 'Return JSON strictly matching {"ok":true,"vision":true,"color":"<dominant color>"} for this image.',
    images: [{ mime: 'image/png', base64: PROBE_PNG_B64, label: 'probe' }],
    jsonMode: true,
    detail: 'low'
  }, Object.assign({}, opts, { timeoutMs: Math.min(25000, provider.timeoutMs || 25000) }));
  if (!res.ok) return res;
  const visionOk = !!(res.json && (res.json.vision === true || res.json.ok === true));
  return {
    ok: true,
    latencyMs: res.latencyMs,
    vision: visionOk,
    jsonMode: !!res.json,
    sample: res.json || String(res.text || '').slice(0, 120)
  };
}

module.exports = {
  parseJsonFromText,
  callHttpProvider,
  listModels,
  testHttpProvider,
  PROBE_PNG_B64
};
