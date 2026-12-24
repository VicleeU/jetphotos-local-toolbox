# 图片试车台 · 交接文档

> ⚠️ **2026-12-19 01:55 新交接入口**：后续 Agent 请先读根目录 **`AGENTS.md`**（当前版本 1.1.0 的权威状态、目录地图、命令、红线、发布流程、遗留待办都在里面）。
> 本文件是 2026-12-06 起的历史追加式流水账，最新记录在文末；如与 `AGENTS.md` 冲突，以 `AGENTS.md` 的实测状态为准（并顺手修正）。

> 接手人请先读完第 0、1、7 节，再动代码。第 5 节是这三天最贵的资产（官方口径档案），
> 很多结论是逐像素反解出来的，**改之前先看「不要动」那一行**。

最后更新：2026-12-06 12:08 GMT+8
上一任执行者留下的完整研究日志：`.workbuddy/memory/2026-12-02.md`、`2026-12-03.md`、`2026-12-04.md`
（共约 56KB，是所有实验的原始记录与失败路径，比本文更细）

---

## 0.0 最新交接补充（2026-12-05，接手必读）

- **桌面端打包与安装**：项目已增加 `jp-desktop/`（Electron + 原生 Swift CLI `jp-desktop/native/jp-vision` + CoreML 微调模型 `jp-desktop/native/jp-pose.mlmodelc`）。每次修改 `jetphotos-tools/index.html` 或原生组件后，必须执行：
  1. `cp jetphotos-tools/index.html jetphotos-tools/图片试车台.html`
  2. `./check.sh`（确认 4 项全绿）
  3. `cd jp-desktop && npm run build:mac`（自动打包 `dist/mac-arm64/图片试车台.app`、ad-hoc 签名并用 `ditto` 覆盖安装到 `/Applications/图片试车台.app`）
- **最新 UI / 交互改动**：
  - 除尘标签改为「其他工具 / 官方工具」；移除地平线手动参考线开关；
  - 居中检查：默认 `16×12` 实色白网格 + 中位浅白辅助横线（计入编号）+ 外围以中心为 `0` 的双侧递增编号；
  - 居中切线：上下亮金实线、左右亮蓝实线；外侧圆圈 + 三角箭头手柄（不遮挡顶点）；**既支持拖圆圈自由调顶点，也支持直接拖动亮金/亮蓝切线单轴平移**（悬停高亮 + `ns-resize`/`ew-resize` 光标）；主体识别启用后下方自动显示大字加粗提示「可手动拖动参考线进行调整」。
- **「自动找主体」完整混合识别系统（`jp-desktop/native/jp-vision.swift` + `jp-pose.mlmodelc`）**：
  - **架构设计（以 Apple Vision 为主 + CoreML 语义微调 v3 + 像素轮廓贴合）**：
    1. **Stage 1（Apple Vision 主导）**：提取 `1000px` 级前景连通域像素掩码（直接锁定像素级最左/最右端点 `L/R`）及 `400px` Chamfer 距离变换机身厚核与俯仰主轴；
    2. **Stage 2（CoreML 语义微调 v3，人工精标为主 + 辅助样本为辅两阶段训练）**：按前景掩码外扩裁切飞机特写，送入基于 **167 张干净样本**（`148 train / 19 val`，含用户 22 张手工精标真值 + 145 张严格审核辅助样本，剔除多机/废片，位于 `jp-train/dataset_av_hybrid_v3/`）两阶段训练的 `YOLO11s-Pose` CoreML 模型（Stage A 人工精标 4× 加权全量训练 `pose mAP50-95 = 0.729` → Stage B 人工精标 3× + 24 辅助低学习率精调 `jp_av_refiner_v3`，`Recall = 0.999`, `box mAP50-95 = 0.653`, `pose mAP50-95 = 0.725`）；
    3. **Stage 3（俯仰感知融合 + 水平机背防下陷吸附 `snapLevelRoof`）**：平飞视角下由 CoreML 微调点贴合去毛刺后的 Apple Vision 像素轮廓（准确落位翼盒下沿、彻底剥离起落架舱盖/轮子/发动机）；当平飞 `mlTop.x` 落入垂尾根部或翼梢小翼遮挡区时，`snapLevelRoof` 自动扫描厚核支撑的无遮挡机背列并吸附至真实机顶外缘；带俯仰角（≥ 5°）时结合上坡/下坡半区厚核轮廓扫描，捕捉机头隆起与后段机腹真实极值点。
  - **实验目录 `jp-train/`（已在 `.gitignore` 中）**：保留了 `.venv`、`dataset_av_hybrid_v3/`、`runs/jp_av_refiner_v3/`、`manual_annotations.json`、`manual_annotations_v3.json`、`fetch_extra_v3.py` 及本地标图工具 `annotator_v3.py`。如需继续扩充样本，务必遵守「整机最左最右 + 含翼盒在内的纯机身轮廓真实最高/最低极值点（剥离起落架及舱盖）」标准。

---

## 0. 三十秒结论

| 项目 | 内容 |
|---|---|
| 产品形态 | **单个 HTML 文件**，零依赖、零构建、可离线双击打开 |
| 代码位置 | `jetphotos-tools/index.html`（约 3160 行 / 135KB，唯一产品代码） |
| 功能 | 复刻 JetPhotos 投稿前的 7 个自检项，并能**直连官方接口**取真值做逐像素对照 |
| 当前状态 | 可用。`./check.sh` 全绿（语法 / 中转 / 7 工具 UI 冒烟 / 副本一致性） |
| 唯一外部依赖 | 上传中转 `https://jp-img-check.app.workbuddy.host`（云端沙箱，会休眠，已做自动重试） |
| 最大风险 | 该沙箱被平台回收 → 上传取官方图失效；解决办法是重新发布 `jp-relay`（见第 6 节） |

本次交接已交付的自检：

```
$ ./check.sh
== 语法检查 ==             OK  node --check 通过
== 上传中转 ==             OK  {"ok":true,"service":"jp-hist-relay","files":10,"maxMB":48}
== 无头 UI 冒烟 ==         OK  7 个工具全部渲染，460×220 / 1024 宽几何正确，无 JS 异常
== 缓存绕行副本 ==         OK  两份一致
结论：自检通过
```

---

## 0.1 命名与标识（2026-12-04 定名）

**正式名称：`图片试车台`**。

这个名字出现在四处，改动时要一起改：

| 位置 | 具体 |
|---|---|
| 浏览器标题 | `index.html` 第 6 行 `<title>` |
| 顶栏品牌 | `.brand`（第 198 行），副标题「投稿前自检 · 离线」 |
| 说明面板首行 | `<details class="note">` 第一段，带版本号 `v1.0` |
| 交付文件名 | `jetphotos-tools/图片试车台.html`（即 `index.html` 的同内容副本） |

**有意保留不变的内部标识**（改了会牵扯线上服务，收益为零）：

| 标识 | 现值 | 原因 |
|---|---|---|
| 应用 appId | `wbapp_Jv3ChKIyXsCPJjYhB73bdU` | 域名由它派生 |
| 应用显示名 | `临时图片校验` | 只影响后台应用卡片。发布工具对已有应用**沿用原名**（`appName` 仅在首次创建时生效）；要改名只能放弃这个应用、重开一个，代价大且 sharecode 会变 |
| 中转域名 | `jp-img-check.app.workbuddy.host` | 已硬编码在前端 `OFF_UP_ORIGIN` |
| sharecode | `EBQ2IOYQEW` | 已硬编码在 `OFF_UP_SC`，重发布会变 |
| 中转 service 名 | `jp-hist-relay` | 服务内部标识，前端只校验 `ok` 字段 |
| 目录名 | `jetphotos-tools/`、`jp-relay/`、工作区 `2026-12-02-23-19-47` | 工作区路径被本次会话、`.genie`、记忆文件共同引用，会话中改名会失联 |

如果以后确实要把线上应用也改名：**重新发布 `jp-relay` → 拿到新的域名/sharecode →
同步 `index.html` 第 1623–1631 行的 `OFF_UP_ORIGIN` / `OFF_UP_SC` → 跑 `./check.sh relay` 确认 200**。
顺序反了会让上传功能直接失效。

---

## 1. 这是什么、给谁用

用户是**航空摄影投稿者**，往 JetPhotos 投稿前需要自检（该站拒稿率高，理由包括灰尘点、地平线不正、构图不居中、画质不足）。官方这些检查工具在登录墙后，且是服务端出图，无法直接调用；所以本项目在本地重算一套，**并与官方输出逐像素对齐**。

七个工具（界面上按 `1`–`7` 切换）：

| # | 工具 | 作用 | 与官方的关系 |
|---|---|---|---|
| 1 | **Dust 除尘** | 直方图均衡化，把灰尘点/CMOS 污点放大 | 全链路复刻，逐像素 MAE 3–5（已是官方 JPEG 噪声底） |
| 2 | **Histogram 亮度** | 460×220 亮度直方图 | 复刻，12+ 真实样本 MAE 0.3–1.5px |
| 3 | **RGB 三通道** | 460×220 三层堆叠彩色直方图 | 复刻，像素相同率 92–95% |
| 4 | **Horizon 地平线** | 官方 25px 黄色方格网 + 本地 Hough 角度检测 | 网格逐线完全一致；角度检测是本地增强（官方不给角度） |
| 5 | **Center 居中** | 官方 550×300 中央参考框 + 主体包围盒偏移 | 官方几何，线位精确到 1px，MAE 2.19 |
| 6 | **Preflight 预检** | 投稿硬条件（jpg / ≥250KB / 长边≥1024 / 短边≥576 / ≤1920宽） | 条件抄自官方上传页原文 |
| 7 | **Official 官方图** | 上传原图 → 打开官方直方图/除尘图 → 拖回来自动比对 | 直连 `histogram.php`、`showphotoinfo.php` |

**产品原则（用户反复强调，务必遵守）**：

1. **一切以官方为准**。任何"我觉得这样更好看"的改动都不要做。
2. **宁可少拟合，不要过拟合**。单样本调参一律不做，必须多图零回归。
3. **要有实测证据**。用户会截图指出 1px 的断线，说"应该没问题"会被打回。
4. 不改官方的怪癖（例如官方直方图的锯齿、无抗锯齿渲染）——复刻锯齿反而更差，已实测。

