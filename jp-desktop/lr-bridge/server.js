'use strict';

/**
 * lr-bridge · server.js
 *
 * Local HTTP bridge between the desktop app and the Lightroom plugin
 * (`JPWorkbench.lrplugin`). Binds 127.0.0.1 on a random free port, guards every
 * request with a random per-session token and publishes {port, token} in
 * `~/.jp-toolbox/lr-bridge.json` (0600).
 *
 * Protocol v1:
 *   Plugin -> bridge
 *     POST /v1/rpc    { method: 'bridge.ping' | 'session.openFromLR' | 'event.emit', params: {...} }
 *     POST /v1/poll   (long-poll) -> { commands: [{ id, method, params }] } | 204 when idle
 *     POST /v1/reply  { id, ok, result, error }  (answer to a bridge -> plugin command)
 *   Bridge -> plugin (queued commands)
 *     catalog.findPhoto, retouch.apply, photo.reexportPreview, photo.focus
 *
 * The bridge never processes images or computes coordinates (spec §2.1).
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');

const PROTOCOL_VERSION = '1';
const MAX_BODY = 4 * 1024 * 1024;

function defaultStatePath() {
  return path.join(os.homedir(), '.jp-toolbox', 'lr-bridge.json');
}

function createBridge(options) {
  const o = options || {};
  const statePath = o.statePath || defaultStatePath();
  const token = o.token || crypto.randomBytes(24).toString('hex');
  const emitter = new EventEmitter();
  const commands = [];        // queued outgoing commands
  const inflight = new Map(); // id -> { resolve, reject, timer, sentAt, method }
  const waiters = [];         // long-poll responses
  let server = null;
  let port = 0;
  let seq = 0;
  let plugin = null;
  const state = {
    phase: 'idle',            // idle | connected | session | applying | applied | failed
    session: null,
    lastApplied: null,
    lastError: null
  };

  function log() {
    if (o.verbose) process.stderr.write('[lr-bridge] ' + Array.prototype.slice.call(arguments).join(' ') + '\n');
  }

  function touchPlugin(info) {
    const wasOnline = isPluginOnline();
    const prev = plugin ? {
      lrVersion: plugin.lrVersion || '',
      catalogPath: plugin.catalogPath || '',
      pluginVersion: plugin.pluginVersion || ''
    } : null;
    plugin = Object.assign({
      lrVersion: '',
      catalogPath: '',
      capabilities: { channel1: false, channel2: false }
    }, plugin || {}, info || {}, { lastSeenAt: Date.now() });
    if (state.phase === 'idle') state.phase = 'connected';
    /* 插件每秒级 ping 只刷新 lastSeenAt，不应每次都广播 status（否则渲染端整栏重绘闪烁）；
       仅在插件由离线转在线或元信息实质变化时才通知 */
    const changed = !prev || !wasOnline
      || prev.lrVersion !== (plugin.lrVersion || '')
      || prev.catalogPath !== (plugin.catalogPath || '')
      || prev.pluginVersion !== (plugin.pluginVersion || '');
    if (changed) emitter.emit('status', getStatus());
  }

  function isPluginOnline() {
    return !!plugin && (Date.now() - plugin.lastSeenAt) < (o.pluginTtlMs || 45000);
  }

  function getStatus() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      running: !!server,
      port: port,
      statePath: statePath,
      pluginOnline: isPluginOnline(),
      plugin: plugin ? Object.assign({}, plugin) : null,
      phase: state.phase,
      session: state.session ? { id: state.session.id, rawPath: state.session.rawPath, fileName: state.session.fileName } : null,
      lastApplied: state.lastApplied,
      lastError: state.lastError,
      pendingCommands: commands.length + inflight.size
    };
  }

  function flushWaiters() {
    while (waiters.length && commands.length) {
      const w = waiters.shift();
      const batch = commands.splice(0, Math.min(commands.length, 20));
      w.send(200, { commands: batch });
    }
  }

  function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store'
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise(function (resolve, reject) {
      const chunks = [];
      let size = 0;
      req.on('data', function (c) {
        size += c.length;
        if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', function () {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('invalid json')); }
      });
      req.on('error', reject);
    });
  }

  function handleRpc(params) {
    const method = params && params.method;
    const p = (params && params.params) || {};
    if (!method) return { ok: false, error: 'missing method' };
    switch (method) {
      case 'bridge.ping':
        touchPlugin({
          lrVersion: String(p.lrVersion || ''),
          catalogPath: String(p.catalogPath || ''),
          capabilities: p.capabilities || { channel1: false, channel2: false },
          pluginVersion: String(p.pluginVersion || '')
        });
        return {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          statePath: statePath,
          phase: state.phase
        };
      case 'session.openFromLR': {
        const s = p.session || p;
        if (!s || typeof s !== 'object') return { ok: false, error: 'missing session' };
        const session = normalizeSession(s);
        state.session = session;
        state.phase = 'session';
        touchPlugin({});
        emitter.emit('session', session);
        emitter.emit('status', getStatus());
        return { ok: true, sessionId: session.id };
      }
      case 'event.emit': {
        touchPlugin({});
        emitter.emit('plugin-event', { type: String(p.type || ''), payload: p.payload || null });
        if (p.type === 'retouch.undone') {
          state.phase = 'connected';
          state.lastApplied = null;
        }
        return { ok: true };
      }
      case 'session.closed': {
        if (state.session && (!p.sessionId || p.sessionId === state.session.id)) {
          state.session = null;
          if (state.phase === 'session' || state.phase === 'applied') state.phase = isPluginOnline() ? 'connected' : 'idle';
          emitter.emit('session-closed', { sessionId: p.sessionId || '' });
          emitter.emit('status', getStatus());
        }
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown method: ' + method };
    }
  }

  function normalizeSession(s) {
    const rawPath = String(s.rawPath || '');
    const temp = String(s.tempExportJpgPath || s.previewPath || '');
    return {
      id: s.id ? String(s.id) : 'sess_' + crypto.randomBytes(6).toString('hex'),
      photoId: s.photoId != null ? String(s.photoId) : '',
      rawPath: rawPath,
      fileName: s.fileName || (rawPath ? path.basename(rawPath) : ''),
      tempExportJpgPath: temp,
      rawWidth: Number(s.rawWidth) > 0 ? Number(s.rawWidth) : 0,
      rawHeight: Number(s.rawHeight) > 0 ? Number(s.rawHeight) : 0,
      cameraModel: String(s.cameraModel || ''),
      captureTime: String(s.captureTime || ''),
      developSettings: (s.developSettings && typeof s.developSettings === 'object') ? s.developSettings : {},
      existingRetouchAreas: Array.isArray(s.existingRetouchAreas) ? s.existingRetouchAreas : [],
      mode: s.mode === 'auto' ? 'auto' : 'review',
      createdAt: Date.now()
    };
  }

  function onRequest(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      return sendJson(res, 200, { ok: true, protocolVersion: PROTOCOL_VERSION, pluginOnline: isPluginOnline() });
    }
    const hdr = String(req.headers['x-jp-token'] || '');
    if (hdr.length !== token.length || !crypto.timingSafeEqual(Buffer.from(hdr), Buffer.from(token))) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });

    if (url.pathname === '/v1/rpc') {
      return readBody(req).then(function (body) {
        touchPlugin({});
        const out = handleRpc(body);
        sendJson(res, 200, out);
      }).catch(function (e) { sendJson(res, 400, { ok: false, error: e.message }); });
    }

    if (url.pathname === '/v1/poll') {
      touchPlugin({});
      if (commands.length) {
        const batch = commands.splice(0, Math.min(commands.length, 20));
        return sendJson(res, 200, { commands: batch });
      }
      const waitMs = Math.min(25000, Math.max(0, Number(url.searchParams.get('wait') || 15000)));
      const timer = setTimeout(function () {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        sendJson(res, 200, { commands: [] });
      }, waitMs);
      const waiter = {
        res: res,
        send: function (code, obj) { clearTimeout(timer); sendJson(res, code, obj); }
      };
      req.on('close', function () {
        clearTimeout(timer);
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
      });
      waiters.push(waiter);
      return;
    }

    if (url.pathname === '/v1/reply') {
      return readBody(req).then(function (body) {
        touchPlugin({});
        const id = String(body.id || '');
        const pending = inflight.get(id);
        if (!pending) return sendJson(res, 200, { ok: true, ignored: true });
        inflight.delete(id);
        clearTimeout(pending.timer);
        if (body.ok === false) pending.reject(new Error(body.error || 'plugin error'));
        else pending.resolve(body.result === undefined ? null : body.result);
        emitter.emit('reply', { id: id, method: pending.method, ok: body.ok !== false });
        return sendJson(res, 200, { ok: true });
      }).catch(function (e) { sendJson(res, 400, { ok: false, error: e.message }); });
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  function start() {
    if (server) return Promise.resolve({ port: port, token: token, statePath: statePath });
    return new Promise(function (resolve, reject) {
      server = http.createServer(onRequest);
      server.on('error', function (err) { server = null; reject(err); });
      server.listen(0, '127.0.0.1', function () {
        port = server.address().port;
        try {
          fs.mkdirSync(path.dirname(statePath), { recursive: true });
          fs.writeFileSync(statePath, JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            port: port,
            token: token,
            pid: process.pid,
            startedAt: new Date().toISOString()
          }, null, 2), { mode: 0o600 });
          try { fs.chmodSync(statePath, 0o600); } catch (e) {}
        } catch (e) { log('state file write failed:', e.message); }
        const pingTimer = setInterval(function () {
          if (plugin && !isPluginOnline()) {
            plugin = null;
            if (state.phase === 'connected' || state.phase === 'idle') state.phase = state.session ? 'session' : 'idle';
            emitter.emit('status', getStatus());
          }
          emitter.emit('heartbeat', getStatus());
        }, 15000);
        if (pingTimer.unref) pingTimer.unref();
        emitter.on('close', function () { clearInterval(pingTimer); });
        resolve({ port: port, token: token, statePath: statePath });
      });
    });
  }

  function stop() {
    if (!server) return Promise.resolve();
    return new Promise(function (resolve) {
      waiters.slice().forEach(function (w) { try { w.send(200, { commands: [] }); } catch (e) {} });
      waiters.length = 0;
      inflight.forEach(function (p) { clearTimeout(p.timer); p.reject(new Error('bridge stopped')); });
      inflight.clear();
      commands.length = 0;
      emitter.emit('close');
      const s = server;
      server = null;
      if (typeof s.closeIdleConnections === 'function') {
        try { s.closeIdleConnections(); } catch (e) {}
      }
      // Force-drop keep-alive sockets shortly after so quit never hangs.
      const forceTimer = setTimeout(function () {
        if (typeof s.closeAllConnections === 'function') {
          try { s.closeAllConnections(); } catch (e) {}
        }
      }, 250);
      if (forceTimer.unref) forceTimer.unref();
      s.close(function () {
        clearTimeout(forceTimer);
        try {
          const cur = JSON.parse(fs.readFileSync(statePath, 'utf8'));
          if (cur && cur.pid === process.pid) fs.unlinkSync(statePath);
        } catch (e) {}
        port = 0;
        resolve();
      });
    });
  }

  /**
   * Queue a command for the plugin and await its reply.
   * @returns {Promise<any>}
   */
  function sendCommand(method, params, opts) {
    const so = opts || {};
    const timeout = Math.max(100, so.timeout == null ? 20000 : so.timeout);
    const id = 'cmd_' + (++seq) + '_' + crypto.randomBytes(3).toString('hex');
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        if (inflight.has(id)) {
          inflight.delete(id);
          const i = commands.findIndex(function (c) { return c.id === id; });
          if (i >= 0) commands.splice(i, 1);
          reject(new Error('command timeout: ' + method));
        }
      }, timeout);
      if (timer.unref) timer.unref();
      inflight.set(id, { resolve: resolve, reject: reject, timer: timer, method: method, createdAt: Date.now() });
      commands.push({ id: id, method: method, params: params || {} });
      flushWaiters();
    });
  }

  return {
    on: function (ev, fn) { emitter.on(ev, fn); return this; },
    off: function (ev, fn) { emitter.off(ev, fn); return this; },
    start: start,
    stop: stop,
    sendCommand: sendCommand,
    getStatus: getStatus,
    getStatePath: function () { return statePath; },
    getToken: function () { return token; },
    setPhase: function (phase, extra) {
      state.phase = phase;
      if (extra && extra.lastError !== undefined) state.lastError = extra.lastError;
      emitter.emit('status', getStatus());
    },
    markApplied: function (info) {
      state.lastApplied = Object.assign({ at: Date.now() }, info || {});
      state.phase = 'applied';
      emitter.emit('status', getStatus());
    },
    emitPluginEvent: function (type, payload) { emitter.emit('plugin-event', { type: type, payload: payload }); }
  };
}

module.exports = { createBridge, defaultStatePath, PROTOCOL_VERSION };
