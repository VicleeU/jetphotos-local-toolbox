# AGENTS.md — 「图片试车台 / JetPhotos Local Toolbox」后续 Agent 交接说明

> 交接核验时间：2026-12-25 00:30 GMT+8　｜　当前版本：**1.1.5**（macOS Apple Silicon / Windows x64，已全链路发布：GitHub Release v1.1.5 Latest / GitHub Pages / WorkBuddy 托管页）
> 语言：与用户使用简体中文交流。
> 先读本文件即可接手；更细的历史流水账见 `HANDOVER.md`（按时间顺序追加在文末）和 `download-site/HANDOVER.md`。
>
> **最近一次实测（2026-12-22 16:2x，1.1.4 本地重建）**：`check.sh syntax / copy / stats / dust / ui` 全绿（`SMOKE_OK` + `LR_UI_SMOKE_OK`），`test:upload` 10/10（含 AP 自动填充脚本回归测试）、`test:startup` 12/12、`test:update` 14/14、`test:ai` 17/17；AP 真实登录页探针确认注册号填入 Auto-fill 行 `autofill_registration`、机场 `autofill_airport`、详情区 `registration` 留空；2026-12-22 22:40 已发布 v1.1.4（含 AP 自动填充位置修复）；2026-12-25 00:30 已同步并重发 WorkBuddy 正主托管页至 v1.1.5（此前已发布 GitHub Release v1.1.5 与 GitHub Pages），线上三处均 1.1.5。

---

## 0. 一分钟上手

| 项 | 值 |
|---|---|
| 主工程（**权威工作区**） | `/Users/vic/Documents/图片试车台` |
| 前端唯一主源 | `jetphotos-tools/index.html`（单文件 IIFE，约 13,607 行） |
| 桌面端主壳 | `jp-desktop/`（Electron 45.7.0；`main.js` 1610 行、`preload.js` 101 行、`updater.js`） |
| Lightroom 插件 | `jp-lr-plugin/JPWorkbench.lrplugin/`（Lua 5.1，10 个文件） |
| 统计台上游引擎 | `jp-desktop/jp-stats/engine/`（v2.9.16，由 `npm run sync:stats` 写入，**勿手改**） |
| 发布仓库（独立 git） | `download-site/` → `git@github.com:VicleeU/jetphotos-local-toolbox.git`（HTTPS remote），分支 `main`，当前工作区干净（HEAD 以 `git log` 为准） |
| GitHub Pages | `https://vicleeu.github.io/jetphotos-local-toolbox/`（直接由 `download-site/` 根目录生成） |
| 主托管下载页 | `https://jetphotos-toolbox.app.workbuddy.host/?sharecode=N4SUKPRBYB` |
| 线上 Release | `v1.1.5`（Latest），4 资产，见下 |
| 自检入口 | `cd /Users/vic/Documents/图片试车台 && zsh check.sh`（语法 / 中转 / UI 冒烟 / 统计台 / 单测 / 副本） |
| 已安装 mac 应用 | `/Applications/图片试车台.app`（本地 1.1.5 重建版，ad-hoc 签名，与 `dist/mac-arm64` 同源） |

**最重要的三个注意点**

1. **主工程的 `.git` 不是发布源**：它没有 remote，历史停在旧提交，工作区有大量未提交改动（`git status` 会看到 60+ 项）。不要 `git reset/checkout/commit` 它来"清理"；真正对外发布和同步的是 `download-site/` 这个独立仓库。
2. **别把应用 HTML 当下载页**：`download-site/index.html` 是 1.1.5 下载落地页，`download-site/local.html` 是跳转桩；`download-site/jetphotos-tools/index.html` 才是应用副本。历史上曾误覆盖过一次。
3. **防封红线文件不要动**（见第 3 节）；打包后要核对包内 `app.asar` 哈希。

---

## 1. 线上发布状态（已核验，可直接 curl 复查）

- GitHub 仓库：`https://github.com/VicleeU/jetphotos-local-toolbox`（public，默认 `main`）
- GitHub Release `v1.1.5`（Latest，非草稿/非预发布，发布于 2026-12-24T16:20:17Z）：
  - `jetphotos-local-toolbox-1.1.5-macOS-arm64.dmg` — **259,358,426 B（247 MB）**，SHA-256 `a2405f31a7c185ff6071103891690df46c3a33dc2ad65a91d45ca22acf277483`
  - `jetphotos-local-toolbox-1.1.5-macOS-arm64.dmg.sha256`
  - `jetphotos-local-toolbox-1.1.5-Setup-win-x64.exe` — **353,338,080 B（337 MB，内置 SAM 2.1 ONNX 模型）**，SHA-256 `c3afa4d0fb3c74738e184213e88db4921c0fd98f1ac57c2769f3fb93193c5e63`
  - `jetphotos-local-toolbox-1.1.5-Setup-win-x64.exe.sha256`
- 本地同源产物：
  - `jp-desktop/dist/jetphotos-local-toolbox-1.1.5-macOS-arm64.dmg`（+ `.sha256`）
  - `jp-desktop/dist/图片试车台-Setup-1.1.5-win-x64.exe`（+ `.blockmap` / `.sha256`）
  - `release-win/图片试车台-Setup-1.1.5-win-x64.exe`（+ `.sha256`）
  - **1.1.4 起不再做 WorkBuddy `dl/` 镜像**：Windows 安装包 337 MB 超过托管上传体积上限（只含站点文件约 3.2 MB 才可通过，带 337 MB exe 上传报 `413 Request Entity Too Large`，`SITES_UPLOAD_FAILED`）；`download-site/dl/` 已删除，`update/latest.json` 用 `--no-wb-mirror` 生成，mac / win 均只列 GitHub Release 直链（1.1.5 延续）。