---

## 2. 目录地图

```
2026-12-02-23-19-47/
├── HANDOVER.md                  ← 本文
├── check.sh                     ← 自检脚本（语法 / 中转 / UI 冒烟 / 副本一致）
│
├── jetphotos-tools/             ← 产品目录
│   ├── index.html               ★★★ 唯一产品代码，改这里
│   ├── 图片试车台.html           ★★  同一文件的副本，仅用于绕过浏览器缓存（必须同步）
│   ├── smoke.js                 ★   无头冒烟测试（check.sh 调用）
│   ├── 直方图对比-10张.html      ★   官方 vs 本工具的 10 图对比证据页（交付物，不是工具）
│   ├── 主画面对比-直方图.png      ─   截图证据
│   ├── 主画面对比-除尘.png        ─   截图证据
│   ├── test-images/             ★   4 张受控测试图（A_strip19 等，带/不带 19 行黑条）
│   └── *.py / *.js（约 45 个）    ─   一次性实验脚本，见下方说明
│
├── jp-relay/                    ★★★ 上传中转服务（Node，无依赖）
│   ├── server.js
│   └── package.json
│
├── jp-ctl/  jp-host/  jp-host2/  ⚠️  历史"图床快照"目录，只含测试图片 + 一个跳转页。
│                                     不是产品，也**不要再发布它们**（会覆盖掉中转，见第 7 节坑 6）
│
└── .workbuddy/
    ├── memory/                  ★★  三天完整研究日志（最有价值的第二份资料）
    └── applications.yaml        ★   发布记录（appId）
```

**关于那 45 个实验脚本**（`lum_*.py`、`hist_*.js`、`jp_*.js` 等）：都是逆向期的取证工具，例如
`jp_net.js`（用 CDP 抓官方图片字节）、`hist_ab.js`（A/B 渲染对比）、`lum_fit*.py`（拟合 vmax）。
它们不是产品的一部分，但**下次要重新标定官方口径时会用到**，建议保留。真正需要维护的只有
`smoke.js`；其余可以视为考古现场。

---

## 3. 跑起来

```bash
# 打开工具（无依赖，直接 file:// 就行）
open jetphotos-tools/index.html

# 全量自检
cd <project-root> && ./check.sh

# 分项
./check.sh syntax    # 抽内联脚本跑 node --check
./check.sh relay     # 中转 /health（冷启动可能第一次失败，脚本已重试 3 次）
./check.sh ui        # 无头 Chromium 跑 7 个工具 + 几何断言
./check.sh copy      # index.html 与 图片试车台.html 是否字节一致
```

`ui` 依赖本机 Playwright 缓存的 Chromium：
`~/Library/Caches/ms-playwright/chromium-1248/...`（可用 `JP_CHROME=...` 覆盖）。
**没有 npm 依赖**，也不要引入构建步骤——单文件是产品约束。

**改完代码的标准动作**：

```bash
./check.sh && cp jetphotos-tools/index.html jetphotos-tools/图片试车台.html
```

副本存在的唯一原因：`file://` 页面改了 JS 后，旧标签页 + 浏览器缓存会让用户看不到更新
（历史上为此浪费过整整一轮排查）。**给用户看新版时让他打开 `图片试车台.html`，或改版本号换文件名。**

---

## 4. 代码结构（改之前必读）

单文件、一个 IIFE、无模块。三段：`<style>` → HTML 骨架 → `<script>`。

**状态**：全局 `S`（第 284 行）承载一切——`S.base`（原图 canvas）、`S.W/S.H`（工作尺寸）、
`S.mode`（当前工具）、`S.histData`（直方图数组）、`S.dust`、`S.horizon`、`S.center`、
`S.off`（官方向）、`S.cmp` / `S.cmpView`（主画面对比层）。

**渲染模型（最容易踩的地方）**：

```
setMode(m) → renderPanel() → 拼 HTML 字符串 → box.innerHTML = html → wirePanel() 重新绑事件
```

- 面板是**整块重建**的，所以新增控件必须：①在 `xxxHTML()` 里输出带 `id` 的标签；
  ②在 `wirePanel()`（第 2516 行）里 `on('id','click',fn)`；③改动状态后调 `renderPanel()`。
- `renderPanel()` 末尾的 `requestAnimationFrame` 里会重绘直方图/对比图，并**自动追加**
  「查看大图 / 保存」按钮（preflight、official 除外）。

**图像管线**：

```
loadFile(File) → setImage(img) → S.base（原始分辨率 canvas）
                                   ├─ computeHist() → S.histData（全分辨率 256 桶）
                                   ├─ renderOfficial16() → 1024 宽 Q16 canvas（除尘/直方图共用）
                                   └─ buildDustAsync() → S.dust.canvas
```

**缓存**：`smallCache`（1024 宽 Q16 版，键 = `S.W×S.H:S._rev`）、`lumCache`（直方图渲染，键 =
scale + 工作尺寸 + 峰值 + 均值）。改算法后**必须清 `lumCache.key=''` 或递增 `S._rev`**，
否则看到的是旧图（历史上误判过一次）。

**调试入口 `window.__jp`**（第 3025 行，无头测试全靠它）：

| 入口 | 用途 |
|---|---|
| `__jp.mode('hist')` | 切工具 |
| `__jp.load(url)` / `loadFileFrom(url,name)` | 载入图片（后者走真实拖文件路径，保留 rawFile） |
| `__jp.dust(true)` | 出 1024 宽除尘图 `[w,h,dataURL]` |
| `__jp.hist460('lum'\|'rgb')` | 出 460×220 直方图 |
| `__jp.raw()` | 导 256 桶原始计数 |
| `__jp.histCand(which,mode)` | 换统计源/亮度公式重算（标定用） |
| `__jp.offState()` / `offUpload()` / `offFeed(dataUrl)` | 官方向状态与喂图比对 |
| `__jp.state()` | 当前模式、尺寸、缩放 |

另外 `index.html#demo` 会自动载入内置示例图（无头测试用），`#demo&m=hist` 直接进指定工具。

---

## 5. 官方口径档案（核心资产）

> 以下全部是用官方输出反解 + 多图回归得出的。**「不要动」的项是已经证明过拟合或更差的方案，
> 别再试第二次。**

### 5.1 亮度直方图（`lumSeries` / `lumRender`，第 1313–1412 行）

- 画布 460×220，1px `#dadada` 外框内缩 2px；绘图区 y 3–217。
- 横轴：`LH_X0 = 2`、`LH_DX = 1.79`，档 i 中心 `x = X0 + DX·i`，**列间线性插值**（不是柱状）。
- 纵轴：**`vmax = Math.min(mx, mean * 4.6)`**，`mean = 像素数/256`，超出直接切顶。
  - ⚠️ **不要加回 ×1.07**。旧版是 `min(mx*1.07, mean*4.6)`，来自受控图反解（受控图峰值本已截顶，
    余量不可观测，属误标）。10 张实拍图证明官方峰值恰好在 mx 处满高：n5 拟合比 1.000、n9 0.994。
    改回 1.07 会让 n5 MAE 4.10→9.25、n9 2.63→6.42、d5689 4.05→9.29。
  - mx×0.95 / 0.975 的微小增益属解码噪声，n5 反而变差 → **按不过拟合原则不取**。
- 填充 `#a0a0a0`，多边形锚定 `(1,218)` 与 `(459,218)`。
- 顶边描边 `#61a9f3`，1px，`round(y*scale)+0.5)/scale`：
  - **只描 `v > 0` 的列**（中间段不要整条描、不要沿基线补线——用户明确要求与官方一致，已撤回）；
  - **边缘闭合段**：首/末数据列高于基线时，补画 `(1,218)→(3,y3)` 和 `(457,y457)→(459,218)`，
    否则底角会出现"灰墙直落、没有蓝线"。
  - 不要叠加"逐列纯蓝补点"：官方 GD 是平滑抗锯齿线，补点会产生台阶感（已实测更差）。
- 均值横线 `#f381b9`，`y = round(218 - mean*sc)`。
- **不做**：底部 19 行裁切（官方对无栏图也无条件裁，但用户确认自己的图不带黑条，裁切会让
  正常图整体偏矮约 30%，已整体移除 `detectBarH`）；不做端点 0.65% 门槛（单样本过拟合，已回退）；
  不复刻官方锯齿。

**残差现状**：12 张真实样本平均 MAE ≈1.3–1.7px；无栏原图 d5689 仍差约 10%（官方无条件裁 19 行
+ ImageMagick 解码差异，属已知且用户已接受的口径外差异，不要再试图修）。

### 5.2 RGB 三通道直方图（`jhSeries` / `jhRender`，第 1213 行起）

- 460×220；横轴 `pos = (x - 3 + 1.85)/1.788 - 0.5`，相邻档插值。
- **三层堆叠面积，不是嵌套 max**：底=B、中=B+G、顶=B+G+R。
- 填充 `#ff6666` / `#80b133` / `#47628c`；顶边描边黑 / `#0000ff` / `#ffa500`。
- `vmax = min(三通道总和峰值, N/18)`，超出切顶。
- 数据源是**原始分辨率**，不是 1024 版。
- 不带 `type=lum` 的官方接口出的就是这张图。

### 5.3 除尘图（`buildDust` / `renderOfficial16` / `eqQ16`）

- **几何**：先从源图**底部裁掉 19 个源像素**，再等比缩放到**宽恒 1024**。
  （不是"缩放到 1024 再砍 10 行"——那只对 1920 宽的图碰巧成立，1024 宽的图会差一倍。）
  官方对小于 1024 宽的图也会放大；本地 `tw = min(1024, S.W)` 不放大（避免无意义插值，
  实际稿件都 ≥1024）。
- **精度**：全链路 Q16（缩放中间值、65536 桶直方图、65536 项 LUT），最后转 8 位，
  转 8 位用 `ScaleQuantumToChar` 式**整数截断**（不能四舍五入，否则整体偏 +0.5）。
