<div align="center">
  <img src="./apps/universal-desktop/src-tauri/icons/128x128.png" alt="" width="80" height="80">
  <h1>Farink</h1>
  <p><strong>一个本地优先的桌面 SSH 客户端，集成终端、SFTP、远程编辑和主机监控。</strong></p>
  <p><strong>鸿蒙 PC 版请直接在华为应用市场下载</strong> · 搜索 <code>Farink</code> 即可安装和更新</p>
  <p>
    <a href="./CHANGELOG.md#200"><img alt="版本 2.0.0" src="https://img.shields.io/badge/version-2.0.0-2563eb?style=flat-square"></a>
    <a href="./LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-16805e?style=flat-square"></a>
    <a href="https://github.com/SolDawn/Farink/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/SolDawn/Farink/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  </p>
  <p>
    <strong>简体中文</strong> · <a href="./docs/README.en.md">English</a>
    &nbsp; | &nbsp;
    <a href="#安装">安装与更新</a> · <a href="#第一次连接">第一次连接</a> · <a href="./docs/usage.md">使用指南</a> · <a href="./CHANGELOG.md">更新日志</a> · <a href="#从源码运行">源码构建</a> · <a href="#参与贡献">参与贡献</a>
  </p>
</div>

![Farink 工作区，左侧是项目文件，中间是彩色训练日志，右侧是 CPU、内存与双卡 GPU 监控](docs/assets/screenshots/01-workspace.png)

用 Farink 连接自己的 SSH 服务器，无需注册 Farink 账号。你可以在同一个窗口里修改远程配置、跟踪日志、观察服务负载。切换主机时，已打开的会话可以继续运行。

> 截图使用模拟数据。首图中，终端里的示例脚本查询另一台昇腾训练节点，右侧面板显示当前 SSH 主机的两张 NVIDIA H100。GPU 面板通过远端的 `nvidia-smi` 采集数据。

## 安装