- 更新清单（两处均为 1.1.5，win 仅 GitHub 直链）：`download-site/update/latest.json`（SHA-256 `9e6d8ce20a67b0862b35…`）；生成器 `download-site/scripts/gen-update-manifest.js`（`--no-wb-mirror`）
  - GitHub Pages：`https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json`
  - WorkBuddy 托管：`https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB`
  - 客户端 `updater.js` 的 `preferWorkbuddyMirror` 保留：探测 `dl/<asset>` 返回 404 / 大小不符时自动回退 GitHub Release，不影响检查更新与下载。
- 下载页顶部 NEW 横幅文案（1.1.5）：**「v1.1.5 更新：修复 Win 端 LR 启动，AI 机身识别与 CLI 全面升级」**（副文案「macOS / Windows · 内置 SAM 2.1 · 免费下载」，aria-label 为「v1.1.5 更新：修复 Win 端 Lightroom 启动，AI 裁框 Pose 与核心筒防过切升级，前往查看下载」，`download-site/index.html` `.launch`）。
- 发布提交：`download-site` `5c82641`（Release v1.1.5: fix Win Lightroom launch, upgrade AI subject/pose & CLI agents）；托管页同步重发由本机 2026-12-25 00:30 完成。
- 托管页有两个 WorkBuddy app 绑定，**不要搞混**：
  - **正主**：`wbapp_hAGeg4DPtPANZrHqcXVZqr`，绑定目录 `/Users/vic/WorkBuddy/2026-12-15-19-01-22/download-site`（旧工作区，git 停在 v1.0.2 的有文件更新的克隆），域名 `jetphotos-toolbox.app.workbuddy.host`，分享码 `N4SUKPRBYB`。**用户对外分享的是这个链接。**
  - 旁支：`wbapp_bCjyhNN6vYVUIso9xzCyKa`，绑定 `/Users/vic/Documents/图片试车台/download-site`（当前工作区），是重发时多出来的另一域名；当前工作区直接 deploy 会更新旁支而非正主。
  - 正主重发方式：把 `download-site` 的站点文件（`index.html` / `local.html` / `go.html` / `update/**` / `assets/**`；1.1.4 起不含 `dl/**`，整套仅约 3.2 MB）同步到旧工作区对应目录（若旧工作区残留 `dl/` 要删掉），然后**临时移出** `jp-desktop`、`jetphotos-tools`、`jp-relay`、`jp-train`、`.git`、根级 md/许可证/脚本等非站点文件（非站点文件或大二进制都会导致 413），调用 `workbuddy_sites_deploy`（directory=旧工作区 `download-site`，action=deploy，appId=`wbapp_hAGeg4DPtPANZrHqcXVZqr`，domainPrefix=`jetphotos-toolbox`，userAskedToPublish=true），完成后把移出的文件搬回。旧工作区只是发布壳，不要在里面 `git pull/reset`。

---

## 2. 目录地图

| 路径 | 用途 | 备注 |
|---|---|---|
| `jetphotos-tools/index.html` | **应用全部前端** | 改这里；之后必须同步副本 |
| `jetphotos-tools/图片试车台.html` | 同名副本 | 必须与 index.html 字节一致（`check.sh copy` 检查） |
| `jetphotos-tools/smoke.js` | 无头 Chromium UI/主题/LR/直方图冒烟（538 行） | `check.sh ui` 调用 |
| `jetphotos-tools/smoke-lr.js` | LR 联动工作台 mock 全流程冒烟（539 行） | `check.sh ui` 调用 |
| `jp-desktop/` | Electron 桌面端（3.6 GB，含 `node_modules`、`dist`、`native`、`models-win`） | 打包源 |
| `jp-desktop/main.js` / `preload.js` / `updater.js` | 主进程 / 预加载 / 更新器 | `window.__jpDesktop` 暴露 API |
| `jp-desktop/jp-stats/` `jp-adblock/` `jp-upload/` `jp-history/` | 统计台窗口、广告拦截、上传窗口、历史 | **防封红线** |
| `jp-desktop/dust-engine/` `geo-mapper/` `lr-bridge/` | 除尘算法 / 坐标映射 / LR 桥接（纯 JS，有单测） | `npm run test:dust`（54 项：16+11+9 + 其他） |
| `jp-desktop/vision-onnx/` `models-win/` `native/` | Windows ONNX 视觉 / mac Swift CLI + CoreML 模型 | |
| `jp-desktop/scripts/` | `after-pack.js`（写 exe 图标/版本/INTEGRITY）、`build-dist.sh`（出 DMG）、`sync-stats-engine.js` | |
| `jp-desktop/tests/` | `updater.test.js`（`npm run test:update`，14 项）、`startup.test.js`（`npm run test:startup`，12 项：启动日志 / 异步参数校验 / 看门狗 / 启动顺序） | |
| `jp-lr-plugin/JPWorkbench.lrplugin/` | Lightroom 增效工具源码（Lua） | 安装位置见 §5 |
| `docs/LR-AUTO-DUST-DESIGN-SPEC.md` | LR 自动除尘四层架构设计规范（35 KB） | 改 LR 相关先读 |
| `download-site/` | **发布仓库**（已无 `dl/` 镜像；1.1.4 起托管页直接走 GitHub Release 直链） | 含落地页、README、update、源码镜像 |
| `download-site/jetphotos-tools/`、`download-site/jp-desktop/`、`download-site/jp-lr-plugin/` | 与主工程同步的源码镜像（`diff -rq` 除 node_modules/dist 应零差异） | 发布前同步 |
| `release-win/` | Win 历史安装包存档 | 含 1.1.0 |
| `promo-posters/` `promo-video/` `share-kit/` | 宣传物料/海报/宣传片/分享素材卡片 | 与功能开发无关 |
| `liquid-glass-proposal/` `theme-handoff-clear-daylight/` | 历史主题设计提案/交接包 | 参考用 |
| `jp-ctl/` `jp-host/` `jp-host2/` `jp-relay/` `jp-train/` | 历史中转/托管/训练实验（`.gitignore` 已排除，除 `jp-relay` 单独跟踪于 download-site） | 一般不用碰 |
| `.workbuddy/memory/2026-12-0{2,3,4}.md` | 早期完整研究日志（56 KB） | 口径研究细节 |
| `HANDOVER.md` | 追加式总交接流水（含 1.0.x–1.1.0 全部记录） | 最新在文末 |

