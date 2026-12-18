--[[
  JPWorkbench.lrplugin · BridgeDaemon.lua
  Background Lua task that talks to the desktop app's local bridge
  (127.0.0.1:<port>, token from ~/.jp-toolbox/lr-bridge.json, protocol v1).

  Responsibilities:
    - heartbeat bridge.ping every ~10s (bridge TTL is 45s)
    - long-poll POST /v1/poll?wait=1500 for commands
    - dispatch: catalog.findPhoto, retouch.apply, photo.reexportPreview, photo.exportLensReference, photo.enhanceView, photo.focus
    - answer via POST /v1/reply
  All HTTP calls are kept short (<= 4s) so Lightroom stays responsive.
--]]

local LrHttp = import 'LrHttp'
local LrPathUtils = import 'LrPathUtils'
local LrFileUtils = import 'LrFileUtils'
local LrApplication = import 'LrApplication'
local LrTasks = import 'LrTasks'

local Json = require 'MiniJson'
-- Lightroom runs Lua 5.1: the std pcall is a C-call boundary that forbids
-- yielding (LrHttp.post, LrTasks.sleep, LrExportSession, withWriteAccessDo,
-- getRawMetadata...). LrTasks.pcall is the yield-safe replacement.
local pcall = LrTasks.pcall or pcall


local M = {}
M.PLUGIN_VERSION = '1.0.1'

local homeDir = LrPathUtils.getStandardFilePath('home')
local toolboxDir = LrPathUtils.child(homeDir, '.jp-toolbox')
local configPath = LrPathUtils.child(toolboxDir, 'lr-bridge.json')
local logPath = LrPathUtils.child(toolboxDir, 'lr-plugin.log')

local state = {
  started = false,
  running = false,
  connected = false,
  lastPing = 0,
  lastOkAt = 0,
  lastError = ''
}

local function ensureDir()
  pcall(function()
    if not LrFileUtils.exists(toolboxDir) then
      LrFileUtils.createAllDirectories(toolboxDir)
    end
  end)
end

local function log(msg)
  pcall(function()
    ensureDir()
    local f = io.open(logPath, 'a')
    if f then
      f:write(os.date('%Y-%m-%d %H:%M:%S ') .. tostring(msg) .. '\n')
      f:close()
    end
  end)
end

local function readConfig()
  local f = io.open(configPath, 'r')
  if not f then return nil end
  local txt = f:read('*a')
  f:close()
  if not txt or txt == '' then return nil end
  local cfg = Json.decode(txt)
  if type(cfg) == 'table' and type(cfg.port) == 'number' and type(cfg.token) == 'string' then
    return cfg
  end
  return nil
end

local function post(cfg, pathname, body, timeout)
  local url = 'http://127.0.0.1:' .. tostring(cfg.port) .. pathname
  -- Lightroom SDK LrHttp requires headers as a table of { field, value } tables
  -- (NOT "Name: Value" strings), and its signature is:
  --   LrHttp.post(url, postBody, headers, method, timeout)
  local headers = {
    { field = 'Content-Type', value = 'application/json' },
    { field = 'X-JP-Token', value = cfg.token }
  }
  local okCall, res = pcall(function()
    return LrHttp.post(url, Json.encode(body or {}), headers, 'POST', timeout or 10)
  end)
  if not okCall then return nil, 'http_error:' .. tostring(res) end
  if not res then return nil, 'http_no_response' end
  local data = Json.decode(res)
  if data == nil then return nil, 'invalid_json' end
  return data
end

local function rpc(cfg, method, params, timeout)
  local res, err = post(cfg, '/v1/rpc', { method = method, params = params or {} }, timeout or 8)
  if not res then return nil, err end
  if res.ok == false then return nil, res.error or 'rpc_failed' end
  return res
end

local function normalizeBase(name)
  local s = tostring(name or '')
  s = s:match('([^/\\]+)$') or s
  s = s:gsub('%.[Xx][Mm][Pp]$', '')
  s = s:gsub('%.[^%.]+$', '')
  return s:lower()
end

local function safeMetadata(photo, key)
  local ok, v = pcall(function() return photo:getFormattedMetadata(key) end)
  if ok and type(v) == 'string' and v ~= '' then return v end
  ok, v = pcall(function() return photo:getRawMetadata(key) end)
  if ok and type(v) == 'string' then return v end
  return ''
end

local function formatCaptureTime(photo)
  local s = safeMetadata(photo, 'dateTimeOriginal')
  if s ~= '' then return s end
  local ok, t = pcall(function() return photo:getRawMetadata('dateTimeOriginal') end)
  if ok and type(t) == 'table' then
    return string.format('%04d-%02d-%02dT%02d:%02d:%02d',
      t.year or 1970, t.month or 1, t.day or 1, t.hour or 0, t.minute or 0, t.second or 0)
  end
  return ''
