--[[
  JPWorkbench.lrplugin · PreviewExport.lua
  Render a JPEG preview of a photo into the shared temp folder so the desktop
  app can show it in the Check for Dust workbench.
--]]

local LrExportSession = import 'LrExportSession'
local LrPathUtils = import 'LrPathUtils'
local LrFileUtils = import 'LrFileUtils'
local LrTasks = import 'LrTasks'
local LrApplication = import 'LrApplication'
-- Lightroom runs Lua 5.1: the std pcall is a C-call boundary that forbids
-- yielding (LrHttp.post, LrTasks.sleep, LrExportSession, withWriteAccessDo,
-- getRawMetadata...). LrTasks.pcall is the yield-safe replacement.
local pcall = LrTasks.pcall or pcall


local M = {}

function M.defaultDir()
  local dir = LrPathUtils.child(LrPathUtils.getStandardFilePath('temp'), 'JPWorkbench')
  pcall(function()
    if not LrFileUtils.exists(dir) then LrFileUtils.createAllDirectories(dir) end
  end)
  return dir
end

--- @param photo LrPhoto
--- @param opts { maxEdge?: number, destDir?: string, quality?: number }
--- @return string|nil outPath
function M.exportPreview(photo, opts)
  local o = opts or {}
  if not photo then return nil end
  local maxEdge = tonumber(o.maxEdge) or 1600
  local dir = o.destDir or M.defaultDir()
  pcall(function()
    if not LrFileUtils.exists(dir) then LrFileUtils.createAllDirectories(dir) end
  end)
  local settings = {
    LR_exportServiceProvider = 'com.adobe.ag.export.file',
    LR_export_destinationType = 'specificFolder',
    LR_export_destinationPathPrefix = dir,
    LR_export_useSubfolder = false,
    LR_format = 'JPEG',
    LR_jpeg_quality = tonumber(o.quality) or 0.9,
    LR_export_colorSpace = 'sRGB',
    LR_size_doConstrain = true,
    LR_size_maxWidth = maxEdge,
    LR_size_maxHeight = maxEdge,
    LR_size_resizeType = 'longEdge',
    LR_size_doNotEnlarge = false,
    LR_outputSharpeningOn = false,
    LR_collisionHandling = 'overwrite',
    LR_renamingTokensOn = false,
    LR_minimizeEmbeddedMetadata = false,
    LR_removeLocationMetadata = false
  }
  local outPath = nil
  local ok, err = pcall(function()
    local session = LrExportSession {
      photosToExport = { photo },
      exportSettings = settings
    }
    for _, rendition in session:renditions { stopIfCanceled = true } do
      local success, pathOrMessage = rendition:waitForRender()
      if success then outPath = pathOrMessage end
    end
  end)
  if not ok then return nil end
  return outPath
end

--- Export fileName-safe temp preview for a list of photos (batch entry).
function M.exportBatch(photos, opts)
  local out = {}
  for i = 1, #(photos or {}) do
    local p = M.exportPreview(photos[i], opts)
    if p then out[#out + 1] = p end
  end
  return out
end

--- Export a reference preview with lens corrections temporarily DISABLED.
-- Lightroom renders the normal preview with the photo's lens profile applied
-- (embedded "Camera Settings", .lcp or manual distortion). The warp is not
-- exposed through the SDK, so the desktop app fits it by registering this
-- uncorrected reference against the normal preview. Settings are restored
-- right after the export (even if the export fails).
-- @param photo LrPhoto
-- @param opts { maxEdge?: number, destDir?: string, rawPath?: string }
-- @return table { ok, active?, path?, error? }
function M.exportLensReference(photo, opts)
  local o = opts or {}
  if not photo then return { ok = false, error = 'no_photo' } end
  local maxEdge = tonumber(o.maxEdge) or 1600
  local okDs, ds = pcall(function() return photo:getDevelopSettings() end)
  if not okDs or type(ds) ~= 'table' then return { ok = false, error = 'no_settings' } end
  local active = (ds.EnableLensCorrections == true)
    or (tonumber(ds.LensProfileEnable) or 0) ~= 0
    or (tonumber(ds.LensManualDistortionAmount) or 0) ~= 0
  if not active then return { ok = true, active = false, path = '' } end
  local catalog = LrApplication.activeCatalog()
  if not catalog then return { ok = false, error = 'no_catalog' } end
  -- Only touch keys that exist in the current settings so restoring is exact.
  local keys = { 'EnableLensCorrections', 'LensProfileEnable', 'LensManualDistortionAmount', 'AutoLateralCA' }
  local orig, disable = {}, {}
  for _, k in ipairs(keys) do
    if ds[k] ~= nil then orig[k] = ds[k] end
  end
  if orig.EnableLensCorrections ~= nil then disable.EnableLensCorrections = false end
  if orig.LensProfileEnable ~= nil then disable.LensProfileEnable = 0 end
  if orig.LensManualDistortionAmount ~= nil then disable.LensManualDistortionAmount = 0 end
  if orig.AutoLateralCA ~= nil then disable.AutoLateralCA = 0 end
  if next(disable) == nil then return { ok = true, active = false, path = '' } end

  local okW, errW = pcall(function()
    catalog:withWriteAccessDo('JP lens reference (off)', function()
      photo:applyDevelopSettings(disable)
    end, { timeout = 15 })
  end)
  if not okW then return { ok = false, error = 'write_failed:' .. tostring(errW) } end
  -- let Lightroom settle the develop pipeline before rendering
  LrTasks.sleep(0.5)

  -- Always export the reference into its own sub-folder: exporting into the
  -- same folder would overwrite the normal preview file (same photo name).
  local refDir = o.destDir or LrPathUtils.child(M.defaultDir(), 'lensref')
  local outPath = nil
  local okE, res = pcall(function()
    return M.exportPreview(photo, { maxEdge = maxEdge, destDir = refDir, quality = o.quality })
  end)
  if okE then outPath = res end

  local okR, errR = pcall(function()
    catalog:withWriteAccessDo('JP lens reference (restore)', function()
      photo:applyDevelopSettings(orig)
    end, { timeout = 15 })
  end)
  LrTasks.sleep(0.3)
  if not okR then
    return { ok = false, error = 'restore_failed:' .. tostring(errR), path = outPath or '', active = true }
  end
  if not outPath then return { ok = false, error = 'export_failed', active = true } end
  return { ok = true, active = true, path = outPath }
end

-- keep import referenced for LR module loaders that inspect requires
local _ = LrApplication
local _unused = _

return M
