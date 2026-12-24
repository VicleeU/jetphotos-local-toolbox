'use strict';

/**
 * agent-harness · prompt-segment.js
 *
 * Lightweight semantic prompter for `sam_hybrid` ("AI 定位+SAM 抠边") mode.
 * Unlike coarse-segment.js (which asks the VLM to hallucinate 20-32 polygon vertices),
 * this step asks the VLM to do what VLMs are actually good at:
 *   - Locate the MAIN aircraft bounding box (`aircraftBox`)
 *   - Place a few POSITIVE points clearly inside the main aircraft (`posPoints`)
 *   - Place NEGATIVE points on overlapping distracting objects (`negPoints`: other aircraft, buildings, ground, equipment)
 *   - Provide an optional tight fuselage barrel box (`coreBox`) for centering cross-check
 *   - Provide non-sky background regions (`excludeBoxes`) for downstream dust exclusion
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

const PROMPT_SEGMENT_SCHEMA = {
  type: 'object',
  properties: {
    pose: POSE_SCHEMA,
    aircraftBox: BOX_SCHEMA,
    coreBox: BOX_SCHEMA,
    coreHull: { type: 'array', items: POINT_SCHEMA },
    centerPoints: CENTER_POINTS_SCHEMA,
    posPoints: { type: 'array', items: POINT_SCHEMA },
    negPoints: { type: 'array', items: POINT_SCHEMA },
    corePosPoints: { type: 'array', items: POINT_SCHEMA },
    coreNegPoints: { type: 'array', items: POINT_SCHEMA },
    excludeBoxes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
          label: { type: 'string' }
        },
        required: ['x', 'y', 'w', 'h', 'label']
      }
    },
    skyNote: { type: 'string' }
  },
  required: ['aircraftBox', 'posPoints', 'negPoints', 'excludeBoxes']
};

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function clampBox(b) {
  if (!b || typeof b !== 'object') return null;
  const x = clamp01(b.x);
  const y = clamp01(b.y);
  const w = Math.max(0, Math.min(1 - x, Number(b.w) || 0));
  const h = Math.max(0, Math.min(1 - y, Number(b.h) || 0));
  if (w <= 0.005 || h <= 0.005) return null;
  const out = { x, y, w, h };
  if (b.label) out.label = String(b.label).slice(0, 24);
  return out;
}

function clampCenterPoints(cp) {
  if (!cp || typeof cp !== 'object') return null;
  const pick = (p) => {
    if (!p) return null;
    const x = Array.isArray(p) ? Number(p[0]) : Number(p.x);
    const y = Array.isArray(p) ? Number(p[1]) : Number(p.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: Number(clamp01(x).toFixed(5)), y: Number(clamp01(y).toFixed(5)) };
  };
  const top = pick(cp.top), bottom = pick(cp.bottom), left = pick(cp.left), right = pick(cp.right);
  return (top && bottom && left && right) ? { top, bottom, left, right } : null;
}

function clampPoints(arr, maxCount) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const p of arr) {
    let x = null, y = null;
    if (Array.isArray(p) && p.length >= 2) {
      x = Number(p[0]);
      y = Number(p[1]);
    } else if (p && typeof p === 'object' && p.x != null && p.y != null) {
      x = Number(p.x);
      y = Number(p.y);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push([Number(clamp01(x).toFixed(5)), Number(clamp01(y).toFixed(5))]);
    if (out.length >= maxCount) break;
  }
  return out;
}

async function runPromptSegment(router, orig, opts) {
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
    ? 'COORDINATE RULER: A subtle dashed 0.1..0.9 normalized grid with yellow edge labels (.1 to .9) is overlaid on this image. Read exact 0..1 coordinates directly against those tick marks (ignore the grid itself when locating the aircraft).'
    : 'Use normalized 0..1 coordinates (x=0 left..1 right, y=0 top..1 bottom).';
  const res = await router.invokeForCapability('subject', {
    prompt: [
      'Locate the MAIN foreground aircraft AND its fuselage barrel tube in this JetPhotos aviation photo for a downstream pixel-level SAM 2.1 + jp-pose pipeline (STRICT JSON, no prose):',
      gridHint,
      '0) pose: nose heading ("left"|"right"|"front"|"rear") and camera angle ("side"|"three_quarter"|"high_angle").',
      '1) aircraftBox: tight bounding box enclosing the FULL main aircraft (radome tip, vertical tail fin tip, BOTH far & near winglets/wingtips, horizontal stabilizer tips, engines, and ALL landing gear wheels).',
      '2) posPoints: 6-12 foreground points placed cleanly ON the main aircraft:',
      '   - 3 pts spread along the fuselage barrel (forward cabin, mid upper-spine, aft cabin) — CRITICAL for dark/camo liveries against dark trees/mountains so SAM never bites into the upper fuselage;',
      '   - nose radome tip, vertical tail fin tip, EVERY visible wingtip / winglet tip, horizontal stabilizer tip, rear tailcone tip;',
      '   - nose gear & main landing gear tires (especially dark tires against shadow/tarmac).',
      '3) negPoints: 0-10 background points ONLY on genuinely distracting background objects INSIDE or touching aircraftBox:',
      '   - 2-3 pts on any overlapping background aircraft tail fin/fuselage, terminal jetway, or ground vehicle;',
      '   - 1-2 pts in open gaps well BELOW the belly between gear clusters.',
      '   - CRITICAL SAFETY: keep negPoints >= 3% away from dark/low-contrast fuselage crowns or wing leading edges against trees/mountains so SAM does NOT carve holes into the fuselage! Return [] if clean sky.',
      '4) coreBox & coreHull (12-16 clockwise vertices) — JETPHOTOS FUSELAGE BARREL TUBE ONLY:',
      '   - Tightly trace ONLY the cylindrical fuselage body from radome nose tip to APU tailcone tip (upper crown skin down to extrapolated belly line).',
      '   - STRICTLY EXCLUDE vertical tail fin, horizontal stabilizers, winglets, SATCOM antennas, hanging engine nacelles, landing gear, and (in high_angle/three_quarter views) upper wing surfaces.',
      '   - Bridge smoothly across occluding wings/engines so the rear barrel up to the tailcone is never split or cut off.',
      '5) corePosPoints (3-8 pts along fuselage centerline) & coreNegPoints (0-8 pts squarely on vertical tail fin, winglet, hanging engines, gear — NEVER touching nose/tailcone tip).',
      '6) centerPoints: left/right = FULL aircraft outer extremes (matching aircraftBox.x and aircraftBox.x + aircraftBox.w); top/bottom = FUSELAGE BARREL ONLY extremes (matching coreBox.y and coreBox.y + coreBox.h).',
      '7) excludeBoxes: non-sky background regions (ground/building/trees/other_aircraft) with label, used downstream to skip dust detection.',
      'Format: {"pose":{"heading":"left","view":"side"},"aircraftBox":{"x":0,"y":0,"w":0,"h":0},"posPoints":[{"x":0.5,"y":0.5}],"negPoints":[{"x":0.3,"y":0.2}],"coreBox":{"x":0,"y":0,"w":0,"h":0},"coreHull":[{"x":0.1,"y":0.5}],"corePosPoints":[{"x":0.4,"y":0.5}],"coreNegPoints":[{"x":0.8,"y":0.3}],"centerPoints":{"top":{"x":0,"y":0},"bottom":{"x":0,"y":0},"left":{"x":0,"y":0},"right":{"x":0,"y":0}},"excludeBoxes":[{"x":0,"y":0,"w":0,"h":0,"label":"ground"}]}'
    ].join('\n'),
    images: [{ label: 'SAM_PROMPT_ORIG', mime, buffer: png }],
    jsonSchema: PROMPT_SEGMENT_SCHEMA,
    detail: 'high'
  }, { splitKey: o.splitKey, media: { orig: png, w: (orig && orig.width) || 0, h: (orig && orig.height) || 0 } }, o.callOpts);

  if (!res.ok || !res.json) {
    return { ok: false, error: res.error || 'invalid_prompt_json', fallback: true };
  }
  const ac = clampBox(res.json.aircraftBox);
  const coreBox = clampBox(res.json.coreBox);
  const coreHull = clampPoints(res.json.coreHull, 32);
  const centerPoints = clampCenterPoints(res.json.centerPoints);
  const posPoints = clampPoints(res.json.posPoints, 12);
  const negPoints = clampPoints(res.json.negPoints, 14);
  const corePosPoints = clampPoints(res.json.corePosPoints, 10);
  const coreNegPoints = clampPoints(res.json.coreNegPoints, 12);
  const excludes = Array.isArray(res.json.excludeBoxes) ? res.json.excludeBoxes.map(clampBox).filter(Boolean) : [];
  const pose = (res.json.pose && typeof res.json.pose === 'object')
    ? { heading: String(res.json.pose.heading || ''), view: String(res.json.pose.view || '') }
    : null;
  return {
    ok: true,
    mode: 'sam_prompt',
    pose,
    gridUsed: !!gridPng,
    aircraftBox: ac,
    coreBox,
    coreHull: coreHull.length >= 3 ? coreHull : [],
    centerPoints,
    posPoints,
    negPoints,
    corePosPoints,
    coreNegPoints,
    excludeBoxes: excludes,
    skyNote: String(res.json.skyNote || '').slice(0, 120)
  };
}

module.exports = { runPromptSegment, PROMPT_SEGMENT_SCHEMA };