**独立工作区记忆日志**（本机，不属于仓库）：`/Users/vic/WorkBuddy/2026-12-16-20-24-18/.workbuddy/memory/2026-12-16.md` ~ `2026-12-19.md`（12-18 有 48 KB，记录 1.0.7–1.0.23 全过程）。

---

## 3. 红线（动之前必须确认）

1. **内置浏览器防风控/防封代码不得擅自改动**。当前基线 SHA-256：
   - `jp-desktop/jp-stats/index.js` → `1c6427ecb1e5af0ce499ddb60564b1f37a5b4be279a7acf559671b1509f2aca5`
   - `jp-desktop/jp-adblock/index.js` → `41b493c6d2a812bb33b7f111f6a904bccadef1733d3da7c33d5480f7ae316bff`
   - `jp-desktop/jp-upload/index.js` → `9fb349610d51a5b9ff8671a374a7b99770460f86aa9d52292dd50554424a0194`（2026-12-22 经用户授权修复 Airplane-Pictures 自动填充位置后更新基线：注册号优先填 `autofill` 行字段而不是详情区 `registration`；站点配置抽到 `jp-desktop/jp-upload/sites.js` → `b920ba39d1c10f1ea0d45c0435ce7caa26462bada65eb5d4f0444b10527b11f0`，同轮把 AP 入口改为 `https://www.airplane-pictures.net/upload`、真实表单 `https://www.airplane-pictures.net/admin/photo-upload.php`；旧基线 `b9fe8b6f…` / `c359fee8…` 适用于 1.1.3 初版与 1.1.4 首版，`16c35c3e…` 仅适用于 1.1.2，`90ba1d3d…` 仅适用于 1.1.0/1.1.1）
   - `jp-desktop/main.js` → `55cd6f0c0d6ee0d01b3a021e0145164aaf07cb8153c5c3bad5450dd74b70a124`（2026-12-22 复核：与 1.1.3 安装包及 1.1.4 安装包内 app.asar 的 main.js 一致，含启动日志 / 单实例锁前移 / 15s 看门狗 / 命令行参数异步 stat 3s 超时 / 先建窗口再入队；此前记录的 `cc0491f5…` 与实际文件不符已作废，旧基线 `e599820f…` 仅适用于 1.1.0–1.1.2。若为功能必须改，改前改后都要向用户说明并更新基线）
   - 打包后必须从 `app.asar` 中 `extractFile` 这 4 个文件并比对哈希（mac 与 win 两个包都查）。若用户说"不要动和风控/防封有关的"，只允许做纯前端 UI 或 `sync:stats` 引擎同步（引擎同步后单独校验引擎哈希）。
2. **统计台引擎**：只跑 `cd jp-desktop && npm run sync:stats`（主工程与 `download-site/jp-desktop` 同步写入），用 `npm run check:stats` / `zsh check.sh stats` 校验；禁止手改 `jp-stats/engine/jp-stats-engine.js` 或 `manifest.json`。
3. **下载页不可被应用 HTML 覆盖**：`download-site/index.html`、`download-site/local.html` 是落地页/跳转桩；应用副本只在 `download-site/jetphotos-tools/`。修改或同步前先确认路径。
4. **未经用户当轮明确要求，不执行发布动作**：`gh release create/upload/delete`、改动 `update/latest.json` 指向新版本、WorkBuddy 托管重发、版本号升级。日常改代码需要同步 `download-site` 时也先看用户是否要求提交推送（用户此前要求过"更新仓库并发布"，之后只做代码改动可先本地同步、提交推送可做但不要擅自发 Release）。
5. **版权/许可**：仓库 `LICENSE` 为 AGPL-3.0-only，`NOTICE`/README 声明与 JetPhotos 无官方关联，不包含官方源码/素材；不要引入官方素材或把旧实验产物（如抓取的原图、模型权重）提交进公开仓库。
6. **中文路径与编码**：主工程路径含中文（`图片试车台`、`download-site/jp-desktop` 无中文但包名中文）。命令中路径要加引号；脚本读写文件一律 UTF-8；Windows 相关脚本别用非 ASCII 路径写 `.ps1/.bat`。

---

## 4. 代码结构速查

