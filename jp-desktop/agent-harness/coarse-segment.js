'use strict';

/**
 * agent-harness · coarse-segment.js
 * Lightweight Harness step: asks an external HTTP API or CLI Agent for coarse
 * sky / aircraft / exclusion bounding regions as JSON. Validates strictly.
 */

const { encodeRgbaPng } = require('../dust-engine/tiler');
const { renderCoordGridPng } = require('./grid-overlay');

const BOX_SCHEMA = {
  type: 'object',
  properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } },
  required: ['x', 'y', 'w', 'h']
};

const POINT_SCHEMA = {
  type: 'object',
  properties: { x: { type: 'number' }, y: { type: 'number' } },
  required: ['x', 'y']
};

const CENTER_POINTS_SCHEMA = {
  type: 'object',
  properties: {
    top: POINT_SCHEMA,
    bottom: POINT_SCHEMA,
    left: POINT_SCHEMA,
    right: POINT_SCHEMA
  },
  required: ['top', 'bottom', 'left', 'right']
};

const POSE_SCHEMA = {
  type: 'object',
  properties: {
    heading: { type: 'string', enum: ['left', 'right', 'front', 'rear'] },
    view: { type: 'string', enum: ['side', 'three_quarter', 'high_angle'] }
  },
  required: ['heading', 'view']
};

const COARSE_SCHEMA = {
  type: 'object',
  properties: {
    pose: POSE_SCHEMA,
    aircraftBox: BOX_SCHEMA,
    aircraftHull: { type: 'array', items: POINT_SCHEMA },
    coreBox: BOX_SCHEMA,
    coreHull: { type: 'array', items: POINT_SCHEMA },
    centerPoints: CENTER_POINTS_SCHEMA,
    excludeParts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
          part: { type: 'string', enum: ['tail', 'wing', 'engine', 'gear', 'gear_door', 'antenna'] }
        },
        required: ['x', 'y', 'w', 'h', 'part']
      }
    },
    excludeBoxes: {
      type: 'array',
      items: {
        type: 'object',
        properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' }, label: { type: 'string' } },
        required: ['x', 'y', 'w', 'h', 'label']
      }
    },
    skyNote: { type: 'string' }
  },
  required: ['aircraftBox', 'excludeBoxes']
};

function clampBox(b) {
  if (!b || typeof b !== 'object') return null;
  const x = Math.max(0, Math.min(1, Number(b.x) || 0));
  const y = Math.max(0, Math.min(1, Number(b.y) || 0));
  const w = Math.max(0, Math.min(1 - x, Number(b.w) || 0));
  const h = Math.max(0, Math.min(1 - y, Number(b.h) || 0));
  if (w <= 0.005 || h <= 0.005) return null;
  const out = { x, y, w, h };
  if (b.label) out.label = String(b.label).slice(0, 24);
  if (b.part) out.part = String(b.part).slice(0, 24);
  return out;
}

function clampCenterPoints(cp) {
  if (!cp || typeof cp !== 'object') return null;
  const pick = (p) => {
    if (!p) return null;
    const x = Array.isArray(p) ? Number(p[0]) : Number(p.x);
    const y = Array.isArray(p) ? Number(p[1]) : Number(p.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: Number(Math.max(0, Math.min(1, x)).toFixed(5)), y: Number(Math.max(0, Math.min(1, y)).toFixed(5)) };
  };
  const top = pick(cp.top), bottom = pick(cp.bottom), left = pick(cp.left), right = pick(cp.right);
  return (top && bottom && left && right) ? { top, bottom, left, right } : null;
}

function clampHull(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const p of arr) {
    if (Array.isArray(p) && p.length >= 2) {
      out.push([Math.max(0, Math.min(1, Number(p[0]) || 0)), Math.max(0, Math.min(1, Number(p[1]) || 0))]);
    } else if (p && typeof p === 'object' && p.x != null && p.y != null) {
      out.push([Math.max(0, Math.min(1, Number(p.x) || 0)), Math.max(0, Math.min(1, Number(p.y) || 0))]);
    }
  }
  return out.length >= 3 ? out.slice(0, 64) : [];
}

