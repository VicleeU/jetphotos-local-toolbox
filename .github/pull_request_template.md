## 改动说明

<!-- 这个 PR 解决什么问题？关联 Issue：Fixes #... -->

## 改动范围

- [ ] 核心审图逻辑（`jetphotos-tools/index.html`）
- [ ] 桌面壳 / 上传 / 统计台 / 历史模块（`jp-desktop/`）
- [ ] 原生识别（`jp-desktop/native/`）
- [ ] 中转服务（`jp-relay/`）
- [ ] 文档 / 下载页

## 验证

<!-- 列出实际执行过的检查与结果；涉及官方口径改动的请附回归数据 -->

- [ ] 已同步 `jetphotos-tools/图片试车台.html` 副本
- [ ] `./check.sh syntax` 通过
- [ ] `./check.sh copy` 通过
- [ ] `./check.sh ui` 通过（如适用）
- [ ] `jp-desktop/` 可正常构建/启动（如适用）

## 安全与许可

- [ ] 改动不包含账号、Cookie、Token、个人照片或本机绝对路径
- [ ] 未引入不兼容 AGPL-3.0-only 的第三方代码/素材；如有新增依赖，已在 `NOTICE` 说明
- [ ] 我确认贡献以 AGPL-3.0-only 授权，并拥有提交内容的合法权利