### 4.1 前端 `jetphotos-tools/index.html`
- 单文件 IIFE，7 个工具：除尘、居中、地平线、直方图（亮度/RGB）、预检、上传、统计台联动等；两主题 `swiss`（瑞士航电，默认）与 `clear-daylight`（晴空琉璃）。
- 版本号三处：`#brandVer`、`#stVer`、`var APP_VERSION` 回退值（目前均 `v1.1.5`）。
- 工作图分辨率（1.1.4 起）：载入图片不再缩到长边 4200（`MAXSIDE` 已删），`S.origBase/S.W/S.H` 即原图像素，信息栏 / Center 面板 / 上传弹窗显示原图尺寸，1:1 查看与全分辨率除尘输出都是原图像素。大图峰值内存靠分条读写控制：`computeHist()` 按 `HIST_STRIP=256` 行、`dustApplyCanvas()` 按 `DUST_STRIP=512` 行 `getImageData/putImageData`（结果与整幅读取逐字节一致，已用 4000×2667 对比 raw 直方图 / 曝光诊断 / 两张 460×220 图 / 除尘输出哈希）。无磁盘路径（粘贴等）送注册号识别的 dataURL 仍按 `VISION_DATAURL_MAX=4200` 缩一份。实测 61MP（9504×6336）headless：载入 ~0.5s、全分辨率除尘 LUT ~0.5s、无异常。
- 近期新增区域：
  - 直方图旧版对照：`#hLegacy`（`S.legacyHist`）、`legacyLumSeries/Render`、`legacyJhSeries/Render`；灯箱 `#lbLegacy`（`LBW.kind/legacy`、`lbOpen/lbCanvas/lbLegacyUI/lbToggleLegacy`）。
  - 除尘旧版对照：`#dLegacy`（`S.legacyDust`）、`legacyLanczos*/legacyQ16*/legacyEqQ16/legacyLut16to8`、`oldDustCache`；只切显示管线，不改 `detectDustSpots` 等联动数据。
  - 右侧面板持久 DOM 差分引擎：`jpMorph` / `jpMorphChildren` / `jpMorphNode` / `jpKey` / `jpLCS` / `jpAnimateEnter` / `jpAnimateLeave` / `jpPurgeLeaving` / `panelResetBindings`（AbortController）；`renderPanel()` 同工具切换走 `jpMorph` + 动画（`JP_PANEL_DUR=280`，`JP_PANEL_EASE`），抽屉用 `grid-template-rows 0fr↔1fr` 常驻块；`prefers-reduced-motion` 降级；事件绑定必须挂在 `panelResetBindings()` 的 signal 上防重复。
  - LR 联动面板：`cmosCardHTML`（开关顺序 显示标注 → 启用放大镜 → 隐藏效果 → 关闭机身保护；后两项无 plan 时 `.sw.dis` 灰字禁用）、LR 工作台（检测/调整/回写、`lrPickCandidate`、`.seg` 分段控件做取样源、修复点改名/半径/羽化、撤销重做、预览画布）。
  - 设置页 `#msetMain`：LR 联动 pane 用 `.mset-grp > .mset-sec-lbl + .mset-grp-bd`；瑞士为通栏（`.mset-box` padding 0 + 黑底黄字标题条），晴空为 12px 圆角玻璃卡片；灵敏度 `<select id="lrSetSens" class="mset-sel">`（low/std/high）。
  - 调试接口：`__jp`（如 `__jp.legacy('hist'|'dust', true/false)`）。
- 改完必须同步的副本（除 `jetphotos-tools/图片试车台.html` 外都是 `download-site` 内）：
  ```
  cp jetphotos-tools/index.html "jetphotos-tools/图片试车台.html"
  cp jetphotos-tools/index.html download-site/index.html   # ← 错！禁止，这是落地页
  # 正确：
  cp jetphotos-tools/index.html download-site/jetphotos-tools/index.html
  cp jetphotos-tools/index.html "download-site/jetphotos-tools/图片试车台.html"
  cp jetphotos-tools/smoke.js jetphotos-tools/smoke-lr.js download-site/jetphotos-tools/
  ```
  另有历史遗留的 `download-site/local.html`、`download-site/index.html` 为落地页/跳转桩，**不要拿应用 HTML 覆盖**。

### 4.2 桌面端 `jp-desktop/`
- `main.js`：创建主窗口/统计台窗口/上传窗口、自定义 `jptoolbox://` 协议、IPC（`jp:lr-*`、`jp:update-*`、`jp:stats-*` 等）、加载 `Resources/index.html`、启动 `lrService` 广播 `jp:lr-session/status/event`；`preload.js` 暴露 `window.__jpDesktop`（含 `lrDust.*`、更新器接口）。
- `updater.js`：版本来源顺序 GitHub API → WorkBuddy 托管清单 → GitHub Pages 清单；`preferWorkbuddyMirror` 探测托管镜像并优先排到 `asset.urls[0]`；`tests/updater.test.js`（14 项）覆盖。
- `dust-engine/`、`geo-mapper/`、`lr-bridge/`：LR 自动除尘 L4/L3/L2 层，入口与契约见各自 `README`/`contracts.js`、`docs/LR-AUTO-DUST-DESIGN-SPEC.md`；`lr-bridge/fixtures/lr-retouch-golden.json` 是 LrC 15.1 真机 golden 样本。
- `jp-stats/`：内嵌 `jp-stats-engine.js`（v2.9.16，渐进式载入/断点续抓），桌面窗口外壳含 Edge 指纹/代理/Cookie 白名单/CF 探针；**防封红线**。
- `jp-adblock/`：统计台/上传窗口的去广告（保留登录/上传验证）；**防封红线**。
- `jp-upload/`：CDP 上传窗口直挂原文件；**防封红线**。
- `native/`：macOS `jp-vision` Swift CLI + 多个 `.mlmodelc`（主体/pose/除尘/refiner）；`vision-onnx/` + `models-win/`：Windows ONNX 模型（8 个文件）。
- `package.json`：`build.appId=com.jetphotos.local-toolbox`，`protocols=jptoolbox`，`electronLanguages=[zh_CN,en,zh-CN,en-US]`，`afterPack=./scripts/after-pack.js`，`asarUnpack` 含 onnxruntime-node / sharp / @img；`files` 打包 dust-engine/geo-mapper/lr-bridge/vision-onnx 等；`mac.extraResources` 带 index.html、jp-vision、模型、lr-plugin、统计台引擎与 manifest；`win.extraResources` 带 index.html、lr-plugin、统计台引擎、models-win、icon.ico、manifest。