async function runCoarseSegment(router, orig, opts) {
  const o = opts || {};
  const gridSource = o.gridRgba || orig || null;
  const gridPng = (o.disableGrid !== true && gridSource) ? renderCoordGridPng(gridSource, 1280) : null;
  const png = gridPng
    ? gridPng
    : (o.pngBuffer
      ? (Buffer.isBuffer(o.pngBuffer) ? o.pngBuffer : Buffer.from(o.pngBuffer))
      : encodeRgbaPng(orig.data, orig.width, orig.height));
  const mime = gridPng ? 'image/png' : (o.mime || 'image/png');
  const gridHint = gridPng
    ? 'COORDINATE RULER: A subtle dashed 0.1..0.9 normalized grid with yellow edge labels (.1 to .9) is overlaid on this image. Read exact 0..1 coordinates directly against those tick marks (ignore the grid itself when tracing the aircraft).'
    : 'Use normalized 0..1 coordinates (x=0 left..1 right, y=0 top..1 bottom).';
  const res = await router.invokeForCapability('subject', {
    prompt: [
      'Trace tight ordered clockwise polygons (STRICT JSON, no prose) for the MAIN foreground aircraft in this JetPhotos aviation photo.',
      gridHint,
      'Follow this exact reasoning order:',
      '0) pose: identify aircraft nose heading ("left"|"right"|"front"|"rear") and camera angle ("side"|"three_quarter"|"high_angle").',
      '1) aircraftBox: tight bbox enclosing the ENTIRE main aircraft (radome tip, vertical tail tip, BOTH far & near wingtips/winglets, horizontal stabilizer tips, engines, ALL landing gear tires). Exclude background aircraft, buildings, trees, and ground.',
      '2) aircraftHull (16-24 key inflection vertices — SPARSE on straight edges, DENSE on corners & extreme tips): clockwise silhouette covering nose radome curve, cockpit brow, straight crown endpoints, vertical tail root/tip, thin horizontal stabilizer tip, far/near winglets, APU tailcone tip, landing gear wheel bottoms, and engine nacelles.',
      '3) coreBox & coreHull (12-16 clockwise vertices) — JETPHOTOS FUSELAGE BARREL TUBE ONLY:',
      '   - Include ONLY the cylindrical fuselage body from radome nose tip to APU tailcone tip (upper crown skin down to extrapolated belly line).',
      '   - STRICTLY EXCLUDE vertical tail fin, horizontal stabilizers, winglets, SATCOM antennas, hanging engine nacelles, landing gear/wheels, and (in high_angle or three_quarter views) upper wing surfaces!',
      '   - Bridge smoothly across any near-side wing/engine occluding the fuselage so the rear barrel up to the APU tailcone is NEVER cut off.',
      '4) centerPoints (JetPhotos centering check 4 extremes):',
      '   - left / right = FULL main aircraft outer extremes (MUST match aircraftBox.x and aircraftBox.x + aircraftBox.w, incl. winglets & horizontal stabilizer tips).',
      '   - top / bottom = FUSELAGE BARREL ONLY vertical extremes (MUST match coreBox.y and coreBox.y + coreBox.h, strictly excluding tail fin, wings, hanging engines & gear).',
      '5) excludeBoxes: non-sky background regions (ground/building/trees/other_aircraft) with label.',
      'SELF-CHECK: coreBox MUST lie inside aircraftBox; every coreHull vertex MUST lie on or inside coreBox.',
      'Format: {"pose":{"heading":"left","view":"side"},"aircraftBox":{"x":0,"y":0,"w":0,"h":0},"aircraftHull":[{"x":0,"y":0}],"coreBox":{"x":0,"y":0,"w":0,"h":0},"coreHull":[{"x":0,"y":0}],"centerPoints":{"top":{"x":0,"y":0},"bottom":{"x":0,"y":0},"left":{"x":0,"y":0},"right":{"x":0,"y":0}},"excludeBoxes":[{"x":0,"y":0,"w":0,"h":0,"label":"ground"}]}'
    ].join('\n'),
    images: [{ label: 'COARSE_ORIG', mime, buffer: png }],
    jsonSchema: COARSE_SCHEMA,
    detail: 'high'
  }, { splitKey: o.splitKey, media: { orig: png, w: (orig && orig.width) || 0, h: (orig && orig.height) || 0 } }, o.callOpts);

  if (!res.ok || !res.json) {
    return { ok: false, error: res.error || 'invalid_coarse_json', fallback: true };
  }
  const ac = clampBox(res.json.aircraftBox);
  const aircraftHull = clampHull(res.json.aircraftHull);
  const coreBox = clampBox(res.json.coreBox);
  const coreHull = clampHull(res.json.coreHull);
  const centerPoints = clampCenterPoints(res.json.centerPoints);
  const excludeParts = Array.isArray(res.json.excludeParts) ? res.json.excludeParts.map(clampBox).filter(Boolean) : [];
  const excludes = Array.isArray(res.json.excludeBoxes) ? res.json.excludeBoxes.map(clampBox).filter(Boolean) : [];
  const pose = (res.json.pose && typeof res.json.pose === 'object')
    ? { heading: String(res.json.pose.heading || ''), view: String(res.json.pose.view || '') }
    : null;
  return {
    ok: true,
    pose,
    gridUsed: !!gridPng,
    aircraftBox: ac,
    aircraftHull,
    coreBox,
    coreHull,
    centerPoints,
    excludeParts,
    excludeBoxes: excludes,
    skyNote: String(res.json.skyNote || '').slice(0, 120)
  };
}

module.exports = { runCoarseSegment, COARSE_SCHEMA };
