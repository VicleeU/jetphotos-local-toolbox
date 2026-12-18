'use strict';

/**
 * dust-engine · contracts.js
 * Versioned JSON contract (Schema v1.0) shared by the pure algorithm kernel,
 * the workbench UI, the lr-bridge and the Lightroom plugin.
 *
 * This module is pure data + validation. It must never require electron,
 * DOM APIs, sockets or XML helpers (see docs/LR-AUTO-DUST-DESIGN-SPEC.md §2.1).
 */

const SCHEMA_VERSION = '1.0';

const ENGINE_IDS = Object.freeze({
  detector: 'dust-v15-sky',
  segmenter: 'rmbg14-refiner',
  planner: 'heal-planner-v1',
  geoMapper: 'geo-mapper-v1',
  bridgeProtocol: '1'
});

const DEFAULTS = Object.freeze({
  safetyMarginPx: 3,
  /* Auto-cover policy (spot-fit.js): R = radiusGrow * rEff and the opaque core
     (1 - feather) * R = coreCoverMargin * rEff >= 1.05 * rEff, so the dust blob
     (radius rEff) is fully covered instead of only getting a soft rim. */
  radiusGrow: 1.55,
  coreCoverMargin: 1.05,
  featherMin: 0.22,
  featherMax: 0.55,
  extentMargin: 1.06,
  paddingPx: 1.0,
  /* Legacy fixed-mode defaults (coverMode === 'fixed' or explicit settings). */
  featherSky: 0.70,
  featherEdge: 0.55,
  opacity: 1,
  maxDabs: 9,
  dabStepFactor: 0.45,
  dabFeatherGrowth: 0.35,
  sourceMinDistFactor: 2.2,
  sourceMaxDistFactor: 6.5,
  sourceEdgeMaxDistFactor: 8.0,
  topK: 3,
  qcMaxResidualDelta: 0.012,
  qcMaxEdgeRingArtifact: 0.010,
  minConfidence: 0.30
});

const SPOT_ORIGINS = ['auto', 'manual', 'edge_manual'];
const EDGE_CASES = ['pure_sky', 'aircraft_boundary', 'manual_brush'];

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function clamp01(v) {
  return clamp(Number(v) || 0, 0, 1);
}

function round6(v) {
  return Math.round(Number(v) * 1e6) / 1e6;
}

let _spotSeq = 0;
function makeSpotId(prefix) {
  _spotSeq += 1;
  const p = prefix || 'sp';
  return p + '_' + String(_spotSeq).padStart(3, '0');
}

function resetSpotIds() {
  _spotSeq = 0;
}

function makeCandidate(cx, cy, score, extra) {
  return Object.assign({
    cx: round6(clamp01(cx)),
    cy: round6(clamp01(cy)),
    score: round6(clamp01(score))
  }, extra || {});
}

/**
 * Build a contract spot. All coordinates are normalised 0..1 relative to the
 * rendered view image (the 1024-wide Q16 equalized image by default).
 */
function makeSpot(input) {
  const src = input || {};
  const target = src.target || {};
  const source = src.source || {};
  const isPaint = target.shape === 'paint';
  const out = {
    id: src.id || makeSpotId(src.origin === 'manual' ? 'mn' : 'sp'),
    origin: SPOT_ORIGINS.indexOf(src.origin) >= 0 ? src.origin : 'auto',
    enabled: src.enabled !== false,
    zone: src.zone === 'cloud' ? 'cloud' : 'clear',
    edgeCase: EDGE_CASES.indexOf(src.edgeCase) >= 0 ? src.edgeCase : (isPaint ? 'aircraft_boundary' : 'pure_sky'),
    confidence: round6(clamp01(src.confidence == null ? 1 : src.confidence)),
    target: isPaint ? {
      shape: 'paint',
      feather: round6(clamp(Number(target.feather == null ? DEFAULTS.featherEdge : target.feather), 0, 1)),
      opacity: round6(clamp(Number(target.opacity == null ? DEFAULTS.opacity : target.opacity), 0, 1)),
      brushRadius: round6(clamp01(target.brushRadius || 0.003)),
      dabs: (Array.isArray(target.dabs) ? target.dabs : []).map(function (d) {
        return { x: round6(clamp01(d.x)), y: round6(clamp01(d.y)), r: round6(clamp01(d.r)) };
      }),
      pinX: round6(clamp01(target.pinX == null ? (target.dabs && target.dabs[0] ? target.dabs[0].x : 0) : target.pinX)),
      pinY: round6(clamp01(target.pinY == null ? (target.dabs && target.dabs[0] ? target.dabs[0].y : 0) : target.pinY))
    } : {
      shape: 'ellipse',
      cx: round6(clamp01(target.cx)),
      cy: round6(clamp01(target.cy)),
      radius: round6(clamp(Number(target.radius) || 0, 0, 0.5)),
      feather: round6(clamp(Number(target.feather == null ? DEFAULTS.featherSky : target.feather), 0, 1)),
      opacity: round6(clamp(Number(target.opacity == null ? DEFAULTS.opacity : target.opacity), 0, 1))
    },
    source: {
      cx: round6(clamp01(source.cx)),
      cy: round6(clamp01(source.cy)),
      score: round6(clamp01(source.score == null ? 0 : source.score)),
      candidates: (Array.isArray(source.candidates) ? source.candidates : []).map(function (c) {
        return makeCandidate(c.cx, c.cy, c.score);
      })
    },
    verify: {
      eqResidualDelta: round6(src.verify && src.verify.eqResidualDelta != null ? src.verify.eqResidualDelta : 0),
      edgeRingArtifact: round6(src.verify && src.verify.edgeRingArtifact != null ? src.verify.edgeRingArtifact : 0),
      passed: !(src.verify && src.verify.passed === false)
    }
  };
  if (src.manual) out.manual = true;
  if (src.id && /^sp_/.test(out.id)) {
    const n = parseInt(out.id.slice(3), 10);
    if (Number.isFinite(n) && n > _spotSeq) _spotSeq = n;
  }
  return out;
}

