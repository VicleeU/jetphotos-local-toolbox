--[[
  JPWorkbench.lrplugin · PluginInfo.lua
  Shown in Lightroom's Plug-in Manager.

  Lightroom requires the file named by `LrPluginInfoProvider` to return a TABLE
  with `sectionsForTopOfDialog` / `sectionsForBottomOfDialog` functions. It
  loads this file as soon as the Plug-in Manager opens and indexes the returned
  value directly; returning a function causes the internal error
  "attempt to index a function value".
--]]

return {
  sectionsForTopOfDialog = function(f, propertyTable)
    local BridgeDaemon = require 'BridgeDaemon'
    local status = BridgeDaemon.getStatusText()
    return {
      {
        title = 'JP Workbench · 图片试车台联动',
        synopsis = '版本 1.0.0\n' .. status .. '\n\n' ..
          '用法：\n' ..
          '1. 先启动「图片试车台」桌面端；\n' ..
          '2. 在图库选中一张或多张照片 → 图库 ▸ 增效工具额外信息 ▸ 图片试车台 · 打开（单张进精审，多张进批量检测）；\n' ..
          '3. 在试车台完成脏点确认后点击「应用到 Lightroom」。'
      }
    }
  end
}