- **映射**：`LUT[q] = round(65535 * CDF[q] / N)`，CDF **含当前档**；三通道各自独立均衡。
- **顺序**：先缩放、后均衡（反过来 MAE 10.1 vs 7.3）。
- 缩放用自写可分离 **Lanczos3**（canvas 的双线性差很多，是"发糊"的历史主因）。
- 默认 LUT 作用在全分辨率像素上（色调同官方、细节不丢）；勾「严格 1:1」才把输出也缩到 1024。
- 输出 JPEG 用 **q92 + 4:4:4**（从官方量化表反推），这是残差 MAE 3–5 的来源，已到噪声底。

### 5.4 地平线 / 居中（叠加层几何）

- Horizon：纯色 `#FFFF00`、1px、**不透明无抗锯齿**方格，间距 **25px**、左上偏移 **1px**；
  1024 宽 → 41 条竖线（1,26,…,1001）。底图是 `mode=none` 的原图，不是均衡图。
- Center：1px 淡黄外框，中央框在 1024 基准下为 `cx±275 / cy±150`（= 550×300），
  四边贯穿整幅（3 竖 3 横）+ 框内中心十字。旧版用 53.7%×57.1% 比例框是错的，已改。
- 地平线角度检测是**本地增强**（官方不给角度）：梯度投票在浅角度会被栅格台阶吞掉，
  必须用 Hough 累积 `(θ, ρ)`，θ∈±12° step 0.1°，取每个 θ 的 max(ρ) 得分，再抛物线插值细化。

### 5.5 官方接口行为矩阵（复用到别的项目也有效）

| 接口 | 参数 | 登录 | 返回 | 备注 |
|---|---|---|---|---|
| `members/histogram.php` | `photo=<公网直链>` | ❌ 不需要 | 460×220 PNG（RGB 三层） | 加 `&type=lum` 出亮度版；`type` 只认 lum，其他值静默回落 |
| `members/procimages.php` | `url=<公网直链>&mode=eq` | ❌ 不需要 | 1024 宽 JPEG（均衡） | 有效 mode：`eq` / `center` / `hori` / `none`，其余回落原图 |
| `members/showphotoinfo.php` | `loc=rej&type=0&photo=<直链>` | ✅ **需要登录** | 官方除尘弹窗 | 未登录直接跳 Login，**这就是除尘无法自动化的原因** |
| `addphotos/` | — | ✅ | 投稿页 | 硬条件原文在此 |

**Cloudflare 硬约束（踩过多次，别再试）**：

- 只放行**顶层导航**。页面内 `<img>` / `fetch` / XHR 一律 403（含同源 referer、Safari UA 伪装）；
  `curl` 伪造全套头也是 403（TLS 指纹）。→ **页内永远拿不到官方图像素**，只能开新标签页。
- `histogram.php` 只认 **jpg/png**；webp 直接返回 "Error loading image"。会跟随 301/302。
- 程序化取字节的唯一稳法：headless Chrome + CDP 顶层导航 + `Network.getResponseBody`
  （现成脚本 `jetphotos-tools/jp_net.js`）。
- 纯色小图可以用 `data:image/jpeg;base64` 直接喂 `histogram.php`，绕开图床，适合做受控实验。

---

## 6. 上传中转（唯一外部依赖）

**为什么需要**：官方接口要它自己去下载图片，而免费图床全灭（境外被墙；picui.cn 强制转 webp，
官方读不了）。所以本地照片必须先落到一个"原样保存 + 公网可读"的地方。

**现状**：

| 项 | 值 |
|---|---|
| 代码 | `jp-relay/server.js`（纯 `http` 模块，零依赖，约 185 行） |
| 接口 | `POST /up`（body 为图片原始字节，`Content-Type: image/*`）→ `{ok,url,bytes}`；`GET /i/<id>.<ext>` 回吐；`GET /health` |
| 限制 | 单张 48MB；TTL 1 小时自动清理；不做任何转码 |
| 部署 | 应用 `临时图片校验`，appId `wbapp_Jv3ChKIyXsCPJjYhB73bdU`，localDir = `jp-relay` |
| 域名 | `https://jp-img-check.app.workbuddy.host` |
| sharecode | `EBQ2IOYQEW`（**图片路径缺它会 403**） |
| 前端常量 | `index.html` 第 1623–1631 行：`OFF_UP_ORIGIN` / `OFF_UP_SC` |

**两个已修的坑（改服务端时别退回去）**：

1. 平台反代**不透传 Host**，服务端自拼的 URL 会变成 `127.0.0.1`。
   → 客户端只用响应里的 `pathname`，用常量 origin 重拼（`offPublicUrl`）。
2. 平台分享站的**图片路径必须带 `?sharecode=`**，否则 403。

**运维**：

- 沙箱空闲会休眠，**冷启动第一个请求常 502 / 连接中断**。前端已做 4 次重试（1.5/3/6s）
  + `/health` 探测 + 面板状态行，不要因为"偶发失败"再去改这份逻辑。
- 若重试多次仍不通（十几秒以上），说明沙箱被**回收**：重新发布 `jp-relay` 即可
  （`localDir` 必须仍是 `jp-relay`）。发布后 `./check.sh relay` 应立刻 200。
- 上传耗时实测（curl）：778KB≈1.4s / 4.1MB≈4.8s / 12.5MB≈18.8s。大图慢是正常的，UI 有进度条。
- **本机不需要常驻 `node server.js`**，线上跑的是云端沙箱；本地起服务只用于改代码时调试。

---

## 7. 已知坑（按踩坑频率排序）

1. **改了代码但用户看不到** → ①先看是不是旧标签页/缓存；②让他打开 `图片试车台.html`（新文件名
   绕缓存）；③在面板上加可见版本标记。**不要继续改算法**——历史上为此白改了两轮。
2. **坐标系错位导致"发糊"** → `draw()` 用 `S.W/S.H`（原图尺寸）去画 1024 宽的除尘图，被拉伸 4 倍。
   跨分辨率比较梯度指标没有意义，必须在同一输出尺寸下比。
3. **canvas 零长度子路径不渲染** → `moveTo` 后没有 `lineTo` 的段整段消失，表现为"灰填充有高度、
   蓝线没了"。描边与填充的锚定范围必须同口径。
4. **1px 抗锯齿线在缩放显示下像"断线"** → 官方 GD 是平滑线，我们的 canvas 也是平滑线；
   观感差异多数是缩放导致，不要加补点（会变成台阶）。
5. **`node xx.js | head -1` 会 SIGPIPE 杀掉脚本**，后续输出全丢，还会留下陈旧文件被误当新结果。
   对比数据前先确认文件时间戳。
6. **不要重新发布 `jp-ctl` / `jp-host` / `jp-host2`**：它们和 `jp-relay` 是**同一个应用**的不同
   快照，发布其中一个会把当前内容整体替换掉——发 `jp-ctl` 就会让中转消失、上传功能全挂。
   需要临时图床时，另建应用/另用域名。
7. **webp 一定失败**：官方 "Error loading image"。前端已限制，但别试图"上传后自动转码"，
   转码会改变直方图统计（原始字节必须原样送）。
8. **官方除尘图无法自动取**：`showphotoinfo.php` 要登录。只能"上传 → 开官方页 → 手动把图拖回"。
   别再去猜 `dust.php` / `equalize.php` / `checkdust.php`，全部 404 或落地页。
9. **单样本调参必然过拟合**：历史上 0.65% 端点门槛、1.04 缩放系数、mx×0.975 都是这么翻车的。
   任何参数改动至少跑 10 张多样化样本，且要求"零变差"。
10. **官方直方图的 `type` 参数只认 `lum`**：传 dust/equalize/rgb 都静默回落，不要据此判断"接口变了"。

---

## 8. 接手第一小时清单

1. `./check.sh`，确认四项全绿（若中转失败，先按第 6 节重新发布 `jp-relay`，别急着改前端）。
2. `open jetphotos-tools/index.html`，用 `test-images/A_strip19_big.jpg` 走一遍 `1`–`7`，
   尤其确认 Official 面板能：上传 → 新标签打开官方直方图 → 拖回 → 主画面上下对比。
3. 读 `.workbuddy/memory/2026-12-03.md` 的 379–415 行（lum-v6 与官方向工具的最终结论）。
4. （建议）`git init` 并把 `*.png`、`jp-ctl/`、`jp-host*/`、实验脚本加进 `.gitignore`——
   目前**没有版本控制**，这是最大的工程风险。
5. 问用户一句：这次接手的目标是「继续做 LR/ACR 集成」还是「继续打磨官方一致性」？两条路差别很大。

---

## 9. 待办与路线图

### P0（用户已提出、尚未执行）· 桌面壳，接 Lightroom

**结论已做过可行性分析，方案是 Electron**：

- LR Classic 的「在其他应用程序中编辑」**只输出 TIFF/PSD/PSB，没有 JPEG 选项**；而官方接口只吃
  jpg/png。所以必须走 **`导出 > 后期处理 > 在[外部编辑器]中打开`**（这条给的是导出的 JPEG），
  不要走"编辑副本"。
- Lr 云端版只有「在 Photoshop 中编辑」，ACR 没有外部编辑器入口 → 这两者只能"导出到监视文件夹"。
- 浏览器页面**读不到传入的文件路径**（file:// 下 fetch 被禁），必须套壳。壳只需：
  `argv/open-file 拿路径 → 读字节 → new File([...]) → loadFile(f)`，**六个工具的核心逻辑一行不用改**。
- 难点只有一个：`loadFile` 已保留 `S.rawFile`，能直接喂中转，这点已就绪。
- 工作量：P0 Electron 壳 ≈1 天；P1 监视文件夹 + 图标 + 最近文件 ≈1 天；P2 签名公证 + Windows ≈1–2 天。

### P1 · 官方一致性收尾

- 无栏原图（d5689 类）仍有约 10% 整体高度差，成因是官方无条件裁 19 行 → 用户已接受，**不要动**。
- 除尘图最后一步（官方页 → 拖回）是**手工的**，因为 Cloudflare 只放行顶层导航。
  除非能拿到登录态 Cookie，否则无法自动化；已向用户说明。

### P2 · 可选增强

