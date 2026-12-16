# 安全说明 / Security Policy

## 支持的版本

目前由维护者支持最新的 GitHub Release 版本（当前为 `v1.0.1`，Windows x64；`v1.0.0`，macOS Apple Silicon）。

## 报告安全问题

请不要在公开 Issue 中披露安全漏洞或敏感细节。请通过 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 私下报告（GitHub Private Vulnerability Reporting）。

报告时请尽量包含：

- 受影响的版本与系统环境；
- 问题描述与影响范围；
- 最小复现步骤或 PoC（如适用）；
- 建议的缓解/修复思路（可选）。

请在修复发布前避免公开披露。

## 安全边界与设计说明

- **渲染层隔离**：主窗口开启 `contextIsolation`、关闭 `nodeIntegration`；渲染页只能通过 `preload.js` 暴露的 `window.__jpDesktop` 白名单调用主进程能力。外部链接与页面内跳转一律交给系统浏览器打开。
- **独立会话分区**：快捷上传窗口使用 `persist:jp-upload`，统计台使用 `persist:jp-stats`，与主窗口及彼此隔离。
- **凭据保存**：用户主动选择保存的登录凭据仅保存在本机用户数据目录，使用 Electron `safeStorage` 加密；Cookie 按站点白名单保存在各自会话分区。项目不会将凭据、Cookie、上传文件发送到任何自有服务器。
- **临时上传中转**：`jp-relay` 仅用于官方图比对功能，接收的原图在短时间内自动清理，不转码、不长期保存；默认部署仅供工具自身调用，自建部署请自行加访问控制与 HTTPS。
- **原生工具**：`jp-vision` 为本机 Swift 可执行文件，图片仅在本地临时目录处理后删除。
- **模型与训练**：仓库不包含任何用户照片或训练数据集。

## 使用提醒

- 请只从官方 GitHub Release 或本仓库首页给出的发布链接下载安装包，并核对 SHA-256。
- 当前发布包未做 Apple 开发者公证，首次打开需要手动放行；请仅在你信任来源的前提下放行。
- 使用第三方修改版/重打包版本的风险由使用者自行承担；AGPL-3.0 允许他人再分发修改版，请自行判断来源可信度。