function makePlan(input) {
  const src = input || {};
  const image = src.image || {};
  const engine = Object.assign({}, ENGINE_IDS, src.engine || {});
  const masks = src.masks || {};
  return {
    schemaVersion: SCHEMA_VERSION,
    engine: {
      detector: String(engine.detector),
      segmenter: String(engine.segmenter),
      planner: String(engine.planner)
    },
    image: {
      width: Math.max(1, Math.round(Number(image.width) || 1)),
      height: Math.max(1, Math.round(Number(image.height) || 1))
    },
    masks: {
      skyMaskUrl: String(masks.skyMaskUrl || ''),
      subjectMaskUrl: String(masks.subjectMaskUrl || ''),
      cloudProbUrl: String(masks.cloudProbUrl || '')
    },
    spots: (Array.isArray(src.spots) ? src.spots : []).map(function (sp) {
      const out = makeSpot(sp);
      /* keep adaptive-cover diagnostics (rHint / rMeas / rEff / grow) for UI + tests */
      if (sp && sp.fit && typeof sp.fit === 'object') out.fit = Object.assign({}, sp.fit);
      return out;
    }),
    meta: Object.assign({
      createdAt: new Date().toISOString(),
      contentHash: '',
      viewToRaw: null
    }, src.meta || {})
  };
}

function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') return { ok: false, errors: ['plan must be an object'] };
  if (plan.schemaVersion !== SCHEMA_VERSION) errors.push('schemaVersion must be ' + SCHEMA_VERSION);
  if (!plan.engine || !plan.engine.detector || !plan.engine.segmenter || !plan.engine.planner) {
    errors.push('engine ids missing');
  }
  if (!plan.image || !(plan.image.width > 0) || !(plan.image.height > 0)) errors.push('image size invalid');
  if (!Array.isArray(plan.spots)) {
    errors.push('spots must be an array');
  } else {
    const seen = Object.create(null);
    plan.spots.forEach(function (sp, i) {
      const tag = 'spots[' + i + ']';
      if (!sp || typeof sp !== 'object') { errors.push(tag + ' must be an object'); return; }
      if (!sp.id) errors.push(tag + '.id missing');
      else if (seen[sp.id]) errors.push(tag + '.id duplicated: ' + sp.id);
      else seen[sp.id] = true;
      if (SPOT_ORIGINS.indexOf(sp.origin) < 0) errors.push(tag + '.origin invalid');
      if (!sp.target || typeof sp.target !== 'object') { errors.push(tag + '.target missing'); return; }
      if (sp.target.shape === 'paint') {
        if (!Array.isArray(sp.target.dabs) || !sp.target.dabs.length) errors.push(tag + '.target.dabs empty');
        else {
          sp.target.dabs.forEach(function (d, j) {
            const p = tag + '.target.dabs[' + j + ']';
            ['x', 'y', 'r'].forEach(function (k) {
              if (!(d[k] >= 0 && d[k] <= 1)) errors.push(p + '.' + k + ' out of range');
            });
            if (!(d.r > 0)) errors.push(p + '.r must be > 0');
          });
        }
      } else if (sp.target.shape === 'ellipse') {
        ['cx', 'cy', 'radius', 'feather', 'opacity'].forEach(function (k) {
          const v = sp.target[k];
          if (typeof v !== 'number' || Number.isNaN(v)) errors.push(tag + '.target.' + k + ' must be a number');
          else if (k === 'radius' ? (v <= 0 || v > 0.5) : (v < 0 || v > 1)) errors.push(tag + '.target.' + k + ' out of range');
        });
      } else {
        errors.push(tag + '.target.shape invalid');
      }
      if (!sp.source || typeof sp.source.cx !== 'number' || typeof sp.source.cy !== 'number') {
        errors.push(tag + '.source missing');
      }
    });
  }
  return { ok: errors.length === 0, errors: errors };
}

/** Serialise a plan deterministically (stable key order via makePlan). */
function serializePlan(plan) {
  return JSON.stringify(makePlan(plan), null, 2);
}

module.exports = {
  SCHEMA_VERSION,
  ENGINE_IDS,
  DEFAULTS,
  SPOT_ORIGINS,
  EDGE_CASES,
  clamp,
  clamp01,
  round6,
  makeSpotId,
  resetSpotIds,
  makeCandidate,
  makeSpot,
  makePlan,
  validatePlan,
  serializePlan
};
