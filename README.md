# 图片试车台 · 下载页

图片试车台，JetPhotos 本地审图工具。仅支持 macOS / Apple Silicon。

- 下载页：https://vicleeu.github.io/jetphotos-local-toolbox/ （含「快速检查」「快捷上传」「本地审图说明」板块）
- 最新版本：v1.0.0（页面以金色 V1.0.0 徽标标注）
- 支持系统：macOS 11 及以上，仅支持 Apple Silicon（M 系列）；Intel Mac 暂不支持
- Windows 版：待开放

## 安装

1. 打开 DMG，将「图片试车台」拖入「Applications / 应用程序」。
2. 先双击一次；若提示无法验证，打开「系统设置 → 隐私与安全性」，点「仍要打开」。
3. 仍被拦截时，在终端运行：

```sh
xattr -dr com.apple.quarantine /Applications/图片试车台.app
```

## 安装包

`jetphotos-local-toolbox-1.0.0-macOS-arm64.dmg`（133 MB）

GitHub Pages 的下载按钮指向 GitHub Release；WorkBuddy 托管页面（`*.workbuddy.app.workbuddy.host`）的下载按钮自动改为指向随页面一起托管的 `dl/` 目录镜像（本地目录，已列入 `.gitignore`，不进 GitHub 仓库）。

## 校验

SHA-256：`7f96994a0471480130e56d6b147ccf2fa7ea1a7a95380cdbb72099869e511049`

## 说明

- 非 JetPhotos 官方工具。
- 图片默认在本机处理；官方直方图获取与上传功能需联网访问对应网站。
