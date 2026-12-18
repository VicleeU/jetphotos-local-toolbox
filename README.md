# 图片试车台 · JetPhotos Local Toolbox

> 把 JetPhotos 官方审图工具，放在本地。告别网络不稳定的困扰。
> Put the JetPhotos pre-submission review tools on your own machine — no more flaky network.

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL--3.0--only-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20Apple%20Silicon%20%7C%20Windows%20x64-lightgrey.svg)](https://github.com/VicleeU/jetphotos-local-toolbox/releases/tag/v1.1.0)

**非 JetPhotos 官方工具，与 JetPhotos 无任何关联。** 本项目仅供航空摄影投稿者在投稿前做本地自检，最终审核结果以 JetPhotos 官方为准。

## 中文简介

**图片试车台** 是一个面向航空摄影投稿者的 JetPhotos 投稿前本地自检工具。官方审图工具需要登录；本项目通过逐像素比对官方输出，反向对齐其口径，在本地用纯前端算法重算同类检查，并与官方输出做对照。同时，本软件定位为**面向自动化修图的可扩展框架平台**：采用模块化检测引擎、标准化数据契约与可插拔算法管线，通过工作流集成接口（如 Lightroom Classic 联动）将图像质检、缺陷定位与修复回写抽象为可复用的自动化处理链路，为后续自动化修图能力的扩展提供统一底座。

- **下载页**：<https://vicleeu.github.io/jetphotos-local-toolbox/>
- **安装包**：[GitHub Release v1.1.0](https://github.com/VicleeU/jetphotos-local-toolbox/releases/tag/v1.1.0) — macOS 11+ / Apple Silicon（M 系列）DMG 约 157 MB；Windows 10 / 11（x64）安装版 Setup 约 199 MB（macOS / Windows 统一版本）
- **问题反馈**：[GitHub Issues](https://github.com/VicleeU/jetphotos-local-toolbox/issues)

### 安装 · macOS（Apple Silicon）

1. 打开 DMG，将「图片试车台」拖入「Applications / 应用程序」。
2. 先双击一次；若提示无法验证，打开「系统设置 → 隐私与安全性」，点「仍要打开」。
3. 仍被拦截时，在终端运行：

```sh
xattr -dr com.apple.quarantine /Applications/图片试车台.app
```

安装包：`jetphotos-local-toolbox-1.1.0-macOS-arm64.dmg`（157 MB）
SHA-256：`b9d644b29d14e6ecb5f6c6c283b43a4129cb30a19f0434ebf007742dc1ff6dd2`

### 安装 · Windows（10 / 11，x64）

双击 `jetphotos-local-toolbox-1.1.0-Setup-win-x64.exe` 按向导安装（可自定义安装目录），桌面与开始菜单会生成「图片试车台」快捷方式；可通过系统「应用和功能」正常卸载。

若弹出 Windows 安全提示（SmartScreen），点「更多信息 → 仍要运行」。AI 找主体 / 除尘 / 注册号识别在本地 ONNX Runtime 运行（DirectML 优先，回退 CPU），首次识别稍慢属正常。

安装包：`jetphotos-local-toolbox-1.1.0-Setup-win-x64.exe`（199 MB）
SHA-256：`cd2940c51b0e3a7c5f42d04fa4663b330d7475261acd3b9246536db27487b2f3`

> GitHub Pages 的下载按钮指向 GitHub Release；WorkBuddy 托管页面（`*.workbuddy.host`）会把 Windows 安装版 Setup 的按钮改为指向随页面一起托管的 `dl/` 目录镜像（本地目录，已列入 `.gitignore`，不进仓库）。托管上传有体积上限，`dl/` 仅镜像 Setup（199 MB），macOS DMG 保持 GitHub Release 直链。

### 功能

| # | |
|:-:|---|
| 1 | <img src="assets/feature-check.jpg" width="600"/><br><sub><b>除尘</b> — 复刻官方灰尘检查：Q16 直方图均衡 + Lanczos3 缩放，放大 CMOS 灰尘与污点；桌面端 AI 虚线编号圈出可疑脏点并给出置信度，人工可复核</sub> |
| 2 | <img src="assets/center-detect.jpg" width="600"/><br><sub><b>居中</b> — 官方 550×300 中央参考框 + 主体包围盒偏移；桌面端自动找机身主体（macOS：Apple Vision + CoreML；Windows：ONNX Runtime）</sub> |
| 3 | <img src="assets/shot-horizon.jpg" width="600"/><br><sub><b>地平线</b> — 官方 25px 黄色方格网叠加 + 本地 Hough 倾斜角检测</sub> |
| 4 | <img src="assets/app-preflight.jpg" width="600"/><br><sub><b>预检</b> — 投稿硬条件（JPG、体积、长边/短边/宽度限制）与曝光、对比度提示</sub> |
| 5 | <img src="assets/feature-upload.jpg" width="600"/><br><sub><b>快捷上传（桌面端）</b> — 一键直达 JetPhotos / Planespotters / Airplane-Pictures 上传页，经 CDP 直接挂载原文件，0 压缩、0 重编码、保留 EXIF/ICC</sub> |
| 6 | <img src="assets/shot-stats.jpg" width="600"/><br><sub><b>统计台（桌面端）</b> — 独立窗口的 JetPhotos 摄影师统计面板：总览、分布图表、照片图库与随机照片卡，支持离线快照与 FR24 实时航班</sub> |

<sub><b>亮度直方图</b> — 460×220 官方口径直方图，含峰值截断与均值线　·　<b>RGB 三通道直方图</b> — 三层堆叠面积图，复刻官方配色与几何（此两项为纯数据输出，无实机图）</sub>

<sub><b>官方图比对</b> — 联网上传原图 → 调用官方直方图/叠加图接口 → 拖回本地逐像素比对　·　<b>原尺寸</b> — 1:1 查看细节　·　<b>主题</b> — 瑞士航电（默认）、晴空琉璃等界面主题　·　<b>检查更新（桌面端）</b> — 对照 GitHub Release 最新版本，GitHub 超时或失败自动回退 WorkBuddy 托管更新清单，发现新版本时在软件内展示更新日志并可一键前往下载</sub>

> 以上截图均为 macOS 实机运行画面（瑞士航电主题）。
>
> 本项目不包含官方源代码或官方素材；接口行为与参数均来自公开页面与自身实测样本的回归标定。

## English Overview

**JetPhotos Local Toolbox** (“图片试车台”) is a local, offline-first pre-submission review app for aviation photographers. It reimplements the checks offered by JetPhotos' online review tools on your own Mac and calibrates its output against the official output pixel by pixel. The application is also positioned as an extensible framework platform for automated retouching, providing a modular inspection engine, standardized data contracts, pluggable algorithm pipelines, and workflow integration interfaces (such as the Lightroom Classic bridge) as a unified foundation for future automated retouching capabilities.

- **Site / download**: <https://vicleeu.github.io/jetphotos-local-toolbox/>
- **Release**: [v1.1.0](https://github.com/VicleeU/jetphotos-local-toolbox/releases/tag/v1.1.0) — macOS 11+ on Apple Silicon (DMG, ~157 MB) and Windows 10 / 11 x64 (Setup EXE, ~199 MB).
- **Stack**: a dependency-free single-file HTML/Canvas core, wrapped in an Electron shell with separate upload and stats windows, plus local AI vision for subject, dust and registration detection — Swift/CoreML on macOS, ONNX Runtime on Windows.
- **License**: [AGPL-3.0-only](LICENSE).
- **Disclaimer**: Not affiliated with, endorsed by, or sponsored by JetPhotos. Use at your own risk; the final decision always belongs to JetPhotos reviewers.

## 仓库结构 / Repository Layout

仓库根目录同时托管**下载页**（GitHub Pages 使用根 `index.html`）与完整应用源码：

```text
.
├── index.html                  # 下载页（GitHub Pages 首页）
├── assets/                     # 下载页图片资源
├── local.html                  # 旧次页跳转桩
├── jetphotos-tools/
│   ├── index.html              # 核心应用：单文件 HTML/Canvas 审图工具
│   ├── 图片试车台.html          # 与 index.html 字节一致的缓存绕行副本
│   └── smoke.js                # 无头浏览器 UI 冒烟测试
├── jp-desktop/                 # Electron 桌面壳
│   ├── main.js / preload.js    # 主进程与 preload 白名单桥
│   ├── jp-upload/              # 快捷上传（独立窗口 + CDP 原文件挂载）
│   ├── jp-stats/               # 统计台（独立窗口 + 注入引擎）
│   ├── jp-history/             # 拍摄位置历史推断（离线）
│   ├── data/airports-icao.json # 民用机场坐标库（源自 OurAirports）
│   ├── native/                 # macOS：Swift 原生识别工具 + 4 个 CoreML 模型
│   ├── vision-onnx/            # Windows：ONNX Runtime 视觉推理（主体/灰尘/注册号）
│   ├── models-win/             # Windows ONNX 模型（姿态、除尘、RMBG、PP-OCR）
│   ├── build/                  # 应用图标（icon.icns / icon.png / icon.ico）
│   └── scripts/                # 打包后处理与 DMG 构建脚本
├── jp-relay/                   # 官方图比对用的临时上传中转（零依赖 Node）
├── jp-train/                   # 模型训练与数据准备脚本（不含数据集）
├── check.sh                    # 语法 / 中转 / UI 冒烟 / 副本一致性自检
├── HANDOVER.md                 # 技术交接文档：官方口径档案与踩坑记录
├── LICENSE                     # AGPL-3.0-only
├── NOTICE                      # 第三方组件、数据来源与声明
├── CONTRIBUTING.md             # 贡献指南
└── SECURITY.md                 # 安全说明
```

## 本地运行 / Run Locally

**直接运行核心工具（无需构建）：** 双击 `jetphotos-tools/index.html`，或直接访问下载页。

**运行桌面端（开发模式）：**

```bash
cd jp-desktop
npm install
npm start
```

**构建 macOS 应用与 DMG（仅 Apple Silicon）：**

```bash
cd jp-desktop
npm run build:mac     # 生成 dist/mac-arm64/图片试车台.app，ad-hoc 签名并安装到 /Applications
npm run build:dist    # 生成 dist/jetphotos-local-toolbox-<version>-macOS-arm64.dmg 与 .sha256
```

> 脚本默认使用 npmmirror 的 Electron 镜像；如在其他网络环境，可去掉脚本中的 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR`。
> 当前发布包只做 ad-hoc 签名、未做 Apple 公证：首次打开需在「系统设置 → 隐私与安全性」点「仍要打开」，或执行 `xattr -dr com.apple.quarantine /Applications/图片试车台.app`。

**构建 Windows 安装包（x64，仅安装版）：**

```bash
cd jp-desktop
npm install
npm run build:win    # 生成 dist/图片试车台-Setup-<version>-win-x64.exe
```

> Windows 打包依赖 `onnxruntime-node` / `sharp`（原生模块，已配置 `asarUnpack`）与 `models-win/` 下的 ONNX 模型；`scripts/after-pack.js` 会把 Electron 语言包裁剪到 `zh-CN` / `en-US` 以缩小体积。

**重新编译原生识别工具：**

```bash
cd jp-desktop/native
swiftc -O -framework Foundation -framework Vision -framework CoreML -framework CoreImage \
  -framework CoreGraphics -framework ImageIO jp-vision.swift -o jp-vision
```

**运行自检：**

```bash
./check.sh            # 全部检查（其中 relay 检查依赖线上中转服务）
./check.sh syntax     # 仅检查 index.html 内联脚本语法
./check.sh ui         # 仅运行无头 UI 冒烟（需要 Chrome/Chromium，可用 JP_CHROME 指定）
./check.sh copy       # 仅校验两份 HTML 副本一致
```

每次修改 `jetphotos-tools/index.html` 后请同步副本：

```bash
cp jetphotos-tools/index.html jetphotos-tools/图片试车台.html
```

## 技术说明 / How It Works

- 核心算法、官方口径参数与实测依据见 [`HANDOVER.md`](HANDOVER.md)。
- 桌面端采用 `contextIsolation: true`、`nodeIntegration: false`，渲染层能力全部经 `preload.js` 的 `contextBridge` 白名单暴露；外部链接一律交给系统浏览器。
- 桌面端 AI 识别：macOS 走 `native/jp-vision`（Apple Vision + CoreML）；Windows（或缺少原生工具时）走 `vision-onnx/`（`onnxruntime-node`，DirectML 优先、回退 CPU）。Windows 模型清单与各自许可见 [`NOTICE`](NOTICE)。
- 上传窗口与统计台使用独立持久化会话分区；账号凭据仅保存在本机并由 Electron `safeStorage` 加密。详细安全边界见 [`SECURITY.md`](SECURITY.md)。

## 下载页云服务（WorkBuddy Cloud Service）

下载页（`index.html`）接入了应用「图片试车台下载页」的 WorkBuddy 云服务（数据库模块，前端经 CDN SDK 初始化，`publicConfig` 内联在页面脚本中）：

- **下载计数**：每次点击「下载 macOS 版 / 下载 Win 版」记录一条 `download_events`（`platform` 为 `mac` / `win`），卡片下方显示累计次数。
- **云端反馈**：页面底部反馈表单写入 `feedback` 表（`nickname` / `contact` 可选，`content` 必填 1–2000 字，`platform` 自动识别），仅作者在管理端可读，页面不公开展示。
- **权限（RLS）**：`download_events` 允许 `anon / authenticated` 插入（仅 `mac`/`win`）并公开读取计数；`feedback` 仅允许这两个角色插入，不授予 SELECT/UPDATE/DELETE。
- **降级**：SDK 未加载或接口失败时，计数保持隐藏、不显示假数据；反馈表单给出明确错误并引导到 GitHub Issues。

表结构与验证记录见 [`HANDOVER.md`](HANDOVER.md) 第 18 节。

## 许可证 / License

本项目以 **GNU Affero General Public License v3.0 only（AGPL-3.0-only）** 授权，全文见 [`LICENSE`](LICENSE)。第三方组件与数据来源见 [`NOTICE`](NOTICE)。

This project is licensed under the **GNU Affero General Public License v3.0 only (AGPL-3.0-only)**. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

## 贡献 / Contributing

欢迎提交 Issue 反馈问题与建议。当前采用维护者主导模式：PR 请先开 Issue 讨论，优先接受 bug 修复、文档与小范围改进；功能类改动建议先 fork。详见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## 免责声明 / Disclaimer

- 本项目为个人开源项目，**非 JetPhotos 官方工具**，与 JetPhotos 及其关联方无任何关系。
- 部分功能需要联网访问 JetPhotos 公开接口，请遵守目标网站的使用条款并保持合理请求频率。
- 软件按“现状”提供，不附带任何担保；使用本工具不保证投稿通过审核。