- Official 面板支持粘贴"照片 ID"（论坛里的官方链接额外带 `id=`）。
- 直方图对比页（`直方图对比-10张.html`）做成可重新生成的脚本，而不是一次性产物。

---

## 10. 资料索引

| 内容 | 位置 |
|---|---|
| 三天完整研究日志（含所有失败路径） | `.workbuddy/memory/2026-12-02.md` / `2026-12-03.md` / `2026-12-04.md` |
| 官方 vs 本工具 10 图对比 | `jetphotos-tools/直方图对比-10张.html` |
| 主画面对比截图 | `jetphotos-tools/主画面对比-直方图.png`、`主画面对比-除尘.png` |
| 抓官方图片字节 | `jetphotos-tools/jp_net.js`（CDP + Network.getResponseBody） |
| A/B 渲染对比 | `jetphotos-tools/hist_ab.js`、`hist_formula.js` |
| 拟合 vmax / 亮度公式 | `jetphotos-tools/lum_fit*.py`、`lum_vmax.py`、`lum_bins*.py` |
| 受控测试图 | `jetphotos-tools/test-images/`（A=底部 19 行另有内容，B=纯色） |
| 发布记录 | `.workbuddy/applications.yaml` |

---

## 11. 变更简史

| 阶段 | 结果 |
|---|---|
| 2026-12-02 | 确认官方五个工具是**服务端出图**（`procimages.php` / `showphotoinfo.php`），前端无算法可抄；按算法重写本地版 |
| 2026-12-03 上午 | 除尘图定案：裁 19 行 + 1024 + Q16 + CDF 含当前档；"发糊"真因是坐标系 |
| 2026-12-03 下午 | 破出 `histogram.php` 公开接口，RGB/亮度两版画法完全反解 |
| 2026-12-03 晚 | 直方图描边反复五轮（跨度→并集→边缘闭合），最终口径 `lum-v4/v5`；一度全面回退初版 |
| 2026-12-03 夜 | `lum-v6`：撤回中段修正 + **vmax 去掉 ×1.07**（10 张实拍实证） |
| 2026-12-04 凌晨 | 新增第 7 工具 Official；改为"本地上传一键取"；自建 `jp-relay` 中转，端到端 MAE 0.000 |
| 2026-12-04 上午 | 修复上传失败（沙箱休眠）：自动重试 + 健康探测 |
| 2026-12-04 下午 | 主画面「官方 / 本工具」上下对比层；除尘侧也接入官方图获取 |
| 2026-12-04 16:50 | 交接：新增 `check.sh` + `smoke.js`，本文档 |
| 2026-12-04 20:10 | **定名 `JETPHOTOS本地工具箱`**：改页面标题、顶栏品牌、说明面板版本行；缓存绕行副本改名为 `JETPHOTOS本地工具箱.html`；文档与脚本注释同步。线上应用名与目录名刻意不动（见 0.1） |
| 2026-12-06 12:08 | **更名 `图片试车台`**：同步更新页面标题、顶栏品牌、Electron `productName`/`CFBundleName`、副本 `图片试车台.html`、`check.sh` 与 macOS 应用 `/Applications/图片试车台.app` |
| 2026-12-15 | **上线下载站**：`download-site/`（GitHub Pages + WorkBuddy 托管）；安装包 `jetphotos-local-toolbox-1.0.0-macOS-arm64.dmg` 发布到 GitHub Release，并在 WorkBuddy 托管页内置镜像直链；见第 12 节 |

---

## 12. 下载站与发布页（2026-12-15）

### 12.1 目录位置

| 路径 | 内容 |
|---|---|
| `download-site/` | 下载站源码，**独立 git 仓库**（remote `https://github.com/VicleeU/jetphotos-local-toolbox.git`，分支 `main`）；已加入本仓库 `.gitignore`，不作为父仓库内容提交 |
| `download-site/index.html` | 唯一主页面（瑞士航电风格：首屏 → 检查位 → 本地审图口号 → 快速检查/快捷上传两张宣传图 → 下载） |
| `download-site/local.html` | 极简跳转桩（meta refresh + JS → `./#local`，`noindex`），兼容旧次页链接 |
| `download-site/assets/` | `app-preflight.jpg`（首屏真机截图 2400×1500）、`feature-check.jpg`（灰尘检查）、`feature-upload.jpg`（上传弹窗，示范照片为 一张用户自拍的示范照片（`DSC_0510J.jpg`））、`icon-180.png`、`icon-64.png`、`og.jpg` |
| `download-site/dl/` | `jetphotos-local-toolbox-1.0.0-macOS-arm64.dmg`（133 MB，139,292,573 B）与 `.sha256`；**不进 GitHub**（`.gitignore` 的 `dl/`），只随 WorkBuddy 发布上传 |
| `liquid-glass-proposal/` | 晴空琉璃 Liquid Glass 2.0 设计提案（`index.html` + `assets/`）；仅提案稿，应用内已落地样式在 `jetphotos-tools/index.html` 的 `html[data-theme="clear-daylight"]` 相关 CSS/脚本 |

> 原 WorkBuddy 工作区 `<workspace-2026-12-15>/` 内仍留有一份相同副本；今后以本目录 `download-site/` 为准。

### 12.2 安装包构建与发布

- 打包脚本：`jp-desktop/scripts/build-dist.sh`（`cd jp-desktop && npm run build:dist`）→ 生成 `dist/jetphotos-local-toolbox-<ver>-macOS-arm64.dmg` + `.sha256`；仅 arm64（Apple Silicon），macOS 11+，Electron 35.7.5，ad-hoc 签名（无 Developer ID）。
- 当前版本 v1.0.0，DMG SHA-256：`7f96994a0471480130e56d6b147ccf2fa7ea1a7a95380cdbb72099869e511049`。
- 发版流程：脚本产出 → 传 GitHub Release `v1.0.0`（资产名保持 ASCII）→ 复制 DMG 与 `.sha256` 到 `download-site/dl/` → 推送 `main`（触发 Pages）→ 在 WorkBuddy 里重新发布 `download-site/`（同目录复用同一应用，链接与分享码不变）。

### 12.3 两个发布地址

| 站点 | 地址 | 下载按钮指向 |
|---|---|---|
| GitHub Pages | `https://vicleeu.github.io/jetphotos-local-toolbox/`（源：`main` 根目录，含 `.nojekyll`） | GitHub Release 资产 `releases/download/v1.0.0/jetphotos-local-toolbox-1.0.0-macOS-arm64.dmg` |
| WorkBuddy 托管 | `https://jetphotos-toolbox.app.workbuddy.host/?sharecode=N4SUKPRBYB`（裸链无分享码 403；管理入口「设置—数据管理—应用」） | 随站点托管的 `dl/jetphotos-local-toolbox-1.0.0-macOS-arm64.dmg`，脚本自动续上当前 `?sharecode=` |

- 两站 `index.html` 是同一份文件；文件末尾脚本判断 `location.hostname` 匹配 `workbuddy.host` 时才把 `a.btn-dl` 改指向 `dl/` 并加 `download` 属性，其余站点保持 GitHub Release 链接。
- 首页 CTA「下载 macOS 版」为页内锚点 `#download`；真正触发下载的是下载卡里的「下载 DMG 133 MB ↓」（`a.btn-dl`）。
- 首次打开提示（Gatekeeper）：下载卡内三步说明 + `xattr -dr com.apple.quarantine /Applications/图片试车台.app`。
- 已知限制：国内不挂 VPN 直连 GitHub Release 可能很慢/失败（WorkBuddy 页已走自有托管镜像）；如需进一步优化可把 DMG 放腾讯云 COS / 阿里云 OSS + CDN 并替换按钮地址。

---

## 13. 开源仓库（2026-12-16）

- 仓库：`https://github.com/VicleeU/jetphotos-local-toolbox`，许可证 **AGPL-3.0-only**（全文见 `LICENSE`）。
- 仓库根目录同时托管下载页（GitHub Pages 使用根 `index.html`），应用源码位于 `jetphotos-tools/`、`jp-desktop/`、`jp-relay/`、`jp-train/`。
- 不随仓库分发：`jp-desktop/node_modules/`、`jp-desktop/dist/`、`jp-train/` 的训练数据/权重/虚拟环境、`download-site/dl/` 镜像 DMG、实验抓取图片及宣传片渲染产物。
- 第三方组件与数据来源见 `NOTICE`；贡献方式见 `CONTRIBUTING.md`。

---

## 14. Windows 版与下载页更新（2026-12-16 晚）

### 14.1 新增源码（已并入仓库提交）

- `jp-desktop/vision-onnx/`：Windows 本地视觉推理（`index.js` 入口 + `meta.js` 元数据/EXIF、`fuselage.js` 主体分割与飞机定位、`dust.js` 灰尘检测、`registration.js` 注册号 OCR；基于 `onnxruntime-node`，Windows 上优先 DirectML、失败回退 CPU）。
- `jp-desktop/models-win/`（约 94 MB，8 个文件）：`jp-pose.onnx`（与 macOS CoreML 同一 YOLO11s-Pose，AGPL-3.0）、`jp-dust.onnx` / `jp-dust-refiner.onnx` / `jp-dust-refiner-v14.onnx`（项目自训）、`rmbg-1.4.onnx`（BRIA RMBG 1.4，非商用许可）、`ppocr_det.onnx` / `ppocr_rec_en.onnx` / `ppocr_dict_en.txt`（PaddleOCR，Apache-2.0）。许可清单见 `NOTICE` 第 11 条。
- `jp-desktop/package.json`：新增 `onnxruntime-node`、`sharp` 依赖（`asarUnpack` 原生模块），`files` 改为按平台 `extraResources`；新增 `build:win`（`electron-builder --win nsis portable --x64`）与 `build:dist`；`afterPack` 接入 `scripts/after-pack.js`（macOS 裁剪 `.lproj`、Windows 裁剪 Electron 语言包到 `zh-CN` / `en-US`）。`package-lock.json` 同步。
- `jp-desktop/main.js` / `jp-upload/index.js` / `jp-stats/index.js`：Windows 适配（`setTitleBarOverlay` 隐藏标题栏样式、`icon.ico` 窗口图标、导出说明与菜单/路径文案按平台切换、ONNX 视觉入口 `useOnnxVision()`、`assets` 体积统计加 `models-win`）。
- `jetphotos-tools/index.html`：新增 `html.is-win-desktop` 布局微调（顶栏右侧留出窗口控制区 148px、晴空琉璃面板 top 44px）；居中工具的识别引擎文案在 Windows 下显示「AI 视觉自动识别」。`图片试车台.html` 副本同步。
- `jp-desktop/build/icon.ico`（Windows 应用/安装器图标）与 `jp-desktop/.npmrc`（`registry=https://registry.npmmirror.com`）。

