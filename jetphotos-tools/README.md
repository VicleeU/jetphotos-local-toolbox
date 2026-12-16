# 核心应用 · jetphotos-tools

`index.html` 是「图片试车台」的唯一产品代码：一个零依赖、零构建、可离线双击运行的单文件 HTML/Canvas 应用。`图片试车台.html` 是它的字节一致副本，用于绕过本地浏览器缓存（修改 `index.html` 后必须同步）。

## 说明

- 桌面端（`jp-desktop/`）通过 Electron 加载本文件；桌面增强入口由 `preload.js` 注入的 `window.__jpDesktop` 提供，纯浏览器下不存在，不影响离线使用。
- 官方图比对功能需要联网，并依赖 `jp-relay/` 部署的临时上传中转（也可自带中转，修改 `index.html` 内的 `OFF_UP_ORIGIN` / `OFF_UP_SC` 常量）。
- 算法口径与实测数据见仓库根目录 [`HANDOVER.md`](../HANDOVER.md)。

## 自检

```bash
cd ..
./check.sh syntax   # 解析 index.html 内联脚本并 node --check
./check.sh copy     # 校验两个 HTML 副本一致
./check.sh ui       # 无头浏览器冒烟（需 Chrome/Chromium，可用 JP_CHROME 指定）
```

`smoke.js` 不依赖 npm 包，直接通过 Chrome DevTools Protocol 驱动无头浏览器，检查 7 个工具面板渲染、主图加载及官方比对入口。

## 许可

AGPL-3.0-only，见仓库根目录 [`LICENSE`](../LICENSE) 与 [`NOTICE`](../NOTICE)。
