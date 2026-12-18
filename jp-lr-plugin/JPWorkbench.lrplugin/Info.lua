--[[
  JPWorkbench.lrplugin · Info.lua
  Lightroom Classic plugin manifest for 图片试车台 (JetPhotos Local Toolbox).
  Protocol v1 companion: lr-bridge/server.js
--]]

return {
  LrSdkVersion = 6.0,
  LrSdkMinimumVersion = 6.0,
  LrToolkitIdentifier = 'com.jetphotos.workbench',
  LrPluginName = 'JP Workbench · 图片试车台联动',
  LrPluginInfoUrl = 'https://vicleeu.github.io/jetphotos-local-toolbox/',
  LrPluginInfoProvider = 'PluginInfo.lua',

  VERSION = { major = 1, minor = 0, revision = 1, build = 5 },

  LrInitPlugin = 'Init.lua',
  LrForceInitPlugin = true,

  LrLibraryMenuItems = {
    {
      title = '图片试车台 · 打开',
      file = 'OpenMenu.lua'
    }
  },

  -- Also expose the command under File > Plug-in Extras (users often look
  -- there). Both menu lists resolve to the same script; valid enabledWhen
  -- values are photosAvailable / photosSelected / videosSelected /
  -- anythingSelected (anything else makes LrC drop ALL menu items).
  LrExportMenuItems = {
    {
      title = '图片试车台 · 打开',
      file = 'OpenMenu.lua',
      enabledWhen = 'photosSelected'
    }
  }
}