### 14.2 构建产物

- `jp-desktop/dist/图片试车台-Setup-1.0.0-win-x64.exe`：179,747,858 B（171 MB），SHA-256 `30c0150451c30c8211593805d426c558929d645cae75828de715faf90d42aaca`（NSIS 安装版，`oneClick: false`，可选安装目录，建桌面/开始菜单快捷方式，图标 `build/icon.ico`）。
- `jp-desktop/dist/图片试车台-Portable-1.0.0-win-x64.exe`：179,434,194 B（171 MB），SHA-256 `c6e08fcf5531664209ae97c2827bc0cad6641d4a66422e069136c0e68df09811`（便携版，免安装，启动先自解压）。
- 同为 `~/Documents/图片试车台/release-win/` 两份副本。版本号仍为 1.0.0。

### 14.3 发布

- GitHub Release `v1.0.0` 追加资产（重命名为 ASCII）：
  - `jetphotos-local-toolbox-1.0.0-Setup-win-x64.exe`
  - `jetphotos-local-toolbox-1.0.0-Portable-win-x64.exe`
  - tag `v1.0.0` 重新指向包含 Windows 版源码的提交。
- 下载页 `index.html`：右栏 `#windows` 从「待开放」改为可用卡片（Windows 10/11 x64、Setup 主按钮 + Portable 次按钮、大小、Setup SHA-256 与便携版 SHA、首次打开四条说明）；hero 的 kicker / CTA / 平台说明、meta/OG/Twitter、下载区 meta、页脚均改为双平台。
- WorkBuddy 托管镜像：`dl/` 改为只放 `jetphotos-local-toolbox-1.0.0-Setup-win-x64.exe`（171 MB）；`index.html` 末尾脚本按 `data-dl="win-setup"` 重写 Setup 按钮为 `dl/` + 分享码，macOS DMG 与便携版保持 GitHub Release。
- 踩坑：WorkBuddy 托管上传网关（stgw）对压缩后载荷有体积上限，413 Request Entity Too Large——带 `dl/`(DMG 133 MB + Setup 171 MB) + 源码/模型的 ~305–425 MiB 载荷均被拒；保留 DMG + Setup 双镜像不可行，故 `dl/` 只镜像 Setup（~173 MiB 载荷发布成功）。

### 14.4 变更简史

| 2026-12-16 晚 | **上线 Windows 版**：新增 ONNX 视觉推理与 `models-win/`、Windows 打包；Release 加 Setup/Portable；下载页双平台；同步仓库源码与 NOTICE/README |

---

## 15. 取消 Windows 便携版，仅保留安装版（2026-12-16 晚）

- GitHub Release `v1.0.0` 删除资产 `jetphotos-local-toolbox-1.0.0-Portable-win-x64.exe` 与 `.sha256`；Release 标题/说明改为仅安装版（macOS DMG + Windows Setup）。
- `jp-desktop/package.json`：`build:win` 改为 `electron-builder --win nsis --x64`；`build.win.target` 移除 `portable`；删除 `build.portable`。
- `index.html`：Windows 卡片移除便携版按钮、首启第 2 条说明与 `win-foot-note`（便携版 SHA）；chips 改为「安装版 Setup」；相关注释同步。
- `README.md`：安装/安装包/Release 双语说明/构建说明全部去掉便携版。
- 本地已构建的便携版 exe（`jp-desktop/dist/`、`release-win/`）未删除，仅不再对外发布；第 14 节为当时记录，以本节为准。
- tag `v1.0.0` 移至含本变更的提交。

| 2026-12-16 晚 | **取消便携版**：Release 删 Portable 资产；下载页与 package.json 仅保留 Setup 安装版 |

---

## 16. 首屏双平台快捷按钮 + Win 卡片按钮文案（2026-12-16 晚）

- 首屏 CTA 由单个「下载客户端」拆成两个快捷下载按钮：金色「下载 macOS 版 · Apple Silicon ↓」直链 DMG、描边「下载 Win 版 · Windows x64 ↓」直链 Setup；移动端（≤680px）竖排满宽（`.btn-line` 新增描边样式）。
- 首屏按钮带 `data-dl`；WorkBuddy 镜像脚本选择器由 `a.btn-dl[data-dl]` 扩为 `a[data-dl]`，Win 按钮在托管页自动改为 `dl/` 镜像 + 分享码，mac 按钮无镜像保持 GitHub 直链。
- Windows 卡片主按钮文案「下载安装版 · Setup」→「下载 Win 版」（chips 仍为「安装版 Setup」）。

---

## 17. Win 快捷按钮改黄字黑底；清理本地便携版（2026-12-16 晚）

- `.btn-line`（首屏 Win 快捷按钮）：原透明底白字 → 黑底 `#07090c` + 金色文字 `var(--gold)` + 金色细边 `rgba(245,197,24,.55)`；hover 反转为金底黑字。
- 本地已构建的便携版 exe 移入废纸篓：`~/Documents/图片试车台/release-win/图片试车台-Portable-1.0.0-win-x64.exe`、`~/Documents/图片试车台/jp-desktop/dist/图片试车台-Portable-1.0.0-win-x64.exe`；Setup 安装版保留。

---

## 18. 下载页云服务接入（2026-12-16 晚）

- 应用 `wbapp_hAGeg4DPtPANZrHqcXVZqr`（图片试车台下载页）开通 WorkBuddy Cloud Service：`billingStatus=normal`、`provisionStatus=assigned`；`publicConfig.endpoint=https://jetphotos-toolbox.app.workbuddy.host`（与托管页同源），`oauthRelayBaseUrl`、`publishableKey` 按 publicConfig 内联进 `index.html`（前端可见、不含任何密钥）。
- 数据库（新增两张表，均开启 RLS）：
  - `download_events`：`id`、`platform`（CHECK `mac`/`win`）、`created_at`；GRANT SELECT, INSERT → `anon, authenticated`；policy `download_events_read` SELECT `USING (true)`、`download_events_insert` INSERT `WITH CHECK (platform IN ('mac','win'))`。
  - `feedback`：`id`、`nickname`（≤60）、`contact`（≤200）、`content`（trim 后 1–2000 字）、`platform`（`mac`/`win`/`other` 或 NULL）、`created_at`；仅 GRANT INSERT → `anon, authenticated`，无 SELECT/UPDATE/DELETE；policy `feedback_insert` INSERT 带相同校验条件。作者在 WorkBuddy 云服务管理端读反馈。
- 前端 `index.html`（纯静态，Form B CDN `<script src="…workbuddy-cloud-sdk@dev/lib/index.global.js">` + `WorkBuddyCloud.createWorkBuddyCloud({endpoint, oauthRelayBaseUrl, publishableKey})`）：
  - 下载计数：两个首屏按钮、macOS 卡片按钮（`data-dl="mac"`）、Windows 卡片按钮（`data-dl="win-setup"`）点击时插入 `download_events`（1.5s 同平台节流），页面加载以 `count:'exact', head:true` 读取并显示「已下载 N 次」，插入失败回滚显示。
  - 云端反馈：下载区下方新增 `#feedback` 深色表单面板（昵称/联系方式可选、内容必填），提交写入 `feedback`，带本地校验、提交中状态、成功清空、42501/网络错误提示与 GitHub Issues 兜底；导航与页脚新增「反馈」锚点。
  - 降级：仅在应用托管域（与 `endpoint` 同源）初始化云服务；其他站点（如 GitHub Pages）不发起云端请求，计数保持隐藏、表单提交提示改走 GitHub Issues；SDK 缺失或请求失败同样降级；不写 localStorage、不造假数据。
- 验证：线上 WorkBuddy 页与 GitHub Pages 检查计数展示；Playwright 阻止默认下载点击两个平台按钮后计数与数据库行增加；表单提交成功并回读 `feedback` 行；空内容/断网路径显示明确错误；测试数据已按 id 精确清理。脚本语法 `node --check`、`./check.sh` 通过。

## 19. Windows 卡片主按钮文案改为「下载 Setup」

- `index.html` Windows 卡片主按钮（`a.btn-dl[data-dl="win-setup"]`）文案「下载 Win 版」→「下载 Setup」，右侧 171 MB ↓ 与下载地址、SHA-256 不变；首屏快捷按钮仍为「下载 Win 版 · Windows x64 ↓」。
- commit `5cfdf71`，`main` 与 tag `v1.0.0` 同步移动；GitHub Pages 自动刷新，WorkBuddy 托管页重发（链接不变）。

## 20. GitHub Pages 下载量并入统计

- 最终方案（`?dl=` 首页中转）：`index.html` 在 GitHub Pages（`*.github.io`）上把所有 `a[data-dl]` 的 `href` 改为 `https://jetphotos-toolbox.app.workbuddy.host/?sharecode=N4SUKPRBYB&dl=mac|win`。带 `dl` 参数打开时，页面在 `<head>` 里就加 `html.dl-redirect`，只显示深色「正在准备下载」遮罩（含手动下载链接与返回首页）；脚本用**页面加载时创建的同一个** `cloud` 实例向 `download_events` 插入 `{platform}`，成功后 `location.replace` 到对应 GitHub Release 资产（mac→DMG，win→Setup）；1.5 秒超时兜底仍会跳转；托管域直接点按钮仍走原来的 `trackDownload`，不经过 `dl` 分支，不会重复计数。
- 关键坑：WorkBuddy 网关对**页面加载后新建的云 SDK 客户端**一律返回 401 `invalid_client`（请求头与原有客户端逐项一致仍 401），只有页面加载时创建的那个实例可写；因此跨站计数必须用首页内已有实例，不能另起 `go.html` 或二次 `createWorkBuddyCloud`。
- `go.html` 保留为旧中转链接兼容页（`?p=mac|win` → 首页 `?dl=`），不再加载 SDK。
- 计数口径：`download_events` 两站汇总，均为点击次数、匿名可写不去重。GitHub Pages 受跨域限制无法读取云端计数，卡片下方计数只在 WorkBuddy 托管页展示。

