'use strict';

/**
 * lr-bridge · xmp-patcher.js
 *
 * Strictly additive XMP patching for Lightroom "heal" retouch nodes.
 *   - NEVER rewrites or reorders existing tags: new <rdf:li> nodes are inserted
 *     at the end of <crs:RetouchAreas><rdf:Seq>.
 *   - Always writes a `.xmp.jpbak` backup next to the file for one-click undo.
 *   - DNG embedded XMP has no sidecar: patchXmpFile refuses unless `allowDngEmbedded`
 *     so callers fall back to channel 1 (catalog write) as required by spec §10.4.
 *
 * NOTE (M0 gate): the default templates below match the REAL Lightroom Classic
 * 15.1 `RetouchAreas` schema captured on a Mac (probe fixture in
 * `fixtures/lr-retouch-golden.json`): spots are `crs:SpotType` + `crs:Masks` ->
 * `crs:What` `Mask/Ellipse` (X/Y/SizeX/SizeY, width-fraction half-sizes) or
 * `Mask/Paint` (Dabs as alternating "r <radius>" / "d <x> <y>" strings +
 * Radius), with `crs:SourceX`/`crs:OffsetY` holding absolute source coords.
 * The captured fixture can override `itemTemplate` / mask templates.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_ITEM_TEMPLATE = [
  '<rdf:li rdf:parseType="Resource">',
  '  <crs:SpotType>heal</crs:SpotType>',
  '  <crs:SourceState>sourceSetExplicitly</crs:SourceState>',
  '  <crs:SourceX>{{sourceX}}</crs:SourceX>',
  '  <crs:OffsetY>{{sourceY}}</crs:OffsetY>',
  '  <crs:Feather>{{feather}}</crs:Feather>',
  '  <crs:Opacity>{{opacity}}</crs:Opacity>',
  '  <crs:Masks>',
  '    <rdf:Seq>',
  '      {{maskItems}}',
  '    </rdf:Seq>',
  '  </crs:Masks>',
  '</rdf:li>'
].join('\n');

const ELLIPSE_MASK_TEMPLATE = [
  '<rdf:li rdf:parseType="Resource">',
  '  <crs:What>Mask/Ellipse</crs:What>',
  '  <crs:MaskValue>1</crs:MaskValue>',
  '  <crs:MaskBlendMode>0</crs:MaskBlendMode>',
  '  <crs:MaskInverted>false</crs:MaskInverted>',
  '  <crs:MaskActive>true</crs:MaskActive>',
  '  <crs:X>{{cx}}</crs:X>',
  '  <crs:Y>{{cy}}</crs:Y>',
  '  <crs:SizeX>{{radius}}</crs:SizeX>',
  '  <crs:SizeY>{{radius}}</crs:SizeY>',
  '  <crs:CenterValue>1</crs:CenterValue>',
  '  <crs:PerimeterValue>0</crs:PerimeterValue>',
  '  <crs:Alpha>0</crs:Alpha>',
  '  <crs:MaskID>{{maskId}}</crs:MaskID>',
  '  <crs:MaskSyncID>{{maskSyncId}}</crs:MaskSyncID>',
  '</rdf:li>'
].join('\n');

const PAINT_MASK_TEMPLATE = [
  '<rdf:li rdf:parseType="Resource">',
  '  <crs:What>Mask/Paint</crs:What>',
  '  <crs:MaskValue>1</crs:MaskValue>',
  '  <crs:MaskBlendMode>0</crs:MaskBlendMode>',
  '  <crs:MaskInverted>false</crs:MaskInverted>',
  '  <crs:MaskActive>true</crs:MaskActive>',
  '  <crs:Flow>1</crs:Flow>',
  '  <crs:CenterWeight>1</crs:CenterWeight>',
  '  <crs:Radius>{{brushRadius}}</crs:Radius>',
  '  <crs:Dabs>',
  '    <rdf:Seq>',
  '      {{dabItems}}',
  '    </rdf:Seq>',
  '  </crs:Dabs>',
  '  <crs:MaskID>{{maskId}}</crs:MaskID>',
  '  <crs:MaskSyncID>{{maskSyncId}}</crs:MaskSyncID>',
  '</rdf:li>'
].join('\n');

function newMaskId() {
  try {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID().toUpperCase();
  } catch (e) { /* fall through */ }
  const h = crypto.randomBytes(16).toString('hex').toUpperCase();
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-8' + h.slice(17, 20) + '-' + h.slice(20, 32);
}