end

local function candidateFrom(photo)
  local okPath, p = pcall(function() return photo:getRawMetadata('path') end)
  local path = (okPath and p) or ''
  local okId, id = pcall(function() return photo.localIdentifier end)
  return {
    path = path,
    photoId = tostring((okId and id) or ''),
    fileName = LrPathUtils.leafName(path),
    captureTime = formatCaptureTime(photo),
    cameraModel = safeMetadata(photo, 'cameraModel')
  }
end

function M.findPhotoByPath(rawPath)
  if not rawPath or rawPath == '' then return nil end
  local catalog = LrApplication.activeCatalog()
  if not catalog then return nil end
  local ok, photo = pcall(function() return catalog:findPhotoByPath(rawPath) end)
  if ok and photo then return photo end
  -- Fallback: linear scan (handles case/separator differences)
  local target = tostring(rawPath):lower():gsub('\\', '/')
  local okAll, photos = pcall(function() return catalog:getAllPhotos() end)
  if not okAll or not photos then return nil end
  for i = 1, #photos do
    local okP, p = pcall(function() return photos[i]:getRawMetadata('path') end)
    if okP and p and tostring(p):lower():gsub('\\', '/') == target then
      return photos[i]
    end
  end
  return nil
end

function M.findPhotoById(photoId)
  if not photoId or tostring(photoId) == '' then return nil end
  local catalog = LrApplication.activeCatalog()
  if not catalog then return nil end
  local okAll, photos = pcall(function() return catalog:getAllPhotos() end)
  if not okAll or not photos then return nil end
  local want = tostring(photoId)
  for i = 1, #photos do
    local okId, id = pcall(function() return photos[i].localIdentifier end)
    if okId and tostring(id) == want then return photos[i] end
  end
  return nil
end