### 4.3 Lightroom 插件 `jp-lr-plugin/JPWorkbench.lrplugin/`
- 入口 `Init.lua`、`Info.lua`（`enabledWhen='photosSelected'`，菜单挂图库与文件▸增效工具）、`WorkbenchMenu.lua`、`OpenMenu.lua`、`PreviewExport.lua`、`RetouchWriter.lua`、`BridgeDaemon.lua`、`MiniJson.lua`、`EnhanceView.lua`、`PluginInfo.lua`。
- 本机安装位置：`~/Library/Application Support/Adobe/Lightroom/Modules/JPWorkbench.lrplugin/`（Windows 对应用 `%APPDATA%\Adobe\Lightroom\Modules\`）。
- 插件更新后需重启 Lightroom；旧版遗留的 `JPAutoDust.lrplugin` 条目可能残留，手动移除一次。

---

## 5. 日常开发与自检

```sh
cd /Users/vic/Documents/图片试车台

# 改前端后：同步 2 份工程内 + 2 份下载站应用副本
cp jetphotos-tools/index.html "jetphotos-tools/图片试车台.html"
cp jetphotos-tools/index.html download-site/jetphotos-tools/index.html
cp jetphotos-tools/index.html "download-site/jetphotos-tools/图片试车台.html"
cp jetphotos-tools/smoke.js jetphotos-tools/smoke-lr.js download-site/jetphotos-tools/

# 常用自检
zsh check.sh syntax     # node --check 内联脚本
zsh check.sh copy       # index.html 与 图片试车台.html 字节一致
zsh check.sh stats      # 统计台引擎 manifest / 哈希 / 契约（11 项）
zsh check.sh dust       # npm run test:dust（54/54）
zsh check.sh ui         # 无头 Chromium 跑 smoke.js + smoke-lr.js
zsh check.sh            # 全部（含 relay；云端中转沙箱可能 502/冷启动）
```

- 无头浏览器优先找 `/Applications/Google Chrome.app`，本机没有 Chrome 时会自动回退 `/Applications/Microsoft Edge.app`（Edge 可用），也可用 `JP_CHROME=...` 指定。
- UI 冒烟偶发首次 1 项时序抖动，复跑一次确认；如两次都失败再查代码。
- `check.sh relay` 依赖 `https://jp-img-check.app.workbuddy.host/health?sharecode=EBQ2IOYQEW`，若沙箱被回收会失败，需按 `HANDOVER.md` 第 6/7 节重发 `jp-relay`。
- 桌面端测试：
  ```sh
  cd jp-desktop
  npm run test:dust
  npm run test:update
  npm run check:stats
  ```

---

## 6. 构建与安装（Electron 45.7.0）

环境：Node v22.23.4 / npm 10.9.9；`gh` 已登录 `VicleeU`（scope 含 repo）；Electron 缓存位于 `~/Library/Caches/electron/`（含 `electron-v45.7.0-darwin-arm64.zip`、`electron-v45.7.0-win32-x64.zip`）；electron-builder NSIS 缓存 `~/Library/Caches/electron-builder/nsis`。

本机已知可用裁剪目录（如被清理可按同样方式重建）：`/tmp/electronDist-mac-45`（`Electron.app` 等）、`/tmp/electronDist-win-45`（根目录有 `electron.exe`、`version`，`locales/` 仅留 `zh-CN.pak`、`en-US.pak`）。

### 6.1 macOS 构建 + 安装

```sh
cd /Users/vic/Documents/图片试车台/jp-desktop
rm -rf dist/mac-arm64
npx electron-builder --mac dir -c.electronDist=/tmp/electronDist-mac-45
APP="dist/mac-arm64/图片试车台.app"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"
/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP/Contents/Info.plist"
# 备份旧版后覆盖安装（保留旧版以便回滚）
pkill -f "/Applications/图片试车台.app/Contents/MacOS" 2>/dev/null; sleep 1
rm -rf "/Applications/图片试车台.app"
ditto "$APP" "/Applications/图片试车台.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "/Applications/图片试车台.app"
open "/Applications/图片试车台.app"
```

- `npm run build:mac` / `scripts/build-dist.sh` 走 npmmirror 镜像，未指定 `-c.electronDist`；若网络不可用，优先用上面 `-c.electronDist=/tmp/electronDist-mac-45` 的本地路径。
- 注意 `dist/mac-arm64` 旧产物要 `rm -rf` 后再打，避免 `extraResources` 残留旧文件。
- 出 DMG：
  ```sh
  VERSION=1.1.0   # 改成 package.json 的版本
  DMG="dist/jetphotos-local-toolbox-${VERSION}-macOS-arm64.dmg"
  STAGING="$(mktemp -d /tmp/jp-dmg-stage.XXXXXX)"
  mkdir -p "$STAGING/图片试车台"
  ditto "$APP" "$STAGING/图片试车台/图片试车台.app"
  ln -s /Applications "$STAGING/图片试车台/Applications"
  rm -f "$DMG"
  hdiutil create -volname "图片试车台 ${VERSION}" -srcfolder "$STAGING/图片试车台" -ov -format UDZO "$DMG" >/dev/null
  hdiutil verify "$DMG" >/dev/null
  shasum -a 256 "$DMG" | awk '{print $1}' > "${DMG}.sha256"
  rm -rf "$STAGING"
  ```
  也可直接 `bash scripts/build-dist.sh`（会自己 build/sign/hdiutil/生成 sha；产物文件名相同）。

### 6.2 Windows 交叉打包（macOS 上）

```sh
# 1) 准备裁剪 Electron 分发（已存在可跳过）
D=/tmp/electronDist-win-45
rm -rf "$D" && mkdir -p "$D"
unzip -q ~/Library/Caches/electron/electron-v45.7.0-win32-x64.zip -d "$D"
find "$D/locales" -name "*.pak" ! -name "zh-CN.pak" ! -name "en-US.pak" -delete

# 2) 打包 NSIS x64
cd /Users/vic/Documents/图片试车台/jp-desktop
rm -rf dist/win-unpacked dist/latest.yml
npx electron-builder --win nsis --x64 -c.electronDist=/tmp/electronDist-win-45
```

