# 贡献指南 / Contributing

感谢关注「图片试车台 · JetPhotos Local Toolbox」。

## 当前协作模式

本项目采用**维护者主导、主干只读**的协作模式：

1. **Issue 永远欢迎**：bug 报告、兼容性问题、文档纠错、功能建议都请在 [Issues](https://github.com/VicleeU/jetphotos-local-toolbox/issues) 中提出。
2. **PR 请先开 Issue 讨论**：在得到维护者确认前，请避免直接提交大范围改动。
3. **优先接受的 PR**：
   - 明确的 bug 修复（含复现步骤和验证说明）
   - 文档、注释、拼写、安装说明改进
   - 小范围、低风险的兼容性或体验优化
4. **功能类改动**：建议先 fork 维护自己的版本；是否合并进主干由维护者决定。
5. **安全敏感改动**：涉及上传、登录态、Cookie、凭据、外部请求、CDP 或 Electron 权限的 PR，必须单独说明安全影响并经过人工审查。

## 提交前自检

- 修改 `jetphotos-tools/index.html` 后必须同步副本并运行自检：
  ```bash
  cp jetphotos-tools/index.html jetphotos-tools/图片试车台.html
  ./check.sh syntax
  ./check.sh copy
  # 如本机有 Chrome/Chromium，建议再跑：
  ./check.sh ui
  ```
- 修改 `jp-desktop/` 后在 `jp-desktop/` 执行 `npm run build:mac` 验证可打包、可启动。
- 不要提交以下内容：`node_modules/`、`dist/`、DMG、`jp-train/` 的数据集/权重/虚拟环境、任何个人照片、账号、Cookie、Token、代理配置或本机绝对路径。
- 不要加入新的第三方素材，除非同时在 `NOTICE` 中写明来源与许可证，且与 AGPL-3.0-only 兼容。

## 许可证约定

提交 PR 即表示你确认：

- 你对所提交内容拥有著作权或合法授权；
- 你的贡献以 **AGPL-3.0-only** 授权给本项目及所有下游接收者；
- 你的贡献不包含从 JetPhotos 或其他第三方抓取/复制的受版权保护内容（训练用图片请勿提交）。

## Commit / PR 说明建议

- 每项改动尽量聚焦单一主题；
- 说明改动目的、影响范围、验证方式（最好附前后对比或截图）；
- 涉及官方口径参数（直方图截断、几何、缩放/压缩顺序等）的改动，请附多张实拍图的回归数据，避免单样本过拟合；
- 遵循「一切以官方为准、宁可少拟合不要过拟合」的项目原则。

---

## English summary

- Issues are always welcome.
- Please open an issue before sending a PR.
- Bug fixes, docs and small low-risk improvements are preferred; larger features are better kept in forks first.
- Security-sensitive changes (upload, cookies/credentials, network requests, CDP, Electron permissions) require explicit security notes and manual review.
- By contributing, you agree your contribution is licensed under AGPL-3.0-only and you have the right to submit it.