function newSyncId() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function fmt(n, digits) {
  const d = digits == null ? 6 : digits;
  const v = Number(n);
  if (!Number.isFinite(v)) return (0).toFixed(d);
  return v.toFixed(d);
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fillTemplate(tpl, vars) {
  return String(tpl).replace(/\{\{(\w+)\}\}/g, function (_, key) {
    return vars[key] === undefined ? '' : String(vars[key]);
  });
}

function loadGolden(fixturePath) {
  if (!fixturePath || !fs.existsSync(fixturePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    if (data && typeof data.itemTemplate === 'string') return data;
  } catch (e) { /* ignore broken fixture, fall back to default */ }
  return null;
}

function toolboxHome() {
  return process.env.JP_TOOLBOX_HOME || path.join(os.homedir(), '.jp-toolbox');
}

/**
 * Preference order:
 *   1. explicit ctx.fixturePath (caller override)
 *   2. `~/.jp-toolbox/lr-retouch-golden.json` — the live fixture the probe
 *      installs; also readable from a packaged app (asar is read-only)
 *   3. `lr-bridge/fixtures/lr-retouch-golden.json` in the source tree
 */
function defaultFixturePath() {
  const live = path.join(toolboxHome(), 'lr-retouch-golden.json');
  if (fs.existsSync(live)) return live;
  return path.join(__dirname, 'fixtures', 'lr-retouch-golden.json');
}

/**
 * Build LR retouch XML nodes for a list of contract spots.
 *
 * @param {Array} spots plan.spots
 * @param {object} [ctx]
 * @param {number} [ctx.aspect] height / width of the view image (for y-radius normalisation)
 * @param {object} [ctx.template] { itemTemplate, ellipseMaskTemplate, paintMaskTemplate }
 */
function buildNodesXml(spots, ctx) {
  const c = ctx || {};
  const golden = c.template || (c.useGolden === false ? null : loadGolden(c.fixturePath || defaultFixturePath()));
  const itemTpl = (golden && golden.itemTemplate) || DEFAULT_ITEM_TEMPLATE;
  const ellipseTpl = (golden && golden.ellipseMaskTemplate) || ELLIPSE_MASK_TEMPLATE;
  const paintTpl = (golden && golden.paintMaskTemplate) || PAINT_MASK_TEMPLATE;
  const out = [];
  for (let i = 0; i < (spots || []).length; i++) {
    const sp = spots[i];
    if (!sp || sp.enabled === false) continue;
    const t = sp.target || {};
    const src = sp.source || { cx: 0, cy: 0 };
    const maskId = newMaskId();
    const maskSyncId = newSyncId();
    const sourceX = Number(src.cx) || 0;
    const sourceY = Number(src.cy) || 0;
    let maskItems;
    let sourceRadius;
    if (t.shape === 'paint') {
      const dabs = Array.isArray(t.dabs) ? t.dabs : [];
      // Real LrC 15.1: Dabs is a Seq of alternating "r <radius>" and "d <x> <y>" strings.
      const dabItems = dabs.map(function (d) {
        return '<rdf:li>r ' + fmt(d.r) + '</rdf:li>\n      <rdf:li>d ' + fmt(d.x) + ' ' + fmt(d.y) + '</rdf:li>';
      }).join('\n      ');
      const brushRadius = dabs.reduce(function (m, d) { return Math.max(m, Number(d.r) || 0); }, Number(t.brushRadius) || 0.003);
      maskItems = fillTemplate(paintTpl, {
        brushRadius: fmt(brushRadius),
        dabItems: dabItems,
        maskId: maskId,
        maskSyncId: maskSyncId
      });
      sourceRadius = brushRadius;
    } else {
      const radius = Number(t.radius) || 0.01;
      // Real LrC 15.1 Mask/Ellipse: X/Y are centre (x: fraction of width, y: fraction of
      // height); SizeX/SizeY are half-sizes in width fractions (equal = round spot).
      maskItems = fillTemplate(ellipseTpl, {
        cx: fmt(t.cx),
        cy: fmt(t.cy),
        radius: fmt(radius),
        maskId: maskId,
        maskSyncId: maskSyncId
      });
      sourceRadius = radius;
    }
    out.push(fillTemplate(itemTpl, {
      maskItems: maskItems,
      sourceX: fmt(sourceX),
      sourceY: fmt(sourceY),
      sourceRadius: fmt(sourceRadius),
      feather: fmt(t.feather == null ? 0.7 : t.feather, 3),
      opacity: fmt(t.opacity == null ? 1 : t.opacity, 3)
    }));
  }
  return out.join('\n');
}

function findTagBounds(xmp, tag) {
  const open = xmp.indexOf('<' + tag);
  if (open < 0) return null;
  const openEnd = xmp.indexOf('>', open);
  if (openEnd < 0) return null;
  if (xmp[openEnd - 1] === '/') {
    return { start: open, openEnd: openEnd + 1, selfClosing: true, closeStart: -1, end: openEnd + 1 };
  }
  const close = findCloseTag(xmp, tag, openEnd + 1);
  if (close < 0) return null;
  return { start: open, openEnd: openEnd + 1, selfClosing: false, closeStart: close, end: close + tag.length + 3 };
}

/**
 * Find the matching closing tag while respecting nested elements of the same
 * name (e.g. `<rdf:Seq>` inside a mask inside the outer `<rdf:Seq>`).
 */
function findCloseTag(xmp, tag, from) {
  const openToken = '<' + tag;
  const closeToken = '</' + tag + '>';
  let depth = 1;
  let pos = from;
  while (depth > 0) {
    const close = xmp.indexOf(closeToken, pos);
    if (close < 0) return -1;
    let opens = 0;
    let search = pos;
    while (true) {
      const o = xmp.indexOf(openToken, search);
      if (o < 0 || o >= close) break;
      const after = xmp.charAt(o + openToken.length);
      if (after === '>' || after === '/' || /\s/.test(after)) {
        const gt = xmp.indexOf('>', o);
        if (gt > 0 && xmp.charAt(gt - 1) !== '/') opens++;
      }
      search = o + openToken.length;
    }
    depth = depth + opens - 1;
    if (depth <= 0) return close;
    pos = close + closeToken.length;
  }
  return -1;
}

/**
 * Insert item XML at the end of <crs:RetouchAreas><rdf:Seq>. Preserves every
 * other byte of the document.
 * @returns {{xmp:string, added:number, created:boolean}}
 */
function appendRetouchAreas(xmpText, itemsXml) {
  const xmp = String(xmpText || '');
  if (!itemsXml) return { xmp: xmp, added: 0, created: false };
  const count = (itemsXml.match(/^<rdf:li\b/gm) || []).length;
  const bounds = findTagBounds(xmp, 'crs:RetouchAreas');
  if (!bounds) {
    const newBlock = '<crs:RetouchAreas>\n  <rdf:Seq>\n' + itemsXml + '\n  </rdf:Seq>\n</crs:RetouchAreas>\n';
    const descClose = xmp.indexOf('</rdf:Description>');
    if (descClose < 0) throw new Error('appendRetouchAreas: no </rdf:Description> in XMP');
    const patched = xmp.slice(0, descClose) + newBlock + xmp.slice(descClose);
    return { xmp: patched, added: count, created: true };
  }
  if (bounds.selfClosing) {
    const replacement = '<crs:RetouchAreas>\n  <rdf:Seq>\n' + itemsXml + '\n  </rdf:Seq>\n</crs:RetouchAreas>';
    const patched = xmp.slice(0, bounds.start) + replacement + xmp.slice(bounds.end);
    return { xmp: patched, added: count, created: true };
  }
  const inner = xmp.slice(bounds.openEnd, bounds.closeStart);
  let seq = findTagBounds(inner, 'rdf:Seq');
  let newInner;
  if (!seq) {
    newInner = inner.replace(/\s*$/, '') + '\n  <rdf:Seq>\n' + itemsXml + '\n  </rdf:Seq>\n';
  } else if (seq.selfClosing) {
    const replacement = '<rdf:Seq>\n' + itemsXml + '\n</rdf:Seq>';
    newInner = inner.slice(0, seq.start) + replacement + inner.slice(seq.end);
  } else {
    newInner = inner.slice(0, seq.closeStart) + itemsXml + '\n' + inner.slice(seq.closeStart);
  }
  const patched = xmp.slice(0, bounds.openEnd) + newInner + xmp.slice(bounds.closeStart);
  return { xmp: patched, added: count, created: false };
}

/** Count direct <rdf:li> children of a sequence body (handles nesting). */
function countTopLevelLi(inner) {
  const s = String(inner || '');
  const re = /<rdf:li\b[^>]*?(\/?)>|<\/rdf:li>/g;
  let depth = 0;
  let count = 0;
  let m;
  while ((m = re.exec(s))) {
    const token = m[0];
    if (token.charAt(1) === '/') {
      if (depth > 0) depth--;
    } else if (m[1] === '/') {
      if (depth === 0) count++;
    } else {
      if (depth === 0) count++;
      depth++;
    }
  }
  return count;
}

function countRetouchItems(xmp) {
  const bounds = findTagBounds(String(xmp || ''), 'crs:RetouchAreas');
  if (!bounds || bounds.selfClosing) return 0;
  let inner = String(xmp).slice(bounds.openEnd, bounds.closeStart);
  const seq = findTagBounds(inner, 'rdf:Seq');
  if (!seq || seq.selfClosing) return 0;
  inner = inner.slice(seq.openEnd, seq.closeStart);
  return countTopLevelLi(inner);
}

/**
 * Backup + patch an `.xmp` sidecar file.
 * @returns {{ok:boolean, changed:boolean, backupPath:string, added:number, reason?:string}}
 */
function patchXmpFile(xmpPath, itemsXml, opts) {
  const o = opts || {};
  if (/\.dng$/i.test(xmpPath) && !o.allowDngEmbedded) {
    return { ok: false, changed: false, backupPath: '', added: 0, reason: 'dng_requires_channel1' };
  }
  if (!fs.existsSync(xmpPath)) {
    return { ok: false, changed: false, backupPath: '', added: 0, reason: 'xmp_missing' };
  }
  const before = fs.readFileSync(xmpPath, 'utf8');
  const res = appendRetouchAreas(before, itemsXml);
  if (res.xmp === before) return { ok: true, changed: false, backupPath: '', added: 0 };
  const backupPath = xmpPath + '.jpbak';
  fs.writeFileSync(backupPath, before, 'utf8');
  const tmp = xmpPath + '.jptmp';
  fs.writeFileSync(tmp, res.xmp, 'utf8');
  fs.renameSync(tmp, xmpPath);
  return { ok: true, changed: true, backupPath: backupPath, added: res.added };
}

function restoreXmpBackup(xmpPath) {
  const backupPath = xmpPath + '.jpbak';
  if (!fs.existsSync(backupPath)) return { ok: false, reason: 'no_backup' };
  const backup = fs.readFileSync(backupPath, 'utf8');
  fs.writeFileSync(xmpPath, backup, 'utf8');
  return { ok: true, restoredFrom: backupPath };
}

module.exports = {
  DEFAULT_ITEM_TEMPLATE,
  ELLIPSE_MASK_TEMPLATE,
  PAINT_MASK_TEMPLATE,
  fmt,
  xmlEscape,
  loadGolden,
  defaultFixturePath,
  buildNodesXml,
  appendRetouchAreas,
  countRetouchItems,
  patchXmpFile,
  restoreXmpBackup
};