产物：`dist/图片试车台-Setup-<version>-win-x64.exe`（约 199 MB）+ `.blockmap` + `dist/latest.yml`；`dist/win-unpacked/resources/` 应含 `app.asar`、`index.html`、`jp-stats/`、`lr-plugin/JPWorkbench.lrplugin`、`models-win/`（8 文件）、`icon.ico`。`afterPack(win32)` 会写 exe 图标/版本资源并做 INTEGRITY 校验；`signAndEditExecutable=false`，所以 exe VersionInfo 由 afterPack/resedit 写入，打完后应核对 `FileVersion/ProductVersion = <version>.0`（1.1.0 为 `1.1.0.0`）。

### 6.3 打包后必做校验

```sh
cd /Users/vic/Documents/图片试车台/jp-desktop
# 防封文件在 asar 内是否与基线一致（示例为 1.1.0 基线，改版后按新基线重算）
node - <<'JS'
const crypto=require('crypto'), fs=require('fs');
const asar=require('@electron/asar');
const base={
 'jp-stats/index.js':'1c6427ecb1e5af0ce499ddb60564b1f37a5b4be279a7acf559671b1509f2aca5',
 'jp-adblock/index.js':'41b493c6d2a812bb33b7f111f6a904bccadef1733d3da7c33d5480f7ae316bff',
 'jp-upload/index.js':'90ba1d3dcf4485b71beb111926e3f36a49dec5d22722d2d75b4a95244bedc82e',
 'main.js':'e599820fb55293915019d6d47b5ffc4c9f2e6577e459919cbb1b4dcfaff33066'};
for (const p of ['dist/win-unpacked/resources/app.asar','dist/mac-arm64/图片试车台.app/Contents/Resources/app.asar','/Applications/图片试车台.app/Contents/Resources/app.asar']) {
  if (!fs.existsSync(p)) continue;
  let ok=true;
  for (const [rel,h] of Object.entries(base)) {
    const got=crypto.createHash('sha256').update(asar.extractFile(p,rel)).digest('hex');
    if (got!==h) { ok=false; console.log('DIFF', p, rel); }
  }
  console.log(ok?'MATCH':'MISMATCH', p, 'version=', JSON.parse(asar.extractFile(p,'package.json').toString()).version);
}
JS
# 包内 html / 引擎
grep -o "v1\.1\.0" "dist/win-unpacked/resources/index.html" | wc -l
shasum -a 256 dist/win-unpacked/resources/jp-stats/jp-stats-engine.js   # 1b63cf34…（v2.9.16）
```

- exe 的 VersionInfo 可用 `resedit`（`NtExecutable.from` + `NtExecutableResource.from` + `Resource.VersionInfo.fromEntries`）读取核验；`afterPack` 已做图标/版本/INTEGRITY 校验，日志出现 "INTEGRITY OK" 即通过。
- 打完后把 exe 复制到 `release-win/图片试车台-Setup-<ver>-win-x64.exe` 与 `download-site/dl/jetphotos-local-toolbox-<ver>-Setup-win-x64.exe`，并写 `.sha256`。

---

## 7. 完整发布流程（仅当用户明确要求发布/更新线上时）

以 1.1.0 为例，版本号升级到 `<VER>` 时逐项做：

1. **版本号**：
   - `jp-desktop/package.json` `"version"`
   - `jp-desktop/package-lock.json` 根包两处 `"version"`（文件顶部 `packages[""]` 与顶层）
   - `jetphotos-tools/index.html` 三处：`id="brandVer"`、`id="stVer"`、`var APP_VERSION` 回退值
   - 同步应用副本（见 §5 命令）与 `download-site/jp-desktop` 源码镜像（`main.js`、`preload.js`、`package.json`、`package-lock.json`、`updater.js`、以及 `dust-engine` / `geo-mapper` / `lr-bridge` / `jp-stats/engine` / `scripts` / `tests` / `jp-adblock` / `jp-upload`；`diff -rq jp-desktop download-site/jp-desktop -x node_modules -x dist` 应为空）；`cp -R jp-lr-plugin download-site/jp-lr-plugin`。
2. **打包**：按 §6 出 DMG 与 Win Setup，并记录大小/SHA-256。
3. **文档/更新日志**：
   - 写 `download-site/update/release-notes-<VER>.md`（1.1.0 文案见该文件，突出适配新版 JetPhotos、新版除尘图与直方图等）
   - 更新 `download-site/README.md` 与根 `README.md`（版本、大小、两个 SHA、Release 链接、徽章链接），保持两份一致
   - 更新 `download-site/index.html` 落地页（版本角标/kicker/卡片 `V1.1.0 · DMG · 157 MB` 等、GitHub Release 链接与 `data-copy` 的 SHA、顶部 `dl/` 文件名）；**不要覆盖成应用 HTML**
4. **更新清单**：
   ```sh
   cd /Users/vic/Documents/图片试车台/download-site
   node scripts/gen-update-manifest.js --version <VER> --notes update/release-notes-<VER>.md \
     --mac ../jp-desktop/dist/jetphotos-local-toolbox-<VER>-macOS-arm64.dmg \
     --win dl/jetphotos-local-toolbox-<VER>-Setup-win-x64.exe \
     --out update/latest.json
   ```
   生成器默认写入 WorkBuddy 镜像 + GitHub 双 URL；**仅当安装包能上传托管页时**才把它放到 `download-site/dl/`（约 ≤300 MB）；超过上限（如 1.1.4 的 337 MB）则不加 `dl/`，改用 `--no-wb-mirror` 只列 GitHub 直链。
5. **提交推送（GitHub Pages 自动更新）**：
   ```sh
   cd download-site && git add -A && git status --short
   git commit -m "Release v<VER>: ..." && git push origin main
   ```
