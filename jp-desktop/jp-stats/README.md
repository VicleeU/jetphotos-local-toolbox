# JP 统计台 · 独立子模块 (`jp-desktop/jp-stats`)

本目录与「图片试车台」本体（`jetphotos-tools/index.html`、`jp-desktop/main.js`、`jp-desktop/native/`）**完全解耦、互不干扰**：

- **独立窗口与生命周期**：由 `index.js` 独立托管，主程序仅保留一个打开入口。
- **独立存储分区**：使用 Electron 独立分区 `persist:jp-stats`，Cookie、摄影师缓存、主题和语言设置与「图片试车台」完全隔离。
- **无业务耦合**：双方不交换图片、状态或缓存数据。

## 如何单独更新 JP 统计台（不影响图片试车台）

1. 在 `<上游统计台源码目录>/jetphotos-stats-public` 完成构建，生成最新公共产物 `dist/jp-stats-engine.js`（确保不含任何个人隐私数据）。
2. 将该文件直接覆盖复制到：
   ```bash
   cp <上游统计台源码目录>/jetphotos-stats-public/dist/jp-stats-engine.js \
      ~/Documents/图片试车台/jp-desktop/jp-stats/engine/jp-stats-engine.js
   ```
3. 在 `jp-desktop/` 目录执行 `npm run build:mac` 重新打包即可。
