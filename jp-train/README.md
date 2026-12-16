# jp-train · 训练与数据准备脚本

本目录仅包含模型训练、预标注与数据准备脚本的源码，**不包含任何数据集、训练图片、权重文件或虚拟环境**。

## 脚本概览

| 文件 | 用途 |
|---|---|
| `fetch_jp_samples.py` | 礼貌抓取 JetPhotos 公开已过审样张作辅助参考（遇 403/429/人机挑战立即停止，不做绕过） |
| `fetch_extra_v2.py` / `fetch_extra_v3.py` | 从 Wikimedia Commons 等来源补充可自由使用的飞机图片 |
| `prelabel.py` | 用 YOLO11 检测 + SAM 分割生成初始预标注 |
| `prepare_dataset.py` / `prepare_dataset_v2.py` | 整理、筛选、几何后处理并导出 YOLO-Pose 数据集 |
| `annotator.py` / `annotator_v3.py` | 本地人工精标小工具 |
| `train_pose.py` / `train_pose_v2.py` | 基于 `yolo11n-pose` / `yolo11s-pose` 的机身关键点训练 |

最终用于应用的是经过人工精标与两阶段微调后的 CoreML 模型，位于 `../jp-desktop/native/jp-pose.mlmodelc`；原训练权重与数据集未随仓库分发。

## 路径与依赖

- 脚本默认以本目录为工作根目录，个人照片目录可通过 `~/Pictures/jp-samples` 等位置自行调整。
- 复制 `requirements.txt` 安装依赖：
  ```bash
  python3 -m venv .venv && source .venv/bin/activate
  pip install -r requirements.txt
  ```
- 训练数据格式与标注标准（整机最左/最右点 + 含翼盒的纯机身轮廓最高/最低极值点，剥离起落架与舱盖）见仓库根目录 [`HANDOVER.md`](../HANDOVER.md)。

## 数据与版权提醒

- 请只使用你本人拍摄的图片、获得授权的图片，或明确允许再利用的公开素材；**不要把抓取或他人版权的照片提交到本仓库**。
- `fetch_jp_samples.py` 仅访问公开页面、限速并尊重站点阻断；请遵守目标网站条款，不要用它绕过任何访问控制。
- JetPhotos 公开照片版权归原摄影师所有，仓库不分发这些图片。

## 许可与第三方

- 本目录脚本以 AGPL-3.0-only 授权。
- 脚本依赖 [Ultralytics](https://github.com/ultralytics/ultralytics)（YOLO11，AGPL-3.0）；由此训练出的 `jp-pose.mlmodelc` 同样按 AGPL-3.0 处理，详见仓库根目录 [`NOTICE`](../NOTICE)。
