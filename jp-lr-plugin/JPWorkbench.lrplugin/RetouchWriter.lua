--[[
  JPWorkbench.lrplugin · RetouchWriter.lua
  Handles `retouch.apply` commands from the bridge.

  Channel 1 (catalog direct write) — primary:
    - read existing RetouchAreas, never drop them
    - append new heal nodes with monotonic UUIDs
    - single-key partial applyDevelopSettings({ RetouchAreas = merged })
      inside catalog:withWriteAccessDo(title, fn, { timeout = 15 })
    - `executed` flag detects silently skipped write gates
    - verify merged.length === existing.length + added.length before writing
    - read-back count check after writing

  Channel 2 (XMP round-trip) — fallback:
    - phase 'saveMetadata' : photo:saveMetadata(), wait for .xmp to settle
    - (bridge side patches the .xmp additively with backup .jpbak)
    - phase 'readMetadata' : photo:readMetadata() (with guided fallback dialog)

  Undo:
    - phase 'undo' restores the previous RetouchAreas snapshot kept in memory
--]]

local LrApplication = import 'LrApplication'
local LrDialogs = import 'LrDialogs'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'

local Json = require 'MiniJson'
local BridgeDaemon = require 'BridgeDaemon'
-- Lightroom runs Lua 5.1: the std pcall is a C-call boundary that forbids
-- yielding (LrHttp.post, LrTasks.sleep, LrExportSession, withWriteAccessDo,
-- getRawMetadata...). LrTasks.pcall is the yield-safe replacement.
local pcall = LrTasks.pcall or pcall


local M = {}

local uuidCounter = 0
local lastState = {} -- [photoId] = { previous = {...}, count = n }

local function newUuid()
  uuidCounter = uuidCounter + 1
  local t = os.time()
  local function r(max) return math.random(0, max) end
  return string.format('%08x-%04x-4%03x-8%03x-%08x%04x',
    t % 2147483647, r(65535), uuidCounter % 4096, r(4095), r(2147483647), r(65535))
end

local function log(msg)
  pcall(function()
    local dir = LrPathUtils.child(LrPathUtils.getStandardFilePath('home'), '.jp-toolbox')
    if not LrFileUtils.exists(dir) then LrFileUtils.createAllDirectories(dir) end
    local f = io.open(LrPathUtils.child(dir, 'lr-plugin.log'), 'a')
    if f then
      f:write(os.date('%Y-%m-%d %H:%M:%S ') .. '[writer] ' .. tostring(msg) .. '\n')
      f:close()
    end
  end)
end

