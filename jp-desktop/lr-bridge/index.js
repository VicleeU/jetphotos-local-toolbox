'use strict';

/**
 * lr-bridge · index.js
 *
 * Facade used by the Electron main process. Wraps the HTTP bridge with the
 * helper logic that is NOT allowed to live inside the plugin:
 *   - building the additive RetouchAreas XML from a contract plan
 *   - orchestrating channel 2 (saveMetadata -> backup+append XMP -> readMetadata)
 *   - photo matching helpers and plugin install/detect
 */

const fs = require('fs');
const serverMod = require('./server');
const xmp = require('./xmp-patcher');
const matcher = require('./photo-matcher');
const installer = require('./plugin-installer');
const launcher = require('./launcher');

function createLrService(options) {
  const o = options || {};
  const bridge = serverMod.createBridge(o);
  let lastApplied = null;

  function emitLocalStatus() {
    bridge.setPhase(bridge.getStatus().phase);
  }

  /* ---------- plan -> retouch payload ---------- */

  /**
   * A spot may be applied when it is enabled (and requested) and either passed
   * auto-QC, or is user-confirmed / non-auto. Auto spots that failed QC stay
   * blocked until the user edits/confirms them (UI marks them `confirmed`).
   */
  function spotApplicable(sp) {
    if (!sp || sp.enabled === false) return false;
    if (sp.verify && sp.verify.passed === false) {
      return sp.confirmed === true || (sp.origin && sp.origin !== 'auto');
    }
    return true;
  }

  function selectSpots(plan, spotIds) {
    const all = (plan && Array.isArray(plan.spots)) ? plan.spots : [];
    const wanted = spotIds && spotIds.length ? new Set(spotIds.map(String)) : null;
    return all.filter(function (sp) {
      if (wanted && !wanted.has(String(sp.id))) return false;
      return spotApplicable(sp);
    });
  }

  function buildRetouchPayload(plan, opts) {
    const po = opts || {};
    const spots = selectSpots(plan, po.spotIds);
    const img = (plan && plan.image) || { width: 1, height: 1 };
    const aspect = (img.height > 0 && img.width > 0) ? img.height / img.width : 1;
    const nodesXml = xmp.buildNodesXml(spots, {
      aspect: aspect,
      useGolden: po.useGolden,
      fixturePath: po.fixturePath,
      template: po.template
    });
    return {
      spots: spots,
      addedCount: spots.length,
      aspect: aspect,
      nodesXml: nodesXml,
      historyTitle: po.historyTitle || ('图片试车台自动除脏点 (' + spots.length + '处)')
    };
  }

  function defaultHistoryTitle(n) {
    return '图片试车台自动除脏点 (' + n + '处)';
  }

  /* ---------- catalog: find photo ---------- */

  function findPhotoInCatalog(query, opts) {
    const qo = opts || {};
    const q = matcher.buildFindQuery(query);
    return bridge.sendCommand('catalog.findPhoto', q, { timeout: qo.timeout || 15000 })
      .then(function (res) {
        const candidates = Array.isArray(res) ? res : ((res && res.candidates) || []);
        const match = matcher.matchCandidates(q, candidates, { threshold: qo.threshold });
        return { query: q, match: match, raw: res };
      });
  }

  function scanLocalPhoto(query, dirs, opts) {
    const q = matcher.buildFindQuery(query);
    const res = matcher.scanLocalDirs(dirs, q, opts);
    return Object.assign({ query: q }, res);
  }

  /* ---------- apply retouch (channel 1 / channel 2) ---------- */

  /**
   * @param {object} plan  contract plan (schemaVersion 1.0)
   * @param {object} opts  { sessionId, rawPath, photoId, xmpPath, channelPreference: 'auto'|'catalog'|'xmp',
   *                         spotIds, historyTitle, timeout, replaceExisting }
   */
  function applyRetouch(plan, opts) {
    const po = opts || {};
    const payload = buildRetouchPayload(plan, po);
    if (!payload.addedCount) return Promise.reject(new Error('no_spots_to_apply'));
    const channelPref = po.channelPreference || 'auto';
    const sessionId = po.sessionId || (bridge.getStatus().session && bridge.getStatus().session.id) || '';

    // Channel 2 needs a sidecar XMP path. In 'auto' we prefer channel 1 (catalog)
    // unless the caller explicitly selected xmp or there is no plugin write capability.
    const wantsXmp = channelPref === 'xmp';
    if (wantsXmp) {
      const xmpPath = po.xmpPath || matcher.sidecarPathFor(po.rawPath || '');
      if (!xmpPath) return Promise.reject(new Error('xmp_sidecar_unavailable'));
      if (/\.dng$/i.test(xmpPath)) return Promise.reject(new Error('dng_requires_channel1'));
      bridge.setPhase('applying');
      return bridge.sendCommand('retouch.apply', {
        sessionId: sessionId,
        photoId: po.photoId || '',
        rawPath: po.rawPath || '',
        channel: 'xmp',
        phase: 'saveMetadata',
        historyTitle: payload.historyTitle,
        addedCount: payload.addedCount
      }, { timeout: po.timeout || 60000 }).then(function (saved) {
        const sidecar = (saved && saved.xmpPath) || xmpPath;
        if (!fs.existsSync(sidecar)) throw new Error('xmp_missing_after_save_metadata');
        const patched = xmp.patchXmpFile(sidecar, payload.nodesXml, { allowDngEmbedded: false });
        if (!patched.ok) throw new Error(patched.reason || 'xmp_patch_failed');
        return bridge.sendCommand('retouch.apply', {
          sessionId: sessionId,
          photoId: po.photoId || '',
          rawPath: po.rawPath || '',
          channel: 'xmp',
          phase: 'readMetadata',
          historyTitle: payload.historyTitle,
          addedCount: payload.addedCount
        }, { timeout: po.timeout || 60000 }).then(function (rb) {
          const info = {
            channel: 'xmp',
            from: 'xmp',
            sessionId: sessionId,
            rawPath: po.rawPath || '',
            xmpPath: sidecar,
            backupPath: patched.backupPath,
            addedCount: patched.added,
            readBack: !!(rb && rb.ok !== false),
            historyTitle: payload.historyTitle,
            spotIds: payload.spots.map(function (s) { return s.id; }),
            canUndo: true
          };
          lastApplied = info;
          bridge.markApplied(info);
          return info;
        });
      }).catch(function (e) {
        bridge.setPhase('failed', { lastError: e.message });
        throw e;
      });
    }

    // Channel 1 (catalog direct write) — plugin does the merge + write.
    bridge.setPhase('applying');
    return bridge.sendCommand('retouch.apply', {
      sessionId: sessionId,
      photoId: po.photoId || '',
      rawPath: po.rawPath || '',
      channel: channelPref === 'auto' ? 'catalog' : channelPref,
      phase: 'apply',
      historyTitle: payload.historyTitle,
      addedCount: payload.addedCount,
      aspect: payload.aspect,
      nodesXml: payload.nodesXml,
      spots: payload.spots,
      replaceExisting: !!po.replaceExisting
    }, { timeout: po.timeout || 45000 }).then(function (res) {
      const info = {
        channel: 'catalog',
        from: 'catalog',
        sessionId: sessionId,
        rawPath: po.rawPath || '',
        addedCount: (res && res.addedCount != null) ? res.addedCount : payload.addedCount,
        mergedCount: res && res.mergedCount,
        historyTitle: payload.historyTitle,
        spotIds: payload.spots.map(function (s) { return s.id; }),
        canUndo: true,
        pluginResult: res || null
      };
      lastApplied = info;
      bridge.markApplied(info);
      return info;
    }).catch(function (e) {
      // Auto mode: if catalog write is unavailable/skipped, fall back to the
      // XMP sidecar round-trip (never for DNG which has no sidecar).
      if (channelPref === 'auto' && po.rawPath) {
        const xp = po.xmpPath || matcher.sidecarPathFor(po.rawPath);
        if (xp && !/\.dng$/i.test(xp) && fs.existsSync(xp)) {
          return applyRetouch(plan, Object.assign({}, po, { channelPreference: 'xmp' }));
        }
      }
      bridge.setPhase('failed', { lastError: e.message });
      throw e;
    });
  }

  /** Undo the last write. Channel 1 asks the plugin; channel 2 restores .jpbak. */
  function undoLast(opts) {
    const uo = opts || {};
    const info = uo.applied || lastApplied || bridge.getStatus().lastApplied;
    if (!info) return Promise.resolve({ ok: false, reason: 'nothing_to_undo' });
    if (info.channel === 'xmp' && info.backupPath) {
      const res = xmp.restoreXmpBackup(info.xmpPath);
      if (!res.ok) return Promise.resolve(res);
      return bridge.sendCommand('retouch.apply', {
        sessionId: info.sessionId || '',
        photoId: uo.photoId || '',
        rawPath: info.rawPath || '',
        channel: 'xmp',
        phase: 'readMetadata'
      }, { timeout: 30000 }).then(function () {
        lastApplied = null;
        bridge.setPhase('connected');
        return { ok: true, channel: 'xmp', restoredFrom: res.restoredFrom };
      }).catch(function (e) {
        return { ok: true, channel: 'xmp', restoredFrom: res.restoredFrom, readBack: false, warning: e.message };
      });
    }
    return bridge.sendCommand('retouch.apply', {
      sessionId: info.sessionId || '',
      photoId: uo.photoId || '',
      rawPath: info.rawPath || '',
      channel: 'catalog',
      phase: 'undo',
      historyTitle: '撤回图片试车台除脏点',
      spotIds: info.spotIds || []
    }, { timeout: 45000 }).then(function (res) {
      lastApplied = null;
      bridge.setPhase('connected');
      return { ok: true, channel: 'catalog', pluginResult: res || null };
    }).catch(function (e) {
      return { ok: false, reason: e.message };
    });
  }

  function prepareSessionFromPath(rawPath, photoId, opts) {
    const po = opts || {};
    return bridge.sendCommand('session.prepareFromPath', {
      rawPath: rawPath || '',
      photoId: photoId || '',
      mode: po.mode === 'auto' ? 'auto' : 'review'
    }, { timeout: po.timeout || 40000 });
  }

  function reexportPreview(opts) {
    return bridge.sendCommand('photo.reexportPreview', opts || {}, { timeout: (opts && opts.timeout) || 60000 });
  }

  /**
   * Export a reference preview with lens corrections temporarily disabled
   * (used to fit the per-photo lens warp). Resolves { ok, active, path }.
   */
  function exportLensReference(opts) {
    return bridge.sendCommand('photo.exportLensReference', opts || {}, { timeout: (opts && opts.timeout) || 90000 });
  }

  function focusPhoto(opts) {
    return bridge.sendCommand('photo.focus', opts || {}, { timeout: 15000 });
  }

  /**
   * LR 内检查视图（J网 CFD 同款增强）：把桌面端逐图计算的均衡化曲线写入
   * Develop 设置（on=true），或逐 key 还原开启前的原值（on=false）。
   * orig 由插件开启时返回、调用方保存，恢复时透传以保证 daemon 重启后仍可还原。
   */
  function enhanceView(opts) {
    const eo = opts || {};
    return bridge.sendCommand('photo.enhanceView', {
      rawPath: eo.rawPath || '',
      photoId: eo.photoId || '',
      on: eo.on !== false,
      curves: eo.curves || null,
      orig: eo.orig || null,
      historyTitle: eo.historyTitle || ''
    }, { timeout: eo.timeout || 30000 });
  }

  return {
    bridge: bridge,
    protocolVersion: serverMod.PROTOCOL_VERSION,
    // lifecycle
    start: function () { return bridge.start(); },
    stop: function () { return bridge.stop(); },
    on: function (ev, fn) { bridge.on(ev, fn); return this; },
    off: function (ev, fn) { bridge.off(ev, fn); return this; },
    getStatus: function () { return bridge.getStatus(); },
    getStatePath: function () { return bridge.getStatePath(); },
    setPhase: function (phase, extra) { bridge.setPhase(phase, extra); },
    // session helpers
    buildRetouchPayload: buildRetouchPayload,
    selectSpots: selectSpots,
    spotApplicable: spotApplicable,
    defaultHistoryTitle: defaultHistoryTitle,
    findPhotoInCatalog: findPhotoInCatalog,
    scanLocalPhoto: scanLocalPhoto,
    applyRetouch: applyRetouch,
    undoLast: undoLast,
    prepareSessionFromPath: prepareSessionFromPath,
    reexportPreview: reexportPreview,
    exportLensReference: exportLensReference,
    focusPhoto: focusPhoto,
    enhanceView: enhanceView,
    // sub-modules
    xmp: xmp,
    matcher: matcher,
    installer: installer,
    launcher: launcher
  };
}

module.exports = {
  createLrService: createLrService,
  createBridge: serverMod.createBridge,
  defaultStatePath: serverMod.defaultStatePath,
  PROTOCOL_VERSION: serverMod.PROTOCOL_VERSION,
  xmp: xmp,
  matcher: matcher,
  installer: installer,
  launcher: launcher
};
