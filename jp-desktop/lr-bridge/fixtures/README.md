# lr-bridge fixtures · M0 Golden Schema Fixture

`lr-retouch-golden.json` 是从**真实 Lightroom Classic 15.1** 采集到的
`getDevelopSettings().RetouchAreas` 样本（2026-12-17，Nikon NEF 8256×5504，含 1 个手点圆形
Heal + 1 个手拖画笔 Heal）。它是通道 1（catalog 直写）字段结构与坐标语义的基准。

## 真实结构（LrC 15.1）

**圆形 Heal（`Mask/Ellipse`）**

```json
{
  "HealVersion": 2, "Method": "gaussian", "SpotType": "heal",
  "SourceState": "sourceAutoComputed", "SourceX": 0.813251, "OffsetY": 0.086157,
  "Feather": 0.565401, "Opacity": 1, "Seed": 2,
  "centerX": 0.758624, "centerY": 0.058722, "radius": 0.017371,
  "sourceX": 0.813251, "sourceY": 0.086157, "spotType": "heal", "sourceState": "…",
  "Masks": [{
    "What": "Mask/Ellipse", "MaskValue": 1, "MaskBlendMode": 0,
    "MaskInverted": false, "MaskActive": true,
    "X": 0.758624, "Y": 0.058722, "SizeX": 0.017371, "SizeY": 0.017371,
    "CenterValue": 1, "PerimeterValue": 0, "Alpha": 0,
    "MaskID": "A12F4E1D-DBCF-4843-8DCE-8B70A84C01F3",
    "MaskSyncID": "7EBF67E66B0B41DEA494701AA0579BD6"
  }]
}
```

**画笔 Heal（`Mask/Paint`）**

```json
{
  "HealVersion": 2, "Method": "gaussian", "SpotType": "heal",
  "SourceX": 0.240656, "OffsetY": 0.214889, "Feather": 0.565401, "Opacity": 1,
  "Masks": [{
    "What": "Mask/Paint", "MaskValue": 1, "MaskBlendMode": 0,
    "MaskInverted": false, "MaskActive": true, "Flow": 1, "CenterWeight": 1,
    "Radius": 0.011689,
    "Dabs": ["r 0.011626", "d 0.197536 0.214889", "r 0.011624", "d 0.199866 0.214827", "…"],
    "MaskID": "…", "MaskSyncID": "…"
  }]
}
```

关键结论：

- 位置 `X/Y`、`centerX/centerY`、`SourceX/OffsetY` 的 X 是宽度的 0–1 比例，Y 是高度的 0–1 比例；
- 尺寸 `SizeX/SizeY/radius/Radius` 都是**宽度分数**（`SizeX == SizeY` 即正圆，无需乘除宽高比）；
- `OffsetY` 名义上是"偏移"，实际存的是**源的绝对 Y 坐标**（与 `SourceX` 成对）；
- 画笔 `Dabs` 是 `"r <半径>"` 与 `"d <x> <y>"` 交替的字符串数组（2×N 项）；
- 旧版 `Top/Left/Bottom/Right` 椭圆结构在 15.1 中已不再使用（`RetouchWriter` 仍保留兼容分支）。

## 采集流程（复现用）

1. 在修改照片模块打开一张 RAW（建议非 DNG），保留一些调色；
2. 按 `Q` 选「修复（Heal）」，天空区单击一个圆点；再按住鼠标拖一小段画笔笔触；
3. 可选：按 ⌘S（保存元数据）生成旁车 `DSC_xxxx.xmp`，探针会同时归档 `.golden.xmp`；
4. `图库 ▸ 增效工具额外信息（英文 Library ▸ Plug-in Extras）▸ 图片试车台 · 探针采集 Golden Fixture`；
5. 探针写入桌面归档 `JP-AutoDust-Probe/<时间戳>.golden.json`，并自动覆盖生效文件
   `~/.jp-toolbox/lr-retouch-golden.json`（旧文件备份 `.jpbak`）；
6. 把归档 JSON 复制为本文件所在目录的 `lr-retouch-golden.json` 入库。

## 采集 JSON 的顶层形状

```json
{
  "lrVersion": "15.1",
  "capturedAt": "2026-12-17T10:51:04Z",
  "photo": { "photoId": "531970", "rawPath": "…/DSC_5168.NEF", "fileName": "DSC_5168.NEF", "xmpCopied": false },
  "retouchAreaCount": 2,
  "detectedFields": { "areaKeys": ["Masks", "SpotType", "…"], "maskKeys": ["What", "X", "Y", "SizeX", "SizeY", "…"] },
  "diagnostics": [
    { "index": 1, "maskWhat": "Mask/Ellipse", "spotType": "heal", "hasUUID": false, "dabType": "nil" },
    { "index": 2, "maskWhat": "Mask/Paint", "spotType": "heal", "hasUUID": false, "dabType": "table", "dabCount": 14 }
  ],
  "sampleSettings": { "RetouchAreas": [ … ] },
  "notes": "…"
}
```

## 兼容字段

- `RetouchWriter.lua` 会优先深拷贝 fixture 里同形状的原型节点（保留本机所有字段），
  只替换几何/源/ID；缺少 fixture 时按上述 LR 15.1 结构从零构造。
- `xmp-patcher.js` 默认模板已按上述结构重写；fixture 若带 `itemTemplate` /
  `ellipseMaskTemplate` / `paintMaskTemplate` 可覆盖模板。

**在通道 2 取得 `.golden.xmp` 真实样本前，通道 1（catalog 直写）为主路径；通道 2（XMP）按实验性处理。**