function M.findPhotos(params)
  local q = params or {}
  local candidates = {}
  local rawPath = q.rawPath or ''
  if rawPath ~= '' then
    local p = M.findPhotoByPath(rawPath)
    if p then candidates[#candidates + 1] = candidateFrom(p) end
  end
  local base = normalizeBase(q.baseName or q.fileName or '')
  local catalog = LrApplication.activeCatalog()
  if catalog and base ~= '' then
    local okAll, photos = pcall(function() return catalog:getAllPhotos() end)
    if okAll and photos then
      for i = 1, #photos do
        local okP, p = pcall(function() return photos[i]:getRawMetadata('path') end)
        if okP and p and normalizeBase(LrPathUtils.leafName(p)) == base then
          local dup = false
          for j = 1, #candidates do
            if candidates[j].path == p then dup = true; break end
          end
          if not dup then
            candidates[#candidates + 1] = candidateFrom(photos[i])
            if #candidates >= 20 then break end
          end
        end
      end
    end
  end
  return { candidates = candidates }
end

local function dispatch(method, params)
  if method == 'catalog.findPhoto' then
    return M.findPhotos(params)
  elseif method == 'retouch.apply' then
    local RetouchWriter = require 'RetouchWriter'
    return RetouchWriter.handle(params or {})
  elseif method == 'session.prepareFromPath' then
    local p = params or {}
    local photo = M.findPhotoByPath(p.rawPath) or M.findPhotoById(p.photoId)
    if not photo then return { ok = false, error = 'photo_not_found' } end
    local PreviewExport = require 'PreviewExport'
    local WorkbenchMenu = require 'WorkbenchMenu'
    local jpg = PreviewExport.exportPreview(photo)
    local session = WorkbenchMenu.buildSession(photo, jpg, p.mode == 'auto' and 'auto' or 'review')
    local okSession, err = M.sessionFromLR(session)
    if not okSession then return { ok = false, error = err or 'session_failed' } end
    return { ok = true, photoId = session.photoId }
  elseif method == 'photo.reexportPreview' then
    local PreviewExport = require 'PreviewExport'
    local p = params or {}
    local photo = M.findPhotoByPath(p.rawPath) or M.findPhotoById(p.photoId)
    if not photo then return { ok = false, error = 'photo_not_found' } end
    local outPath = PreviewExport.exportPreview(photo, p)
    if not outPath then return { ok = false, error = 'export_failed' } end
    return { path = outPath }
  elseif method == 'photo.exportLensReference' then
    local PreviewExport = require 'PreviewExport'
    local p = params or {}
    local photo = M.findPhotoByPath(p.rawPath) or M.findPhotoById(p.photoId)
    if not photo then return { ok = false, error = 'photo_not_found' } end
    return PreviewExport.exportLensReference(photo, p)
  elseif method == 'photo.enhanceView' then
    local EnhanceView = require 'EnhanceView'
    return EnhanceView.handle(params or {})
  elseif method == 'photo.focus' then
    local p = params or {}
    local photo = M.findPhotoByPath(p.rawPath) or M.findPhotoById(p.photoId)
    if not photo then return { ok = false, error = 'photo_not_found' } end
    local catalog = LrApplication.activeCatalog()
    local ok = pcall(function() catalog:setSelectedPhotos(photo, { photo }) end)
    return { ok = ok }
  end
  return { ok = false, error = 'unknown_command: ' .. tostring(method) }
end

local function dispatchSafely(method, params)
  local ok, result = pcall(dispatch, method, params)
  if not ok then
    log('dispatch error [' .. tostring(method) .. ']: ' .. tostring(result))
    return nil, tostring(result)
  end
  if type(result) == 'table' and result.ok == false then
    return nil, result.error or 'command_failed'
  end
  return result
end

local catalogPathCache = ''

local function currentCatalogPath()
  local ok, p = pcall(function() return LrApplication.activeCatalog():getPath() end)
  if ok and type(p) == 'string' then catalogPathCache = p end
  return catalogPathCache
end

local function ping(cfg)
  local res, err = rpc(cfg, 'bridge.ping', {
    lrVersion = tostring(LrApplication.versionString()),
    catalogPath = currentCatalogPath(),
    pluginVersion = M.PLUGIN_VERSION,
    capabilities = { channel1 = true, channel2 = true }
  }, 6)
  if res then
    state.connected = true
    state.lastOkAt = os.time()
    state.lastError = ''
    return true
  end
  state.connected = false
  state.lastError = tostring(err or 'ping_failed')
  return false
end

local function daemonLoop()
  ensureDir()
  log('daemon started, config=' .. configPath)
  local wasConnected = false
  while state.running do
    local ok, err = pcall(function()
      local cfg = readConfig()
      if not cfg then
        if state.connected then log('bridge config missing') end
        state.connected = false
        wasConnected = false
        LrTasks.sleep(2)
        return
      end
      local now = os.time()
      if (not state.connected) or (now - state.lastOkAt >= 10) then
        ping(cfg)
        if state.connected and not wasConnected then
          log('bridge connected port=' .. tostring(cfg.port))
        elseif (not state.connected) and wasConnected then
          log('bridge disconnected: ' .. tostring(state.lastError))
        end
        wasConnected = state.connected
      end
      if not state.connected then
        LrTasks.sleep(1)
        return
      end
      local res = post(cfg, '/v1/poll?wait=1500', {}, 4)
      if res and type(res.commands) == 'table' and #res.commands > 0 then
        for i = 1, #res.commands do
          local cmd = res.commands[i]
          if cmd and cmd.id and cmd.method then
            local result, derr = dispatchSafely(cmd.method, cmd.params)
            if result == nil then
              post(cfg, '/v1/reply', { id = cmd.id, ok = false, error = tostring(derr or 'plugin_error') }, 8)
            else
              post(cfg, '/v1/reply', { id = cmd.id, ok = true, result = result }, 8)
            end
          end
        end
      end
    end)
    if not ok then
      state.lastError = tostring(err)
      log('loop error: ' .. tostring(err))
      LrTasks.sleep(1)
    end
  end
  log('daemon stopped')
end

function M.ensureStarted()
  if state.started then return end
  state.started = true
  state.running = true
  LrTasks.startAsyncTask(daemonLoop)
end

function M.stop()
  state.running = false
end

function M.isConnected()
  return state.connected
end

function M.getConfig()
  return readConfig()
end

--- Send a session payload to the bridge (used by WorkbenchMenu).
function M.sessionFromLR(session)
  local cfg = readConfig()
  if not cfg then return false, 'bridge_not_found' end
  local res, err = rpc(cfg, 'session.openFromLR', { session = session }, 10)
  if not res then return false, err or 'session_failed' end
  return true
end

function M.getStatusText()
  local cfg = readConfig()
  if not cfg then
    return '桥接状态：未找到 ~/.jp-toolbox/lr-bridge.json（请先启动图片试车台桌面端）'
  end
  if state.connected then
    return '桥接状态：已连接 127.0.0.1:' .. tostring(cfg.port)
  end
  return '桥接状态：已发现配置（端口 ' .. tostring(cfg.port) .. '），尚未连接' ..
    (state.lastError ~= '' and ('；最近错误：' .. state.lastError) or '')
end

M.post = post
M.rpc = rpc

return M
