## 更新内容

1. **修复 Windows 端「启动 Lightroom」找不到程序的问题**：
   - 不再将产品显示名直接交给 `cmd /c start` 执行，新增 7 级全异步 `Lightroom.exe` 解析链路（环境变量 → 已保存配置/会话缓存 → 开始菜单与桌面 `.lnk` 快捷方式原生宽字符解析 → 标准安装目录 → 异步 `reg.exe` 查询 `.lrcat` 文件关联 / App Paths / 按语义版本降序的卸载表 → 异步 PowerShell 运行中进程与 UTF-8 卸载表 → 本地就绪固定盘浅扫描，自动避开离线 NAS 网络映射盘与未就绪读卡器）。
   - Windows 端自动未命中时引导一键弹窗手动选择 `Lightroom.exe` 并持久化记住（绿色版 / 便携版同样适用）；macOS 与 Windows 双端均如实反馈启动错误，不再误报「正在启动」。
2. **AI 主体识别与居中检查精度升级**：
   - 外部 VLM 识别叠加 10×10 坐标参考网格并优化航空主体/核心筒提示词；
   - 「AI 描边+本地精修」与「AI 定位+SAM 抠边」接入裁框局部 `jp-pose`（macOS 原生 `--pose-box` / Windows ONNX `detectPoseOnBox`）智能融合居中四点，带防垂尾拉偏保护；
   - 新增机身核心筒过切三段式检测、VLM 视觉复核修复与 SAM 防咬穿保护（深色涂装面对暗色背景不再咬穿机身）；
   - 居中检查上下左右距离标牌升级为透明底彩色细框样式，视野更清爽。
3. **跨平台 CLI Agent（WorkBuddy CLI / Claude Code / Codex / Antigravity）全面可用化**：
   - 优化 macOS 与 Windows 本机可执行文件探测与模型列表拉取，修复无头调用参数顺序、stdin 挂起与 Windows `.cmd` shim 兼容问题；
   - 默认 CLI 超时提升至 `240s`（最高支持 `600s`），新增内置 `Claude Code` 配置项。
4. 版本统一为 **1.1.5**（macOS Apple Silicon DMG 约 247 MB / Windows x64 Setup 约 337 MB）。