local function loadGolden()
  local candidates = {
    LrPathUtils.child(LrPathUtils.child(LrPathUtils.getStandardFilePath('home'), '.jp-toolbox'), 'lr-retouch-golden.json')
  }
  pcall(function()
    if _PLUGIN and _PLUGIN.path then
      candidates[#candidates + 1] = LrPathUtils.child(_PLUGIN.path, 'fixtures', 'lr-retouch-golden.json')
    end
  end)
  for i = 1, #candidates do
    local f = io.open(candidates[i], 'r')
    if f then
      local txt = f:read('*a')
      f:close()
      local data = Json.decode(txt)
      if type(data) == 'table' then return data end
    end
  end
  return nil
end

local function deepCopy(v)
  if type(v) ~= 'table' then return v end
  local out = {}
  for k, val in pairs(v) do out[k] = deepCopy(val) end
  return out
end

local function sortedNumericKeys(t)
  local keys = {}
  for k in pairs(t) do
    if type(k) == 'number' then keys[#keys + 1] = k end
  end
  table.sort(keys)
  return keys
end

--- Find a real captured prototype node for the requested shape in the golden
--- fixture (`sampleSettings.RetouchAreas[i].Masks[1].What`).
local function findPrototype(golden, shape)
  local areas = golden and golden.sampleSettings and golden.sampleSettings.RetouchAreas
  if type(areas) ~= 'table' then return nil end
  local want = (shape == 'paint') and 'Mask/Paint' or 'Mask/Ellipse'
  local keys = sortedNumericKeys(areas)
  for i = 1, #keys do
    local a = areas[keys[i]]
    if type(a) == 'table' and type(a.Masks) == 'table'
      and type(a.Masks[1]) == 'table' and a.Masks[1].What == want then
      return a
    end
  end
  return nil
end

--- Only overwrite keys that already exist on the prototype so we never invent
--- fields the running Lightroom build does not know about.
local function putIf(tbl, key, value)
  if tbl[key] ~= nil then tbl[key] = value end
end

local function newMaskGuid()
  return string.upper(newUuid())
end

local function newSyncId()
  local s = string.upper(newUuid())
  return (s:gsub('-', ''))
end

--- Build one LR RetouchAreas node from a contract spot.
---
--- Verified against real Lightroom Classic 15.1 data (fixtures/lr-retouch-golden.json):
---   ellipse : Masks[1] = { What='Mask/Ellipse', X, Y, SizeX, SizeY, MaskID, MaskSyncID, ... }
---             X/Y = centre (fractions of width / height), SizeX/SizeY = half-size in
---             width fractions (equal => round spot).
---   paint   : Masks[1] = { What='Mask/Paint', Dabs = { 'r <rad>', 'd <x> <y>', ... }, Radius, ... }
---   area    : HealVersion=2, Method='gaussian', SpotType='heal', SourceState, SourceX,
---             OffsetY (= absolute source Y, despite the name), Feather, Opacity,
---             plus camelCase duplicates (centerX/centerY/radius/sourceX/sourceY/...).
---
--- When the golden fixture holds a real prototype for the shape we deep-copy it so
--- every LR-version-specific field is preserved and only geometry/source/ids change;
--- otherwise we emit the same schema from scratch.
local function buildArea(spot, aspect, golden)
  local t = spot.target or {}
  local src = spot.source or {}
  local shape = (t.shape == 'paint') and 'paint' or 'ellipse'
  local feather = tonumber(t.feather) or (shape == 'paint' and 0.55 or 0.70)
  local opacity = tonumber(t.opacity) or 1
  local cx = tonumber(t.cx) or 0
  local cy = tonumber(t.cy) or 0
  local radius = tonumber(t.radius) or 0.01
  local srcX = tonumber(src.cx) or 0
  local srcY = tonumber(src.cy) or 0
  local proto = findPrototype(golden, shape)
  local area, mask

  if proto then
    area = deepCopy(proto)
    if type(area.Masks) ~= 'table' or type(area.Masks[1]) ~= 'table' then
      area.Masks = { {} }
    end
    mask = area.Masks[1]
  else
    area = {
      HealVersion = 2,
      Method = 'gaussian',
      SpotType = 'heal',
      spotType = 'heal',
      SourceState = 'sourceSetExplicitly',
      sourceState = 'sourceSetExplicitly',
      Feather = feather,
      Opacity = opacity,
      opacity = opacity,
      Seed = 2,
      seed = 2,
      SourceX = srcX,
      sourceX = srcX,
      SourceY = srcY,
      sourceY = srcY,
      OffsetY = srcY
    }
    mask = {
      MaskValue = 1,
      MaskBlendMode = 0,
      MaskInverted = false,
      MaskActive = true,
      MaskID = newMaskGuid(),
      MaskSyncID = newSyncId()
    }
    if shape == 'paint' then
      mask.What = 'Mask/Paint'
      mask.Flow = 1
      mask.CenterWeight = 1
      mask.Radius = 0.02
      mask.Dabs = {}
    else
      mask.What = 'Mask/Ellipse'
      mask.X = cx
      mask.Y = cy
      mask.SizeX = radius
      mask.SizeY = radius
      mask.CenterValue = 1
      mask.PerimeterValue = 0
      mask.Alpha = 0
      area.centerX = cx
      area.centerY = cy
      area.radius = radius
    end
    area.Masks = { mask }
  end

  -- Common area fields (kept in sync with the LR 15.1 camelCase duplicates).
  putIf(area, 'Feather', feather)
  putIf(area, 'Opacity', opacity)
  putIf(area, 'opacity', opacity)
  putIf(area, 'SpotType', 'heal')
  putIf(area, 'spotType', 'heal')
  putIf(area, 'SourceState', 'sourceSetExplicitly')
  putIf(area, 'sourceState', 'sourceSetExplicitly')
  putIf(area, 'SourceX', srcX)
  putIf(area, 'sourceX', srcX)
  putIf(area, 'SourceY', srcY)
  putIf(area, 'sourceY', srcY)
  putIf(area, 'OffsetY', srcY)

  if proto then
    putIf(mask, 'MaskID', newMaskGuid())
    putIf(mask, 'MaskSyncID', newSyncId())
    putIf(area, 'CorrectionUUID', newMaskGuid())
  end

  if shape == 'paint' then
    local dabsOut = {}
    local maxR = 0
    local dabs = t.dabs or {}
    for i = 1, #dabs do
      local d = dabs[i] or {}
      local dr = tonumber(d.r) or radius
      if dr > maxR then maxR = dr end
      dabsOut[#dabsOut + 1] = string.format('r %.6f', dr)
      dabsOut[#dabsOut + 1] = string.format('d %.6f %.6f', tonumber(d.x) or 0, tonumber(d.y) or 0)
    end
    if #dabsOut == 0 then
      dabsOut[1] = string.format('r %.6f', radius)
      dabsOut[2] = string.format('d %.6f %.6f', cx, cy)
      maxR = radius
    end
    mask.Dabs = dabsOut
    putIf(mask, 'Radius', maxR > 0 and maxR or radius)
    putIf(area, 'SourceRadius', maxR > 0 and maxR or radius)
  else
    -- New schema (LrC 15.x): Mask/Ellipse with X/Y/SizeX/SizeY.
    if mask.X ~= nil or mask.SizeX ~= nil then
      putIf(mask, 'X', cx)
      putIf(mask, 'Y', cy)
      putIf(mask, 'SizeX', radius)
      putIf(mask, 'SizeY', radius)
    end
    -- Legacy schema (older LrC builds): Top/Left/Bottom/Right in 0..1 image fractions.
    if mask.Left ~= nil or mask.Top ~= nil then
      local a = tonumber(aspect)
      if not a or a <= 0 then a = 1 end
      local ry = radius / a
      putIf(mask, 'Left', cx - radius)
      putIf(mask, 'Right', cx + radius)
      putIf(mask, 'Top', cy - ry)
      putIf(mask, 'Bottom', cy + ry)
      putIf(mask, 'Angle', 0)
      putIf(mask, 'Feather', feather)
      putIf(mask, 'Flipped', true)
    end
    putIf(area, 'centerX', cx)
    putIf(area, 'centerY', cy)
    putIf(area, 'radius', radius)
    putIf(area, 'SourceRadius', radius)
  end

  return area
end

local function copyAreas(src)
  local out = {}
  if type(src) ~= 'table' then return out end
  local max = 0
  for k in pairs(src) do
    if type(k) == 'number' and k > max then max = k end
  end
  for i = 1, max do
    if src[i] ~= nil then out[#out + 1] = src[i] end
  end
  return out
end

local function findPhoto(params)
  local photo = BridgeDaemon.findPhotoByPath(params.rawPath)
  if not photo then photo = BridgeDaemon.findPhotoById(params.photoId) end
  return photo
end

local function aspectOf(photo, params)
  local a = tonumber(params.aspect)
  if a and a > 0 then return a end
  local ok, dim = pcall(function() return photo:getRawMetadata('dimensions') end)
  if ok and type(dim) == 'table' and dim.width and dim.height and dim.width > 0 then
    return dim.height / dim.width
  end
  return 1.5
end

-- Channel 1 -------------------------------------------------------------

local function catalogApply(params)
  local catalog = LrApplication.activeCatalog()
  local photo = findPhoto(params)
  if not photo then return { ok = false, error = 'photo_not_found' } end
  local ds = photo:getDevelopSettings() or {}
  local existing = copyAreas(ds.RetouchAreas)
  local golden = loadGolden()
  local aspect = aspectOf(photo, params)
  local added = {}
  for i = 1, #(params.spots or {}) do
    local sp = params.spots[i]
    -- Auto spots that failed QC stay blocked unless the user confirmed them;
    -- manual / edge_manual spots are always allowed.
    local qcBlocked = sp and sp.verify and sp.verify.passed == false
      and sp.confirmed ~= true and (sp.origin == nil or sp.origin == 'auto')
    if sp and sp.enabled ~= false and not qcBlocked then
      added[#added + 1] = buildArea(sp, aspect, golden)
    end
  end
  if #added == 0 then
    return { ok = true, addedCount = 0, mergedCount = #existing, note = 'no_enabled_spots' }
  end

  local merged = {}
  for i = 1, #existing do merged[#merged + 1] = existing[i] end
  for i = 1, #added do merged[#merged + 1] = added[i] end
  -- Hard safety gate (spec §10.2): abort instead of corrupting user edits.
  if #merged ~= #existing + #added then
    return { ok = false, error = 'merge_length_mismatch' }
  end

  local executed = false
  local title = tostring(params.historyTitle or ('图片试车台自动除脏点 (' .. #added .. '处)'))
  local okWrite, writeErr = pcall(function()
    catalog:withWriteAccessDo(title, function()
      photo:applyDevelopSettings({ RetouchAreas = merged })
      executed = true
    end, { timeout = 15 })
  end)
  if not okWrite then
    log('write error: ' .. tostring(writeErr))
    return { ok = false, error = 'write_failed: ' .. tostring(writeErr) }
  end
  if not executed then
    return { ok = false, error = 'write_gate_not_executed' }
  end

  local dsAfter = photo:getDevelopSettings() or {}
  local after = copyAreas(dsAfter.RetouchAreas)
  if #after < #existing + 1 then
    return { ok = false, error = 'verify_failed_after_write', expected = #existing + #added, actual = #after }
  end

  lastState[tostring(photo.localIdentifier)] = {
    previous = existing,
    addedCount = #added,
    spotIds = params.spotIds
  }
  log('applied ' .. tostring(#added) .. ' spots, total=' .. tostring(#after))
  return { addedCount = #added, mergedCount = #merged, totalAfter = #after, photoId = tostring(photo.localIdentifier) }
end

local function catalogUndo(params)
  local catalog = LrApplication.activeCatalog()
  local photo = findPhoto(params)
  if not photo then return { ok = false, error = 'photo_not_found' } end
  local id = tostring(photo.localIdentifier)
  local prev = lastState[id]
  if not prev then return { ok = false, error = 'no_previous_state' } end
  local executed = false
  local title = tostring(params.historyTitle or '撤回图片试车台除脏点')
  local okWrite, writeErr = pcall(function()
    catalog:withWriteAccessDo(title, function()
      photo:applyDevelopSettings({ RetouchAreas = prev.previous })
      executed = true
    end, { timeout = 15 })
  end)
  if not okWrite or not executed then
    return { ok = false, error = 'undo_failed: ' .. tostring(writeErr or 'write_gate_not_executed') }
  end
  lastState[id] = nil
  return { ok = true, restored = #prev.previous }
end

-- Channel 2 -------------------------------------------------------------

--- Lightroom names RAW sidecars by REPLACING the raw extension:
--- `DSC_5168.NEF` -> `DSC_5168.xmp` (verified against a real LrC 15.1 capture).
local function xmpSidecarFor(rawPath)
  if not rawPath or rawPath == '' then return nil end
  local lower = rawPath:lower()
  if lower:match('%.dng$') or lower:match('%.jpe?g$') or lower:match('%.tiff?$') or lower:match('%.png$') then
    return nil
  end
  if lower:match('%.xmp$') then return rawPath end
  local base = rawPath:gsub('%.[^%./\\]+$', '')
  local sidecar = base .. '.xmp'
  local upper = base .. '.XMP'
  if not LrFileUtils.exists(sidecar) and LrFileUtils.exists(upper) then return upper end
  return sidecar
end

local function sleepSafe(sec)
  local ok = pcall(function() LrTasks.sleep(sec) end)
  if not ok then LrTasks.sleep(sec) end
end

local function xmpSaveMetadata(params)
  local photo = findPhoto(params)
  if not photo then return { ok = false, error = 'photo_not_found' } end
  local rawPath = ''
  pcall(function() rawPath = photo:getRawMetadata('path') or '' end)
  if rawPath == '' then rawPath = params.rawPath or '' end
  local sidecar = xmpSidecarFor(rawPath)
  if not sidecar then return { ok = false, error = 'dng_requires_channel1' } end

  local okSave, saveErr = pcall(function() photo:saveMetadata() end)
  if not okSave then
    log('saveMetadata error: ' .. tostring(saveErr))
    return { ok = false, error = 'save_metadata_failed: ' .. tostring(saveErr) }
  end

  -- Wait for the sidecar to exist and its modification time to settle.
  local stable = 0
  local lastMtime = nil
  for i = 1, 30 do
    sleepSafe(0.3)
    local exists = LrFileUtils.exists(sidecar)
    if exists then
      local okM, mtime = pcall(function() return LrFileUtils.modificationDate(sidecar) end)
      if not okM or mtime == nil then
        -- API unavailable on this LR build: fixed settle wait
        sleepSafe(1.2)
        break
      end
      if lastMtime ~= nil and mtime == lastMtime then
        stable = stable + 1
        if stable >= 2 then break end
      else
        stable = 0
      end
      lastMtime = mtime
    end
  end
  if not LrFileUtils.exists(sidecar) then
    return { ok = false, error = 'xmp_not_written' }
  end
  return { xmpPath = sidecar }
end

local function xmpReadMetadata(params)
  local photo = findPhoto(params)
  if not photo then return { ok = false, error = 'photo_not_found' } end
  local okRead, err = pcall(function() photo:readMetadata() end)
  if not okRead then
    log('readMetadata error: ' .. tostring(err))
    pcall(function()
      LrDialogs.message(
        '图片试车台：需要手动回读元数据',
        '当前 Lightroom 版本不支持无感回读。请在 Lightroom 中按 ⌘S（macOS）/ Ctrl+S（Windows），或执行菜单「元数据 ▸ 从文件读取元数据」，即可看到新写入的除脏点。',
        'info'
      )
    end)
    return { ok = true, manual = true }
  end
  return { ok = true, manual = false }
end

-- Entry -----------------------------------------------------------------

function M.handle(params)
  local p = params or {}
  local channel = p.channel or 'catalog'
  local phase = p.phase or 'apply'
  if channel == 'xmp' or channel == 'xmp-auto' then
    if phase == 'saveMetadata' then return xmpSaveMetadata(p) end
    if phase == 'readMetadata' then return xmpReadMetadata(p) end
    return { ok = false, error = 'unsupported_xmp_phase: ' .. tostring(phase) }
  end
  if phase == 'undo' then return catalogUndo(p) end
  return catalogApply(p)
end

M.buildArea = buildArea
M.newUuid = newUuid
M._lastState = lastState

return M