| 平台 | 安装 | 更新 |
| --- | --- | --- |
| **HarmonyOS PC 6.0+** | 在鸿蒙电脑或二合一设备上打开**华为应用市场**，搜索 **Farink**，点击「安装」。 | 由华为应用市场管理。鸿蒙版不向 GitHub 检查更新。 |
| Windows x64 | [下载 Windows 安装包](https://github.com/SolDawn/Farink/releases/download/v2.0.0/Farink_2.0.0_x64-setup.exe) · [版本与校验值](https://github.com/SolDawn/Farink/releases/tag/v2.0.0) | 从 GitHub Releases 自动下载并校验签名，按提示重启安装。 |
| macOS 13.3+ · Apple Silicon | [DMG · arm64](https://github.com/SolDawn/Farink/releases/download/v2.0.0/Farink_2.0.0_macOS_arm64-unnotarized.dmg) | 手动下载安装，不支持在线更新。 |

**从 Windows 1.5.0 升级**　打开「设置 → 关于 → 检查更新」，或完全退出 Farink 后重新启动。旧版若只有「GitHub 发布页」按钮，请下载上面的安装包，覆盖安装一次。重启前请保存编辑并处理传输任务，重启会断开 SSH 会话和隧道。

**2.0.0 更新**　四窗格与多主机同步操作、多行粘贴预览、远端文本搜索与对比、Docker 与 AI 环境检查、NVIDIA GPU 和昇腾 NPU 多卡监控。[完整更新日志](CHANGELOG.md#200)

**Mac 首次使用**　核对 SHA-256 后将 Farink 拖到「应用程序」。应用使用临时签名，未使用 Developer ID，未经 Apple 公证。若首次打开被拦截，请仅在确认来源可信后前往「系统设置 → 隐私与安全性」选择「仍要打开」。

## 第一次连接

1. 准备一台有权访问的 SSH 主机。在首页选择「新建连接」，填写主机地址、端口（默认 `22`）和用户名。名称留空时自动使用主机地址。
2. 选择密码或私钥，按需填写跳板机。点击「保存并连接」，首次连接时通过可信渠道核对服务器的 SHA256 指纹。
3. 双击左侧文件打开预览。点击终端标签栏的分屏按钮，同时查看文件和命令输出。按 `Ctrl + K`（macOS 为 `⌘ + K`）切换主机、会话或终端。

已有连接配置？Windows 和 macOS 可读取 `~/.ssh/config`，鸿蒙 PC 使用应用沙箱内的配置。跨设备迁移时，在「设置 → 关于 → 配置备份」导出并导入，密码和私钥文件需单独处理。[备份范围](docs/usage.md#配置备份)

在「设置 → 外观」选择简体中文或 English，切换语言无需重连。这里也可以切换明暗主题，调整终端高亮范围、配色与自定义关键词。

## 工作区里的常用操作

| 想要做什么 | 在哪里操作 |
| --- | --- |
| 排查登录失败 | 在连接编辑器中测试连接，按诊断提示检查网络、指纹或凭据，必要时复制脱敏结果。 |
| 保留远程任务 | 在「终端工具」新建 tmux 终端。远端需安装 tmux，同一标签重连时尝试恢复原会话。 |
| 同步项目 | 在传输窗口点「同步文件夹」，选择方向、比较内容、核对待覆盖的文件后加入队列。不会自动删除目标端文件。 |
| 查看多台主机 | 在首页打开「监控总览」。NVIDIA 和昇腾设备分别依赖远端的 `nvidia-smi` 和 `npu-smi`。 |
| 收到任务完成提醒 | 在「设置 → 通用」开启系统通知。长命令提醒需启用命令记录并能识别命令结束。 |

## 功能与截图

| 连接管理 | 终端与远程编辑 |
| --- | --- |
| [![按标签和分组管理主机](docs/assets/screenshots/02-connections.png)](docs/assets/screenshots/02-connections.png) | [![同屏查看源代码和训练日志](docs/assets/screenshots/03-split-view.png)](docs/assets/screenshots/03-split-view.png) |
| 在卡片和列表间切换，按分组、标签、收藏或最近访问查找主机。 | 拆分终端，固定标签，查看语法高亮。编辑文件时可恢复草稿，保存前对比远端变更。 |
| **双栏 SFTP** | **Markdown 预览** |
| [![在本机和远程目录之间选择上传文件](docs/assets/screenshots/04-transfer.png)](docs/assets/screenshots/04-transfer.png) | [![直接阅读服务器上的 Markdown 文档](docs/assets/screenshots/05-markdown.png)](docs/assets/screenshots/05-markdown.png) |
| 对照本机和远程目录上传或下载，管理传输队列。普通单文件支持断点续传，符合条件的目录可核对已完成的文件后继续。 | 在源码和渲染视图之间切换，直接阅读项目文档、表格与代码块。 |
| **主机监控** | **终端配色** |
| [![放大查看上下行网络速率曲线](docs/assets/screenshots/06-monitor.png)](docs/assets/screenshots/06-monitor.png) | [![终端配色和高亮效果实时预览](docs/assets/screenshots/07-appearance.png)](docs/assets/screenshots/07-appearance.png) |
| 查看 CPU、内存、网络、磁盘和 GPU，放大曲线回看采样点，设置阈值告警。 | 五套配色可实时预览。自动补色保留远端原有颜色，复制和搜索使用原文。 |

还有 [SSH 密钥管理](docs/usage.md#ssh-密钥)、[本地与远程端口转发、SOCKS5 代理](docs/usage.md#端口转发)、[命令模板与终端日志](docs/usage.md#终端与工作区) 和 [配置备份](docs/usage.md#配置备份)。

## 数据与隐私

- 选择记住凭据时，密码和私钥口令由 Windows 凭据管理器、macOS 钥匙串或鸿蒙 Asset Store 保存。
- 备份可以迁移连接、常用命令、补全记录和偏好。密码、私钥文件和未保存的草稿需单独管理。分享备份前请检查主机地址、用户名、路径和命令。
- 终端日志仅在手动开启后记录，导出前请检查输出中是否包含敏感信息。
- 终端、文件传输、监控和隧道会连接指定的 SSH 主机。各平台的数据目录和更新请求见[本地数据与网络连接](docs/privacy.md)。

## 从源码运行

准备 Git、Node.js 24 和稳定版 Rust。Windows 需要 MSVC、Windows SDK 和 WebView2，macOS 需要 Xcode 命令行工具。详见[开发环境](docs/development.md#开发环境)。

```sh
git clone https://github.com/SolDawn/Farink.git
cd Farink
npm ci
npm run tauri:dev
```

`npm run dev` 仅启动浏览器界面。SSH 连接、系统凭据和文件访问需要桌面宿主。开发模式默认关闭在线更新。自行打包的 Windows 版本默认接收官方更新，无需私钥。维护独立版本时，请在构建前设置 `FARINK_UPDATE_DISABLED=1` 或[配置自己的更新渠道](docs/release.md#桌面在线更新)。

**测试与构建**

```sh
npm test
npm run build
cargo test --manifest-path farink-core/Cargo.toml --all-features
cargo test --locked --manifest-path apps/universal-desktop/src-tauri/Cargo.toml
```

鸿蒙 PC 使用 DevEco Studio 和 API 20 SDK。安装依赖后按[鸿蒙构建指南](apps/harmonyos-desktop/README.md#构建和运行)配置工具链并运行 `npm run harmonyos:doctor`。安装包、签名和发布流程见[发布指南](docs/release.md)。

## 仓库结构

| 目录 | 主要内容 |
| --- | --- |
| [frontend/](frontend/) | React、TypeScript、xterm.js 共享界面 |
| [farink-core/](farink-core/) | Rust 实现的 SSH、SFTP、端口转发与监控 |
| [apps/universal-desktop/](apps/universal-desktop/) | Windows 和 macOS 的 Tauri 宿主 |
| [apps/harmonyos-desktop/](apps/harmonyos-desktop/) | ArkTS、ArkWeb 和 Rust 原生桥接 |

[架构说明](docs/architecture.md) · [开发与测试](docs/development.md) · [常见问题](docs/usage.md#常见情况)

## 参与贡献

开发和问题跟踪集中在 [GitHub](https://github.com/SolDawn/Farink)。Gitee 仅作源码镜像。鸿蒙 PC 的发布包只通过华为应用市场分发。

欢迎通过 [Issues](https://github.com/SolDawn/Farink/issues) 反馈问题或建议。请附上应用版本、系统、复现步骤，并移除日志和截图中的敏感信息。提交改动前请阅读[贡献指南](CONTRIBUTING.md)和[行为准则](CODE_OF_CONDUCT.md)。涉及漏洞时请按[安全报告流程](SECURITY.md)私下联系维护者。

## 许可证

Farink 的自研代码与原创文档采用 [Apache License 2.0](LICENSE)。版权和署名见 [NOTICE](NOTICE)。字体、图标及其他依赖适用各自的[第三方许可](THIRD_PARTY_NOTICES.md)。