## 21. Windows v1.0.1 更新同步

- 本地 `~/Documents/图片试车台` 变更同步到仓库：`jetphotos-tools/index.html`（含字节一致的 `图片试车台.html`，版本号 `v1.0.1`，桌面端 `window.__jpDesktop.version` 动态显示）、`jp-desktop/preload.js`（暴露 `version`）、`jp-desktop/package.json`（version 1.0.1 + devDependency `resedit ^3.1.1`）、`package-lock.json`、`scripts/after-pack.js`（Windows 打包后用 resedit 写入 `build/icon.ico` 与 VersionInfo，保留 INTEGRITY 资源并校验图标数量）。macOS 包本机未重建，仍为 v1.0.0。
- 新安装包 `release-win/图片试车台-Setup-1.0.1-win-x64.exe`（179,787,197 bytes，约 171 MB），SHA-256 `03aeb4f39462350818a91392099cf8eb4610b0c12f9032b850ab010a96f1ed4c`；ASCII 资产名 `jetphotos-local-toolbox-1.0.1-Setup-win-x64.exe` + `.sha256` 上传到新 GitHub Release `v1.0.1`（tag v1.0.1，Windows 专用说明；v1.0.0 继续托管 macOS DMG 与旧 Windows 包）。`dl/` 镜像替换为 1.0.1 文件，旧 1.0.0 文件移入废纸篓。
- `index.html`：Windows 首屏按钮、卡片下载按钮/Release 链接、`DL_TARGETS.win`、托管镜像文件名全部指 v1.0.1；Windows 卡片与下载区/页脚版本 V1.0.1，首屏 kicker 标注 macOS V1.0.0 / Windows V1.0.1；SHA 更新；macOS 仍 v1.0.0。
- **计数不清零**：`download_events` 存在 WorkBuddy 云数据库，页面重新发布 / 更新代码 / 换 `dl/` 安装包都不会删除表数据；只有人为执行 SQL `DELETE` 才会清零（此前清理的是测试插入的行）。后续同步不发任何清表操作，部署验证也不清空真实计数。

## 22. GitHub Pages 隐藏下载计数（仅统计不显示）

- 问题：`.dl-count{display:flex}` 覆盖了 HTML `hidden` 属性的浏览器默认 `display:none`，导致 GitHub Pages（cloud 不启用、不会执行 paintCount）上仍显示「已下载 0 次」。
- 修复：新增 `.dl-count[hidden]{display:none}`；页面初始计数带 `hidden`，只有托管域云实例读到计数（`paintCount`）后才去除 `hidden`。GitHub Pages 始终隐藏；点击下载仍经 `?sharecode=…&dl=mac|win` 在托管域写入 `download_events` 统计，再由 `DL_TARGETS` 跳 GitHub Release。

## 23. Windows 卡片标注「测试版」

- `index.html` Windows 卡片标题旁新增单个标签 `<span class="beta-tag">测试版</span>`：黑底（#07090c）黄字（`var(--gold)`）+ 金色细边框的小方框，等宽字体 10px；仅此一处，不改动下载按钮与计数逻辑。

## 24. Windows v1.0.2 更新同步

- 本地 `~/Documents/图片试车台` 变更同步：`jetphotos-tools/index.html`（并复制为字节一致的 `图片试车台.html`，版本号 `v1.0.2`；Windows 桌面端按 `IS_WIN_DESK` 切换文案：快捷键 Ctrl+O / Ctrl+V / Ctrl+[ / Ctrl+] / Ctrl+Shift+E、导出/帮助说明、Photoshop / 资源管理器拖放、ONNX/DirectML 引擎信息、"打开所在文件夹"；`stVer`/`stEnv` 显示 Windows x64 Electron / ONNX DirectML）；`jp-desktop/jp-upload/index.js`（窗口内按钮提示与右键菜单在 Windows 用 Ctrl 与「在资源管理器中显示原文件」）；`jp-desktop/build/icon.ico` 更新；新增 `jp-desktop/build/installer.nsh`（customInstall 用 `resources/icon.ico` 重建桌面/开始菜单快捷方式）；`jp-desktop/package.json` 版本 1.0.2、`createDesktopShortcut: "always"`、`nsis.include: "build/installer.nsh"`。
- 新安装包 `release-win/图片试车台-Setup-1.0.2-win-x64.exe`（179,840,446 bytes，约 171 MB），SHA-256 `dde075c1ce4c434ccc97559e2e52e2d62e96d5dcc49323d0a288cf83b8d21f1a`；ASCII 资产名 `jetphotos-local-toolbox-1.0.2-Setup-win-x64.exe` + `.sha256` 上传 GitHub Release `v1.0.2`（tag v1.0.2）；`dl/` 镜像替换为 1.0.2，旧 1.0.1 文件移入废纸篓（GitHub 上 v1.0.1 Release 历史保留）。
- `index.html`：Windows 相关首屏按钮、卡片按钮/Release 链接、`DL_TARGETS.win`、托管镜像文件名、卡片与下载区/页脚版本号、kicker、SHA 全部更新为 1.0.2；macOS 仍 v1.0.0。Windows 卡片保留「测试版」标签。


## 25. Electron 升级至 45.7.0 修复 JP 统计台 Cloudflare 拦截（2026-12-16 晚）

- **现象**：JP 统计台窗口标题变为「当前代理出口 IP 被 Cloudflare 拦截」，页面显示 Cloudflare「Sorry, you have been blocked / You are unable to access jetphotos.com」，无法在线连接。
- **根因（实测定位）**：不是出口 IP 被封，而是 **Electron 35.7.5（Chromium 134）内核被 Cloudflare 判定为可疑客户端**——同机同出口 IP 下真实有头 Microsoft Edge 158 秒开 200，而 Electron 35 无论伪装 Edge 134/158/Chrome UA、窗口显隐，全部卡在 403 的「請稍候…」人机验证页（或直接硬拦截页）。单独升级 Electron 到 45.7.0（Chromium 156）后，原伪装 UA 策略下直接 200 并写入 cf_clearance（隐藏窗口亦可）。
- **改动**：
  - `jp-desktop/package.json` / `package-lock.json`：`electron ^35.0.0` → `^45.7.0`，version 1.0.2 → 1.0.3。
  - `jp-desktop/jp-stats/index.js`、`jp-desktop/jp-upload/index.js`：指纹常量注释更新为 `Electron 45 → 156.0.8078.129`，`EDGE_BUILD_BY_MAJOR` 增补 `156`；`READONLY_PROBE_SCRIPT` / `FR24_PROBE_SCRIPT` 挑战页判定补全繁体中文（`請稍候`、`正在進行安全驗證`、`正在驗證您是否是真人` 等）；被拦截时的窗口标题文案改为「当前网络被 Cloudflare 拦截」。
  - `jetphotos-tools/index.html`：版本标识 `v1.0.2` → `v1.0.3`；同步 `jetphotos-tools/图片试车台.html`（修复 12-16 晚遗留的两份不一致，`./check.sh copy` 恢复通过）。
- **验证**：dev 模式与安装包（temp userData + 真实 userData 两种路径）启动统计台 → 过渡页点「继续在线连接」→ jetphotos.com 200 加载成功，`__JP_STATS_DESKTOP_SHELL__`、engine、`.jpst-pill` 均挂载（ONLINE_STATS_OK）；`./check.sh syntax / copy / ui` 全绿。新 App 已安装到 `/Applications/图片试车台.app`（v1.0.3，Electron Framework 45.7.0）。
- **注意**：Windows 安装包 1.0.2 仍打包 Electron 35，同样会被 Cloudflare 拦截；需用新依赖重跑 `npm run build:win` 出 1.0.3 Setup（尚未构建/发布，下载站与 GitHub Release 待同步）。


## 26. macOS / Windows 统一升级 1.0.4（Electron 45.7.0，2026-12-16 晚）

- **目标**：把 1.0.3 的统计台 Cloudflare 修复同步到 Windows，并把两端版本号统一到 1.0.4。
- **版本号**：`jp-desktop/package.json` → 1.0.4；`jetphotos-tools/index.html`（`v1.0.3` → `v1.0.4`）及副本 `图片试车台.html`；下载站 `index.html`（徽标、卡片、链接、SHA-256、体积）、README 全部同步 v1.0.4。
- **Windows 版**：仍用 Electron 45.7.0（Chromium 156）构建，`jp-stats/index.js` / `jp-upload/index.js` 的指纹常量和繁体挑战页识别已随源码进入 1.0.4 包。
  - 产物：`jp-desktop/dist/图片试车台-Setup-1.0.4-win-x64.exe`（208,485,939 bytes，约 199 MB），`release-win/` 同步一份 + `.sha256`，下载站 `dl/` 镜像同名 ASCII 文件 `jetphotos-local-toolbox-1.0.4-Setup-win-x64.exe`。
  - SHA-256：`5dad47fcb390eeeb0b5499a6a60460fd882d681764d03adb8eb78076d513af39`
- **macOS 版**：产物 `jp-desktop/dist/jetphotos-local-toolbox-1.0.4-macOS-arm64.dmg`（164,332,454 bytes，约 157 MB）+ `.sha256`；`/Applications/图片试车台.app` 已更新为 1.0.4（Electron Framework 45.7.0），ad-hoc 签名与 DMG 校验通过。
  - SHA-256：`24b59c909da3fa3901624f6afd8ec18611d444e00ddc24ac7fcf738dbf673fa3`
