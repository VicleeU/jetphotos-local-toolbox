# JP 统计台 · 独立子模块 (`jp-desktop/jp-stats`)

本目录与「图片试车台」本体（`jetphotos-tools/index.html`、`jp-desktop/main.js`、`jp-desktop/native/`）**完全解耦、互不干扰**：

- **独立窗口与生命周期**：由 `index.js` 独立托管，主程序仅保留一个打开入口。
- **独立存储分区**：使用 Electron 独立分区 `persist:jp-stats`，Cookie、摄影师缓存、主题和语言设置与「图片试车台」完全隔离。
- **无业务耦合**：双方不交换图片、状态或缓存数据。
- **引擎单文件自包含**：`engine/jp-stats-engine.js` 内联仪表盘 HTML、字体、地理数据。

## 如何升级内置 JP 统计台（一键同步）

前置：上游仓库 `~/Documents/jetphotos-stats/jetphotos-stats-public`（可用环境变量 `JP_STATS_UPSTREAM` 指定）工作区干净，并已更新 `VERSION` / 提交 / 打 tag。

```bash
cd jp-desktop
npm run sync:stats     # 构建上游引擎 → 校验桌面契约与防封补丁 → 同步主工程与下载站镜像 → 写 manifest.json
npm run check:stats    # 只校验（等同于 ./check.sh stats）
```

`sync:stats` 会依次完成：

1. 检查上游工作区是否干净（不干净直接中止，避免把半成品构建进来；紧急情况可加 `-- --allow-dirty`）。
2. 运行上游 `tools/build-dist.py` 重新构建 `dist/jp-stats-engine.js`。
3. 校验引擎版本、`build-dist.py` 的 `VERSION` 是否一致，以及下方「必需标记」是否齐全。
4. 复制到 `jp-desktop/jp-stats/engine/` 与 `download-site/jp-desktop/jp-stats/engine/`。
5. 生成 `jp-stats/engine/manifest.json`：`engineVersion`、`sha256`、`size`、`builtAt`、上游 `repo/branch/commit/tag/dirty`。

打包时 `manifest.json` 会随 `jp-stats-engine.js` 一起进入安装包的 `resources/jp-stats/`，「设置 → 关于 → 内置 JP 统计台」与 `getEngineInfo()` 即显示当前引擎版本（标注在 `package.json` 的 `extraResources`）。

## 防封 / 桌面适配修改在哪里，会不会被上游覆盖？

| 层级 | 位置 | 内容 | 上游大更新时是否会被覆盖 |
|---|---|---|---|
| **桌面壳层（安全）** | `jp-stats/index.js` | Edge 指纹伪装（CDP UA / UA-CH / 请求头顺序）、系统/直连代理切换、Cookie 白名单与垃圾清理、6KB 体积预算、400 溢出探针自动清理重载、Cloudflare 只读探针与可见验证、离线快照、FR24 伴侣窗口 | **不会**。`sync:stats` 只替换 `engine/jp-stats-engine.js` + `manifest.json`，不改桌面壳 |
| **引擎层（需守护）** | 上游 `engine/dashboard.html` / `bootstrap.js` → 构建进 `jp-stats-engine.js` | 1) `fetchDoc` 识别 HTTP 400 的 `Request Header Or Cookie Too Large` 并返回 `cookie-overflow`；2) `init()` 显示明确的中文 Cookie 超限提示；3) 桌面宿主要用的 `__JP_*` 钩子、`DASH_HTML` 模板、`GM_xmlhttpRequest` 桥接 | **可能被上游重写覆盖**，但已防止静默丢失：上游仓库已提交到 `VicleeU/jetphotos-stats` 并打 tag `v2.9.9`（补丁提交 `f0adafb`）；`sync:stats` 会强制检查 11 项必需标记，**缺任何一项就中止且不覆盖现有引擎** |

若上游未来大更新覆盖了引擎层补丁：先让 `sync:stats` 的报错列出缺失项，再按报错恢复（通常是从上游仓库 `git cherry-pick f0adafb` 重贴 400 处理；若上游重写了相关函数，则按新结构重写同语义逻辑），然后重新运行 `npm run sync:stats`，直到 11 项标记全部通过。桌面壳层的防封逻辑不受影响，无需随上游改动。

## 引擎必需标记（`scripts/sync-stats-engine.js` 中维护）

- 桌面契约：`var DASH_HTML = `、`__JP_STATS__`、`__JP_OPEN_PANEL`、`__JP_CLOSE`、`__JP_EXPORT_SNAPSHOT__`、`__JP_OFFLINE_SNAPSHOT__`、`__JP_DEFAULT_THEME__`、`GM_xmlhttpRequest`
- 1.0.5 Cookie 溢出修复：`cookie-overflow`、`Request Header Or Cookie Too Large`、`统计台本地 Cookie 已超出`

任何一项不存在于构建产物中，升级/打包前就会被拦截，不会等到用户实机才发现统计台打不开或再次 400。
