--[[
  JPWorkbench.lrplugin · WorkbenchMenu.lua
  Unified entry dispatcher (图片试车台 · 打开).

  Invoked by OpenMenu.lua with mode nil or an explicit mode string:
    run(nil)    -> auto: 1 selected photo -> 'review', multiple -> 'auto'
    run('review')  -> export 1600px preview, send session to 试车台 review workbench
    run('auto')    -> export preview, send session with mode 'auto'
--]]

local LrApplication = import 'LrApplication'
local LrDialogs = import 'LrDialogs'
local LrTasks = import 'LrTasks'
local LrPathUtils = import 'LrPathUtils'
local LrApplicationView = import 'LrApplicationView'
local LrHttp = import 'LrHttp'

local BridgeDaemon = require 'BridgeDaemon'
local PreviewExport = require 'PreviewExport'
-- Lightroom runs Lua 5.1: the std pcall is a C-call boundary that forbids
-- yielding (LrHttp.post, LrTasks.sleep, LrExportSession, withWriteAccessDo,
-- getRawMetadata...). LrTasks.pcall is the yield-safe replacement.
local pcall = LrTasks.pcall or pcall


local M = {}

local function safeMeta(photo, key)
  local ok, v = pcall(function() return photo:getFormattedMetadata(key) end)
  if ok and type(v) == 'string' and v ~= '' then return v end
  ok, v = pcall(function() return photo:getRawMetadata(key) end)
  if ok and type(v) == 'string' then return v end
  return ''
end

local function captureTime(photo)
  local s = safeMeta(photo, 'dateTimeOriginal')
  if s ~= '' then return s end
  local ok, t = pcall(function() return photo:getRawMetadata('dateTimeOriginal') end)
  if ok and type(t) == 'table' then
    return string.format('%04d-%02d-%02dT%02d:%02d:%02d',
      t.year or 1970, t.month or 1, t.day or 1, t.hour or 0, t.minute or 0, t.second or 0)
  end
  return ''
end

function M.buildSession(photo, jpgPath, mode)
  local okPath, path = pcall(function() return photo:getRawMetadata('path') end)
  local rawPath = (okPath and path) or ''
  local okDs, ds = pcall(function() return photo:getDevelopSettings() end)
  ds = (okDs and type(ds) == 'table') and ds or {}
  local existing = ds.RetouchAreas or {}
  ds.RetouchAreas = nil
  local okId, id = pcall(function() return photo.localIdentifier end)
  -- stored pixel-array dimensions: the desktop app needs them to rotate the
  -- crop rectangle in real pixel space instead of normalised space
  local okDim, dim = pcall(function() return photo:getRawMetadata('dimensions') end)
  local rawWidth, rawHeight = 0, 0
  if okDim and type(dim) == 'table' then
    rawWidth = tonumber(dim.width) or tonumber(dim[1]) or 0
    rawHeight = tonumber(dim.height) or tonumber(dim[2]) or 0
  end
  return {
    photoId = tostring((okId and id) or ''),
    rawPath = rawPath,
    fileName = LrPathUtils.leafName(rawPath),
    rawWidth = rawWidth,
    rawHeight = rawHeight,
    tempExportJpgPath = jpgPath or '',
    captureTime = captureTime(photo),
    cameraModel = safeMeta(photo, 'cameraModel'),
    existingRetouchAreas = existing,
    developSettings = ds,
    mode = mode == 'auto' and 'auto' or 'review'
  }
end

--- Wait up to `seconds` for the bridge config to exist AND the daemon to be connected.
local function waitBridge(seconds)
  local deadline = os.time() + seconds
  while os.time() < deadline do
    if BridgeDaemon.getConfig() and BridgeDaemon.isConnected() then return true end
    LrTasks.sleep(0.4)
  end
  return (BridgeDaemon.getConfig() and BridgeDaemon.isConnected()) and true or false
end

--- Make sure the desktop app's bridge is reachable; if not, launch the app
--- through its registered URL scheme (jptoolbox://) and wait for the daemon
--- to reconnect.
local function ensureBridgeReady()
  if BridgeDaemon.getConfig() and BridgeDaemon.isConnected() then return true end
  -- an existing config may belong to a daemon that is just reconnecting
  if BridgeDaemon.getConfig() and waitBridge(1.5) then return true end
  pcall(function() LrDialogs.showBezel('正在自动启动「图片试车台」…', 2.0) end)
  local okOpen = pcall(function() LrHttp.openUrlInBrowser('jptoolbox://open') end)
  if not okOpen then return false end
  return waitBridge(30)
end

function M.run(mode, photos)
  BridgeDaemon.ensureStarted()
  local catalog = LrApplication.activeCatalog()
  local targets = photos or catalog:getTargetPhotos()
  if not targets or #targets == 0 then
    LrDialogs.message('图片试车台', '请先在 Lightroom 中选中至少一张照片。', 'warning')
    return
  end
  -- unified entry: pick the flow by selection size when no explicit mode
  if mode ~= 'review' and mode ~= 'auto' then
    mode = #targets == 1 and 'review' or 'auto'
  end
  if not BridgeDaemon.getConfig() then
    LrDialogs.message(
      '图片试车台',
      '未检测到图片试车台桌面端。\n请先启动「图片试车台」，进入 设置 ▸ Lightroom 联动 确认桥接服务已启动，然后重试。',
      'warning'
    )
    return
  end
  local total = #targets
  local sent = 0
  local lastErr = ''
  for i = 1, total do
    local jpgPath = PreviewExport.exportPreview(targets[i])
    local session = M.buildSession(targets[i], jpgPath, mode)
    session.batch = { index = i, total = total }
    local ok, err = BridgeDaemon.sessionFromLR(session)
    if ok then
      sent = sent + 1
    else
      lastErr = tostring(err or 'session_failed')
    end
    if total > 1 and i < total then
      LrTasks.sleep(1.5)
    end
  end
  if sent > 0 then
    pcall(function() LrApplicationView.switchToModule('library') end)
    pcall(function()
      LrDialogs.showBezel(mode == 'auto'
        and ('已发送 ' .. sent .. ' 张到图片试车台（自动除脏，逐张回写 LR）')
        or '已发送到图片试车台，请切到试车台完成除脏点', 2.5)
    end)
  else
    LrDialogs.message('图片试车台', '发送到试车台失败：' .. lastErr, 'critical')
  end
end

return M
