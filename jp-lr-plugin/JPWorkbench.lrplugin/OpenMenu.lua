--[[
  JPWorkbench.lrplugin · OpenMenu.lua
  Menu entry: 图片试车台 · 打开
  Single entry point: opens the selected photo(s) in the desktop app.
  Mode is chosen automatically by WorkbenchMenu: 1 photo -> review,
  multiple -> batch auto.
--]]

local LrDialogs = import 'LrDialogs'
local LrTasks = import 'LrTasks'
-- Lightroom runs Lua 5.1: the std pcall is a C-call boundary that forbids
-- yielding (LrHttp.post, LrTasks.sleep, LrExportSession, withWriteAccessDo,
-- getRawMetadata...). LrTasks.pcall is the yield-safe replacement.
local pcall = LrTasks.pcall or pcall


LrTasks.startAsyncTask(function()
  local ok, err = pcall(function()
    local WorkbenchMenu = require 'WorkbenchMenu'
    WorkbenchMenu.run(nil)
  end)
  if not ok then
    LrDialogs.message('图片试车台', '打开入口出错：' .. tostring(err), 'critical')
  end
end)