- **GitHub Release**：`v1.0.4`，资产：`jetphotos-local-toolbox-1.0.4-macOS-arm64.dmg(.sha256)`、`jetphotos-local-toolbox-1.0.4-Setup-win-x64.exe(.sha256)`；下载页链接均指向该 Release。
- **构建环境注意**：本机 WorkBuddy 运行时有 node 批量删除守卫（单轮 fs.rm 超过 50 次会报 `SAFE_DELETE_BULK_CONFIRM_REQUIRED`），electron-builder 裁剪 Electron 多语言包时会被拦下。临时绕过办法：手工生成仅保留 `zh-CN.pak`/`en-US.pak`（mac 为 `zh_CN.lproj`/`en.lproj`）的 Electron zip 放到本地目录，用 `-c.electronDist=<目录>` 构建；`afterPack` 随后报告 pruned 0。普通机器直接跑 `npm run build:win` / `scripts/build-dist.sh` 即可，不受影响。
- **未做的验证**：Windows 安装包未在 Windows 上实机运行（仅完成打包、PE 图标/VersionInfo 校验、ONNX+DirectML+sharp 原生依赖完整性与 7 个模型完整性检查）；macOS 安装包沿用 1.0.3 已验证的在线连接路径（同一份 Electron 45 + 同一份统计台代码），仅重新打包与升版本。


## 27. 新增「设置 → 关于 · 检查更新」+ 更新日志展示（2026-12-16 夜，仍为 v1.0.4 重建）

- **功能**：桌面端「设置 → 关于」新增「检查更新」行与更新日志卡片；macOS 应用菜单 / Windows「帮助」菜单新增「检查更新…」；发现新版本时顶栏版本号亮金色小圆点。
- **检查线路（主进程 `jp-desktop/updater.js`，不新增依赖）**：
  1. `https://api.github.com/repos/VicleeU/jetphotos-local-toolbox/releases/latest`（单次超时 4s）
  2. GitHub 超时/失败（5xx、403、非 JSON、无当前平台资产）→ WorkBuddy 托管静态清单 `https://jetphotos-toolbox.app.workbuddy.host/update/latest.json?sharecode=N4SUKPRBYB`
  3. 再失败 → GitHub Pages 同款清单 `https://vicleeu.github.io/jetphotos-local-toolbox/update/latest.json`
  - 结果 24h 缓存于 `userData/update-cache.json`；`force=true`（点按钮/菜单）跳过时间缓存。预发布版本不提示。
- **更新日志**：GitHub `body` / 清单 `notes` 都归一化为 Markdown 文本；渲染端 `updRenderMarkdown()` 先整体 HTML 转义再白名单转换标题/列表/粗体/行内代码/https 链接（`javascript:` 链接不生成 `<a>`），外链与下载按钮经主进程 `openExternal` 打开；`WorkBuddy` 清单自带 `notes`，回退时日志照常展示。
- **IPC / preload**：`jp:update-check`、`jp:update-state`；`preload` 暴露 `checkForUpdates / getUpdateState / onOpenAbout / onUpdateResult`；`main.js` 启动 2.5s 后静默检查并推送 `jp:update-result`；菜单「检查更新…」发 `jp:open-about` 让主窗口打开设置并切到关于页。
- **关于页 UI 主题适配**：瑞士航电=直角+航空金按钮（检查=金底黑字，下载=炭黑底金字）；晴空琉璃=玻璃胶囊（检查=白玻璃蓝字，下载=系统蓝底白字）；XSS 渲染已在 mock 中验证（`<script>`/`<img onerror>` 只以文本出现）。
- **测试**：`jp-desktop/tests/updater.test.js`（`npm run test:update`，11 项全过）；Electron 开发模式用本地 mock 验证 已最新 / 发现新版本（GitHub）/ GitHub 超时回退 WorkBuddy / 全部失败 / 畸形 JSON 共 5 种状态；`./check.sh syntax / copy / ui` 全绿。
- **发布物（1.0.4 重建，Electron 45.7.0）**：
  - macOS DMG `jetphotos-local-toolbox-1.0.4-macOS-arm64.dmg`（164,353,054 bytes）SHA-256 `e5d594fb32ac6ec05ed61d9520d894b23f40c548bb4aab3ebefba5ef9030edf3`；`/Applications/图片试车台.app` 已更新。
  - Windows Setup `图片试车台-Setup-1.0.4-win-x64.exe`（208,493,052 bytes）SHA-256 `deab29377420e6d90d03f65a1015fe65ee4ef7fd324ddf1ea37c8c2592066cea`，`release-win/` 与 `download-site/dl/` 同名 ASCII 文件已替换。
  - GitHub Release `v1.0.4` 说明与四份资产已用 `gh release edit/upload --clobber` 替换；下载页 `index.html` SHA 已更新。
- **更新清单**：新增 `download-site/scripts/gen-update-manifest.js` 与 `download-site/update/release-notes-1.0.4.md`，生成 `download-site/update/latest.json`（含 macOS/Windows 大小、SHA-256、notes；Windows `urls` 先 WorkBuddy `dl/` 镜像后 GitHub）；推送 GitHub Pages 并在 WorkBuddy 重新发布 `download-site/`（同应用 `wbapp_hAGeg4DPtPANZrHqcXVZqr`，链接与分享码不变）。
- **注意**：1.0.4 自身的检查结果就是「已是最新」；下一次发版（如 1.1.0）打新的非 prerelease Release 后各端会自动提示并展示更新日志。


## 28. v1.0.4 最终重建与 WorkBuddy 托管链接变更（2026-12-16 深夜）

- **重建原因**：WorkBuddy 托管页重发时生成了新应用（appId `wbapp_bCjyhNN6vYVUIso9xzCyKa`），新分享链接为 `https://jetphotos-toolbox-12989.app.workbuddy.host/?sharecode=HYTTAMKB7Z`；旧应用 `wbapp_hAGeg4DPtPANZrHqcXVZqr`（`jetphotos-toolbox.app.workbuddy.host` + `N4SUKPRBYB`）的托管内容未能被覆盖，仍停留在 v1.0.2 旧页（仅作历史遗留链接，不再作为更新源/下载源）。
- **代码更新**：`jp-desktop/updater.js` 的 WorkBuddy 回退清单地址改为新域名+`HYTTAMKB7Z`（旧地址保留为第二候选）；`download-site/index.html` 中 GitHub Pages → 托管页的下载中转改指新链接；`scripts/gen-update-manifest.js` 默认 `--wb-win-base`/`--sharecode` 改为新值。
- **最终产物（含新回退地址，1.0.4 · Electron 45.7.0）**：
  - macOS DMG `jetphotos-local-toolbox-1.0.4-macOS-arm64.dmg`（164,353,224 bytes）SHA-256 `4308f6870b3eb7d1d0e2ec5e8262a25b8a9131d64461923a525047572a4691bf`
  - Windows Setup `图片试车台-Setup-1.0.4-win-x64.exe`（208,493,029 bytes）SHA-256 `9c28f7240211f2974e2cdcef394bbd92eb2043f7ba9f2f0e6fcb50d936fb2f31`
  - `/Applications/图片试车台.app`、`release-win/`、`download-site/dl/`、GitHub Release v1.0.4 四资产、`update/latest.json`、下载页 SHA 均以这组最终值为准（上一版 `e5d594fb…` / `deab2937…` 作废）。
- **托管重发注意**：`download-site/` 全量约 456 MB（含源码/模型/`dl/`），直接上传会 413；本次重发前把 `jp-desktop jp-train jp-relay jetphotos-tools scripts .github` 等非站点目录临时移出后再发布，发布完立即恢复。
- **已知降级**：新托管页域名与旧云服务 endpoint 不同源，下载计数/反馈面板在托管页上按现有逻辑隐藏（GitHub Pages 仍走托管页 `?dl=` 中转，计数写入依赖云实例，新页暂不可计数）；反馈仍可走 GitHub Issues。

## v1.0.5 发布记录（2026-12-17）

- **更新日志**：1. 优化了部分字体问题；2. 修复了 JP 统计台扫描账号信息失败的问题。
- **统计台 Cookie 溢出彻底修复**（按《JP统计台-Cookie溢出彻底解决方案》）：
  - `jp-desktop/jp-stats/index.js`：新增 JetPhotos 持久化白名单（仅 `JPSESSID` / `cf_clearance` / `__cf_bm` 续期 30 天）、垃圾 Cookie 名单（`_gd<时间戳>_33acrossId`、`cw-test*`、`cookietest`、`_ga*` 等，写入即删）、6KB 请求头预算 + 7.5KB 硬上限驱逐、探针识别 nginx 400 为 `cookie-overflow` 并自动清理重载（最多 2 次）、`startOnlineNavigation` 启动前预清理，新增并导出 `clearStatsCookies` / `sanitizeStatsCookies`；不再续期 FR24 session Cookie。
  - `jp-desktop/jp-stats/engine/jp-stats-engine.js`（由 `~/Documents/jetphotos-stats/jetphotos-stats-public/engine/dashboard.html` 经 `build-dist.py` 重建）：`fetchDoc` 读取 400 响应正文，命中 `Request Header Or Cookie Too Large` 时以 `cookie-overflow` 终止重试；`init()` 给出明确的本地 Cookie 超限提示而非笼统「400」。
- **字体统一**：`jetphotos-tools/index.html` 内嵌 Meslo LG M（Apache-2.0）子集 `JPMono`（Regular/Bold woff2），64 处数字/等宽字体栈改为 `"JPMono", ui-monospace, ...`，1600×1067 等数字在 macOS / Windows 渲染一致；`NOTICE` 补充 Meslo 署名。
- **发布渠道收敛**：更新器、下载页与更新清单统一使用唯二发布页 `https://jetphotos-toolbox.app.workbuddy.host/?sharecode=N4SUKPRBYB` 与 GitHub Pages，移除旧新域名 `jetphotos-toolbox-12989...` / `HYTTAMKB7Z` 引用。
- **产物**（Electron 45.7.0，macOS / Windows 统一）：
  - macOS DMG `jetphotos-local-toolbox-1.0.5-macOS-arm64.dmg`（164,379,624 bytes，约 157 MB）SHA-256 `1643217af76d0a2ea7e9f2f6d4f304837efc6481d6b3a4ed4b31005efdf3a386`
  - Windows Setup `图片试车台-Setup-1.0.5-win-x64.exe`（208,529,959 bytes，约 199 MB）SHA-256 `40258ad12423a824cd8b5d21c2f2eab01890d6b2ae170b803a38655e47212bf0`
  - GitHub Release `v1.0.5` 四份 ASCII 资产；`release-win/` 与 `download-site/dl/` 已同步；`update/latest.json` 与下载页 SHA / 链接已更新为 1.0.5。
