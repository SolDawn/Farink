# 参与 Farink

欢迎提交问题、文档修订和代码改动。开始前可以查看 [项目结构](docs/architecture.md)、[开发和测试](docs/development.md) 与 [社区行为准则](CODE_OF_CONDUCT.md)。

## 反馈问题

在 [GitHub Issues](https://github.com/SolDawn/Farink/issues) 中先查找是否有相同问题，再使用缺陷模板。请提供应用版本、系统与架构、触发步骤、预期结果和实际结果。日志与截图请用测试主机复现，或先清理凭据、主机地址和私有路径。

涉及安全问题时，请使用 [安全报告渠道](SECURITY.md)。

## 提交改动

1. Fork 仓库，从最新的 `main` 建立分支。
2. 把同一个问题的修复、验证和文档放在一起。界面改动请核对亮色和暗色，桥接协议改动请覆盖受影响的桌面壳。
3. 运行 [对应的测试命令](docs/development.md#验证改动)。无法验证的平台请在 PR 中写清楚。
4. 向 `main` 发起 Pull Request，描述用户可见行为、改动原因和验证结果。截图请使用脱敏或模拟数据。 [Pull Request 模板](.github/PULL_REQUEST_TEMPLATE.md)

共享界面放在 `frontend/`，共享 SSH 能力放在 `farink-core/`，窗口、文件选择器、系统凭据等能力放在对应的桌面壳。尽量保持跨端参数、返回值和错误码一致。

提交的原创改动按项目的 [Apache-2.0 许可证](LICENSE) 授权。引入外部代码、字体或资源时，请同时附上其来源和适用许可。
