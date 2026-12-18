--[[
  JPWorkbench.lrplugin · Init.lua
  Starts the background bridge daemon when Lightroom loads the plugin.
--]]

local LrTasks = import 'LrTasks'
-- Lightroom runs Lua 5.1: the std pcall is a C-call boundary that forbids
-- yielding (LrHttp.post, LrTasks.sleep, LrExportSession, withWriteAccessDo,
-- getRawMetadata...). LrTasks.pcall is the yield-safe replacement.
local pcall = LrTasks.pcall or pcall

LrTasks.startAsyncTask(function()
  local ok, BridgeDaemon = pcall(require, 'BridgeDaemon')
  if ok and BridgeDaemon then
    BridgeDaemon.ensureStarted()
  end
end)