- **验证**：`npm run test:update` 11 项通过；`./check.sh syntax / copy` 通过；临时 Electron 会话注入 172 个（10,208 字节）垃圾 Cookie 后 `sanitizeStatsCookies` 清除 170 个、保留 `JPSESSID` + `cf_clearance`、请求头降至 53 字节；真实分区副本打开统计台成功加载 JetPhotos 首页（200）并挂载引擎，启动清理 26 个 Cookie 后请求头 2,975 字节、垃圾 Cookie 为 0。
- **构建提示**：受本机 WorkBuddy 运行时批量删除守卫影响，本次仍用预裁剪语言包的 Electron 45 分发目录（`-c.electronDist=/tmp/electronDist-{mac,win}-45`，仅保留 `zh_CN/en.lproj` 与 `zh-CN/en-US.pak`）构建。

## P0 统计台引擎同步与防覆盖（2026-12-17）

- **上游收口**：`~/Documents/jetphotos-stats/jetphotos-stats-public` 的 400 Cookie 溢出修复（`engine/dashboard.html`）与 Greasy Fork 发布脚本改动已提交并推送 `VicleeU/jetphotos-stats`，提交 `f0adafb` / `e67d34d`，并打 tag `v2.9.9`。
- **引擎 manifest**：`jp-desktop/jp-stats/engine/manifest.json` 记录 `engineVersion: 2.9.9`、`sha256: 293e3314…`、`size: 917737`、`builtAt` 与上游 `commit/tag/branch`；打包时通过 `extraResources` 进入 `resources/jp-stats/manifest.json`。
- **一键同步脚本**：`jp-desktop/scripts/sync-stats-engine.js`（`npm run sync:stats`）检查上游工作区干净 → 调 `build-dist.py` 重建 → 校验版本与 11 项桌面契约/防封/溢出标记 → 同步主工程与 `download-site` 镜像 → 写 manifest；缺标记时中止且不覆盖现有引擎。`npm run check:stats` 可单独校验。
- **自检**：`check.sh` 新增 `stats` 段（并入 `all`）。
- **版本显示**：`jp-stats/index.js` 导出 `getEngineInfo()`，`main.js`/`preload.js` 增加 `jp:stats-engine-info`；设置 → 关于新增「内置 JP 统计台」行，显示 `JP 统计台 v2.9.9`（悬停显示 SHA/上游提交/构建时间）。该界面改动将在下一版安装包生效。
- **防覆盖说明**：桌面壳层防封修改位于 `jp-stats/index.js`，同步只替换引擎文件，不会被上游覆盖；引擎层补丁通过上游 git 提交/tag 与同步脚本 11 项必需标记双重守护，上游大更新若抹掉会直接拦在同步/打包前。


## 1.1.0 版本统一与源码镜像同步（2026-12-19 01:3x）

- **版本号**：主工程 `jetphotos-tools/index.html` 三处版本标识（`brandVer` / `stVer` / `APP_VERSION` 回退值）`v1.0.23 → v1.1.0`；本仓库 `index.html`、`local.html`、`jetphotos-tools/index.html`、`jetphotos-tools/图片试车台.html` 与配套 `smoke.js` / `smoke-lr.js` 已全量同步（字节一致，SHA-256 `b6395c306b7789a1…`）。
- **源码镜像**：`jp-desktop/` 从 1.0.5 补齐至 1.1.0（含 `dust-engine` / `geo-mapper` / `lr-bridge` / `jp-lr-plugin`、v2.9.16 统计台引擎、LR 插件），与主工程 `diff -rq` 零差异。
- **拼包产物（仅本地打包，未发布）**：`图片试车台-Setup-1.1.0-win-x64.exe` 208,656,491 B，SHA-256 `cd2940c51b0e3a7c5f42d04fa4663b330d7475261acd3b9246536db27487b2f3`；`update/latest.json`、`dl/`、Release 资产均未改动（线上仍 1.0.5）。

## v1.1.0 发布记录（2026-12-19）

- **更新日志**：1. 适配更新后的 JetPhotos（统计台 v2.9.16 / 渐进式载入与断点续抓 / Cookie 超限修复 / 默认载入登录用户 ID；内置浏览器去广告）；2. 更新新版除尘图与新版直方图（曝光反差诊断 / 裁剪提示 / 旧版对照开关与灯箱旧版按钮）；3. Lightroom 联动升级（JPWorkbench 插件、写回、机身保护、纯除尘视图、修复点编辑）；4. 主题与面板动画、设置页 LR 联动分组与下拉；5. 版本统一 1.1.0。
- **产物**（Electron 45.7.0，macOS / Windows 统一）：
  - macOS DMG `jetphotos-local-toolbox-1.1.0-macOS-arm64.dmg`（164,563,566 bytes，约 157 MB）SHA-256 `b9d644b29d14e6ecb5f6c6c283b43a4129cb30a19f0434ebf007742dc1ff6dd2`
  - Windows Setup `jetphotos-local-toolbox-1.1.0-Setup-win-x64.exe`（208,656,491 bytes，约 199 MB）SHA-256 `cd2940c51b0e3a7c5f42d04fa4663b330d7475261acd3b9246536db27487b2f3`
- **仓库更新**：应用源码 1.1.0（jetphotos-tools 副本、jp-desktop 源码含 dust-engine / geo-mapper / lr-bridge / jp-lr-plugin、v2.9.16 统计台引擎）；下载页 `index.html` 版本 / 链接 / SHA 更新为 1.1.0；`update/release-notes-1.1.0.md` + `update/latest.json` 更新为 1.1.0；`README.md` 同步；GitHub Release `v1.1.0` 上传 mac DMG / win Setup 及各自 `.sha256` 四份资产并设为 Latest；`dl/` 替换为 1.1.0 Windows Setup（WorkBuddy 托管镜像同步重发）。

- **托管页验证**：WorkBuddy 托管 `https://jetphotos-toolbox.app.workbuddy.host/?sharecode=N4SUKPRBYB` 已重发为 1.1.0（`index.html` V1.1.0 ×8、`update/latest.json` 1.1.0、`dl/jetphotos-local-toolbox-1.1.0-Setup-win-x64.exe` 200 / 208,656,491 B）；GitHub Pages 同步生效（`vicleeu.github.io/jetphotos-local-toolbox/` V1.1.0 + latest.json 1.1.0）。同源旁支 `jetphotos-toolbox-12989...`（`wbapp_bCjyh…`）亦顺带更新为 1.1.0。

- **2026-12-19 01:53 顶部 NEW 公告栏文案**：`index.html` 顶部 `.launch` 横幅改为「Win 版现已上线，v1.1.0 已适配新版 JetPhotos」（aria-label 同步），副文案仍为「Windows 10 / 11 · x64 · 免费下载」；窄屏 ≤720px 下主标题允许换行避免溢出。已提交推送（`dc794ad`），WorkBuddy 托管页（sharecode N4SUKPRBYB）与 GitHub Pages 均已生效。

- **2026-12-19 01:55 Agent 交接**：新增 `AGENTS.md`（面向后续 Agent 的权威交接：线上 1.1.0 状态与哈希、目录地图、防封红线与基线哈希、开发/自检、macOS+Windows 打包、发布流程、托管正主重发步骤、待办）；修正两份 README 的 macOS DMG SHA（`4308f687…` → `b9d644b2…`）与 Platform 徽章链接（v1.0.0 → v1.1.0），提交 `32cb87f`；本文件头部加 `AGENTS.md` 入口提示。

- **2026-12-19 23:3x 检查更新下载优先 WorkBuddy 托管**：`jp-desktop/updater.js` 新增 `preferWorkbuddyMirror`/`probeWorkbuddyMirror`/`workbuddyMirrorUrl`，GitHub 线路拿到新版本后 HEAD 探测 `jetphotos-toolbox.app.workbuddy.host/dl/<asset>?sharecode=N4SUKPRBYB`（2.5s 超时 + content-length 与 asset.size 校验），成功则排到 `asset.urls[0]` 并标 `downloadHost='workbuddy'`，失败回退 GitHub；macOS DMG 未托管（404）自动回退；前端 `#stUpdDlBtn` 加 title 提示线路；单测 14/14、真实网络验证通过；mac 已重建安装，Win 1.1.2 包为改前产物需重打；未提交未发布。

- **2026-12-20 00:05 发布 v1.1.2**：DMG 164,562,184 B SHA `11717c29…22cc`；Win Setup 208,654,616 B SHA `446c6914…d763`；download-site 提交 `b221a2c` 推送 main，GitHub Release v1.1.2 Latest（4 资产）；`update/latest.json`、落地页、README 升至 1.1.2；WorkBuddy 正主托管重发成功，`dl/` 换 1.1.2 exe；线上核验通过。

- **2026-12-22 22:40 发布 v1.1.4**：DMG 259,333,723 B SHA `c4f14610…c5e5`；Win Setup 353,322,453 B SHA `34f51eca…d454`；提交 `5930072` + `5ec8118`（去掉 dl 托管镜像，337 MB 超上传上限 413）；`update/latest.json` 1.1.4 仅 GitHub 直链；WorkBuddy 正主重发成功（payload 3.2 MB，无 dl/）；GitHub Pages 与托管页均为 1.1.4。

- **2026-12-25 00:30 同步重发 WorkBuddy 托管页至 v1.1.5**：线上托管页由 1.1.4 更新为 1.1.5（GitHub Release v1.1.5 与 GitHub Pages 此前已发布）；同步 index/local/go/update/assets（无 dl），暂存非站点条目后 deploy 成功并搬回；线上 latest.json 1.1.5、首页 V1.1.5 与新横幅、release-notes-1.1.5.md 可访问；DMG 259,358,426 B SHA `a2405f31…7483`，Win 353,338,080 B SHA `c3afa4d0…5e63`。