6. **GitHub Release**（4 份资产，标题/说明用发布说明，设 Latest）：
   ```sh
   cd /Users/vic/Documents/图片试车台
   gh release create v<VER> \
     jp-desktop/dist/jetphotos-local-toolbox-<VER>-macOS-arm64.dmg \
     jp-desktop/dist/jetphotos-local-toolbox-<VER>-macOS-arm64.dmg.sha256 \
     download-site/dl/jetphotos-local-toolbox-<VER>-Setup-win-x64.exe \
     download-site/dl/jetphotos-local-toolbox-<VER>-Setup-win-x64.exe.sha256 \
     --repo VicleeU/jetphotos-local-toolbox \
     --title "v<VER> — ..." --notes-file download-site/update/release-notes-<VER>.md --latest
   ```
7. **WorkBuddy 正主托管重发**：见 §1 正主（旧工作区）。把 `index.html`、`local.html`、`go.html`、`update/**`、`assets/**`（若有可托管的 `dl/**`）复制到 `/Users/vic/WorkBuddy/2026-12-15-19-01-22/download-site/`，临时移出源码/`.git`/md 等，调用 `workbuddy_sites_deploy`（directory=旧工作区 download-site，appId=`wbapp_hAGeg4DPtPANZrHqcXVZqr`，domainPrefix=`jetphotos-toolbox`，appName=`图片试车台下载页`，action=`deploy`，userAskedToPublish=`true`），随后**务必搬回**移出的文件并确认 `.git` 与目录结构完整。
8. **验证**：`gh release view v<VER> --json assets,...`；`curl -sI` 直链 HEAD 200 与 Content-Length；`curl` GitHub Pages 与托管页首页含新版本号及新横幅；两处 `update/latest.json` 版本/哈希/URL 一致；若有托管镜像，核对 `dl/...exe` HEAD 200 与 Content-Length；在 `HANDOVER.md`、`download-site/HANDOVER.md` 与工作日志追加记录。

---

## 8. 当前已知状态 / 遗留待办（下一任值得关注）

1. **Windows 1.1.2（含 1.1.0/1.1.1 改动）仅交叉打包，从未真机运行验证**。需 Windows 10/11 x64 实机验收：
   - 安装/卸载/开始菜单/桌面快捷方式与文件关联；NSIS 安装目录自选；
   - Lightroom Classic 插件在 Windows `%APPDATA%\Adobe\Lightroom\Modules\JPWorkbench.lrplugin` 的加载与 `jptoolbox://` 协议唤起；
   - ONNX Runtime（DirectML 优先回退 CPU）主体识别/除尘/注册号识别的模型精度与输出是否与 mac 对齐；
   - 中文路径/含空格路径、统计台与上传窗口、内置浏览器防封指纹（Edge/UA 等）；
   - 若发现 strace/路径问题，优先查 `main.js` / `vision-onnx` 中 `process.platform === 'win32'` 分支与 `models-win/` 加载路径。
2. **Lightroom 联动仍待真机验证/完善**：
   - 通道 2（XMP 旁车）：需在 LrC 里对样本按 ⌘S 生成 `<name>.xmp` 后跑探针，锁定 `.golden.xmp` 字段；
   - 带旋转/竖构图（`developSettings.orientation` 是 `"AB"` 之类枚举）目前按缺省 `1` 处理，坐标映射需补；
   - 自动分析灵敏度偏保守（`DSC_5168.NEF` 仅 1 候选且 `verifyPassed=false`），阈值/检出待调优；
   - mac 侧 LR 联动相关设置：`~/Library/Application Support/图片试车台/lr-integration.json`（用户数据目录）；桥接状态文件 `~/.jp-toolbox/lr-bridge.json`、日志 `~/.jp-toolbox/lr-plugin.log`。
3. **文档修正已完成**：`README.md` 与 `download-site/README.md` 的 macOS DMG SHA-256 原误写为 `4308f687…`，已改为真实 `b9d644b2…`；Platform 徽章链接从 `v1.0.0` 改为 `v1.1.0`（commit `32cb87f`）。`download-site/HANDOVER.md` 里更早的 1.1.0 记录仍是真实哈希，未改。
4. **主工程 `.git` 脏且无 remote**（旧历史 `ce237f4`），不要依赖它做版本控制或推送；需要提交的公开内容以 `download-site` 为准。`jetphotos-tools/smoke-lr.js`、`README.md` 等在 download-site 已跟踪。
5. **旧工作区托管壳**：`/Users/vic/WorkBuddy/2026-12-15-19-01-22/download-site` 的 git 停在旧提交 `b14f9f2`（tag v1.0.2），工作区里是手动同步的新站点文件；不要 `git pull/reset`，只用它做 `workbuddy_sites_deploy`。其 `README.md` 可能落后于主仓库（不作为站点服务内容）。
6. **UI 冒烟时序**：`check.sh ui` 首次跑偶发 1 项时序失败，复跑通过；若稳定失败先看 `smoke.js`/`smoke-lr.js` 中等待逻辑，不要直接放宽断言掩盖回归。
7. **中转服务**：`jp-img-check.app.workbuddy.host`（sharecode `EBQ2IOYQEW`）是云端沙箱，可能休眠/被回收；失效时 `check.sh relay` 会红，按 `HANDOVER.md` 第 6/7 节重发 `jp-relay/`。
8. **版本发布状态**：当前 1.1.5 已全链路发布完成（`download-site` 提交 `5c82641` / GitHub Release v1.1.5 Latest / GitHub Pages / WorkBuddy 托管页已于 2026-12-25 00:30 同步重发 / 下载页 NEW 横幅）；1.1.5 内容：Windows 端「启动 Lightroom」7 级解析链路 + 手动选择记忆、AI 主体识别/居中精度升级（VLM 10×10 网格、裁框 `jp-pose` 融合、核心筒过切检测、SAM 防咬穿）、CLI Agent 跨平台可用化（超时 240s/600s、内置 Claude Code 配置）。**1.1.4 起 Windows 包 337 MB 超过托管上传上限（413），不做 `dl/` 镜像，托管页与两处 `update/latest.json` 均直接指向 GitHub Release。** 下一次发布待用户指示。
9. **历史成功经验**：改 `index.html` 后必须同步四份应用副本并跑 `check.sh`；每次打包/安装后核对 `/Applications/图片试车台.app` 的 `CFBundleShortVersionString` 与 app.asar 内版本；发布后核对 `gh release view` 的 digest/size 与两处 `latest.json`；WorkBuddy 托管重发必须临时移出源码目录否则 413；本机没有 Chrome 时无头测试会自动用 Edge。
10. **1.1.3（已随 1.1.4 发布）启动阻塞修复 + 新增 TOGAphotos / XZphotos 自动上传**：`main.js` 顶部新增 `startup-utils.js` 启动日志 / 单实例锁前移 / 15s 看门狗 / 命令行参数异步 stat（3s 超时）/ 先建窗口再入队；`build/installer.nsh` 增加 `customInit` + `customCheckAppRunning`（安装/卸载前 `taskkill /F /IM` 旧进程，残留则提示重启退出）。Win 安装包 `jp-desktop/dist/图片试车台-Setup-1.1.3-win-x64.exe`（353 MB，含未发布 AI 引擎改动）已归档 `release-win/`；（已随 1.1.4 发布，线上 1.1.4），Windows 实机未验证。快捷上传新增 TOGAphotos（togaphotos.com，邮箱密码旧版登录页 `/login?legacy=1`，上传页为 Vue + Element Plus，填注册号后自动点击站点「自动填充」）与 XZphotos（xzphotos.cn `/gallery/upload.php`，PHP 表单，注册号/地点为联想输入）；前端上传弹窗 5 站点卡片（3+2 栅格）。mac / win 1.1.3 均已重建（win 最终包 353,307,815 B，SHA-256 `3a7635f288b709e72271ea53856ba017c25d52c9ddeb189404983984832ad327`）。详见 `HANDOVER.md` 末节。
11. **1.1.4（已发布）视图不再压缩：取消 4200 长边上限**：`setImage` 直接按原图尺寸建画布（删 `MAXSIDE`），信息栏 / 上传弹窗显示原图尺寸（6000×4000、8256×5504 等），1:1 查看为真实像素；`computeHist` 改 256 行分条、`buildDust` 全分辨率路径抽成 `dustApplyCanvas` 512 行分条（输出与旧实现逐字节一致）；无路径粘贴图送识别时 dataURL 仍限 4200。前端 SHA-256 `2fe05a9b06a4933f2b4f63a85aac91691ed2f619fe77403fcbd9fece7f7316bc`；mac 已重建安装 `/Applications/图片试车台.app`（1.1.4，旧版备份 `/tmp/图片试车台-1.1.3-backup.app`）；Win 安装包 `jp-desktop/dist/图片试车台-Setup-1.1.4-win-x64.exe` **353,320,837 B**，SHA-256 `53d8bacb0556ffbb9f83f82cd9cd97a79af535b2c2dbb0ecc58112324c1ad41c`（`.sha256` 同名，已归档 `release-win/`；`main.js` 实为 `55cd6f0c…`，与 1.1.3 包内一致）；**同日 16:2x 因 AP 自动填充位置修复重建同一版本 1.1.4：新 Win 安装包 353,320,955 B，SHA-256 `2d4b398d4982e84ecf6a5c716c4925434f98ab35995d4e8d6952b838ef941535`（取代上面的 `53d8bacb…`），新基线 `jp-upload/index.js` `9fb34961…`、`sites.js` `b920ba39…`，mac 同步重装（`app.asar` `f8d8ba84…`）**；已随 1.1.4 发布（线上 1.1.4），Windows 实机未验证。

---

## 9. 一分钟体检命令

```sh
cd /Users/vic/Documents/图片试车台
# 版本与副本
grep -n '"version"' jp-desktop/package.json | head -1
grep -n 'v1\.1\.2' jetphotos-tools/index.html | head -3
shasum -a 256 jetphotos-tools/index.html "jetphotos-tools/图片试车台.html" \
  download-site/jetphotos-tools/index.html "download-site/jetphotos-tools/图片试车台.html"
# 线上状态
gh release view v1.1.5 --repo VicleeU/jetphotos-local-toolbox --json tagName,isDraft,isPrerelease,assets --jq '{tagName,isDraft,isPrerelease,assets:[.assets[]|{name,size,digest}]}'
curl -s -m 15 "https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json" | head -6
curl -s -m 15 "https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB" | head -6
curl -s -m 20 "https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB" | head -c 400
# 自检
zsh check.sh syntax && zsh check.sh copy && zsh check.sh stats && zsh check.sh dust
```

---

## 10. 用户偏好与交付习惯

- 用简体中文沟通；交付时说明改了哪些文件、版本/哈希、验证结果、哪些没做（如未实机测试/未发布）。
- 用户明确禁止改动防封/风控相关代码；改动 `main.js`、统计台/广告拦截/上传模块前必须先确认。
- 发布类动作（GitHub Release、改线上 `latest.json`、托管重发、升级版本号）必须等用户当轮明确指示；只做代码修改时不要擅自发布。
- 用户常要求同步四副本 + `check.sh` 全绿，并在完成后重打包安装本机 macOS 应用验证版本号。
- 回答末尾按环境要求附 `模型: 仅主Agent`（若使用委派则按 wb-bridge 规则附 token 统计行）。
