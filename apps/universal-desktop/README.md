# Farink 通用桌面端

[项目首页](../../README.md) · [Windows](#windows) · [macOS](#macos) · [签名与更新](../../docs/release.md#桌面在线更新)

该工程使用 Tauri 托管共享 React 界面。入口命令在仓库根目录，Rust 命令、系统集成、权限和安装包配置位于 [src-tauri/](src-tauri)。

Windows 安装包默认使用 Farink 官方更新源。开发模式和下方的 macOS 验证构建默认关闭在线更新。启用更新后，应用会自动检查并下载更新，也可在「设置 → 关于」手动重试。更新校验通过后需重启安装。自行分发前请阅读[发布指南](../../docs/release.md)。

## Windows

安装 Visual Studio C++ Build Tools、Windows SDK、WebView2 和 Rust MSVC 工具链。 [Tauri 开发环境](https://v2.tauri.app/start/prerequisites/)

```powershell
npm ci
npm run tauri:dev
npm run tauri:build -- --bundles nsis -- --locked
```

x64 的简体中文安装包在 `apps/universal-desktop/src-tauri/target/release/bundle/nsis/`。Windows 保存的密码和私钥口令使用系统凭据管理器。卸载可选择清理应用设置、缓存和主机指纹。共用的 `~/.ssh`、系统凭据及手动备份独立管理。

## macOS

最低部署目标为 13.3。请在安装 Xcode 命令行工具的 Mac 或 macOS 构建机运行。已提供 macOS 配置，真机回归和签名安装包仍待验证。 [Tauri 开发环境](https://v2.tauri.app/start/prerequisites/) · [DMG 构建](https://v2.tauri.app/distribute/dmg/)

```sh
npm ci
npm run tauri:dev
npm run tauri:build -- --bundles dmg -- --locked
```

本机架构的镜像位于 `apps/universal-desktop/src-tauri/target/release/bundle/dmg/`。在同一包中支持 Apple Silicon 和 Intel 时，先安装 `aarch64-apple-darwin` 与 `x86_64-apple-darwin` Rust 目标，再加 `--target universal-apple-darwin`，产物在相应目标目录的 `release/bundle/` 下。

macOS 使用系统钥匙串保存选择记住的凭据。相关数据位置见 [本地数据](../../docs/privacy.md)。签名、公证和自动更新见 [发布指南](../../docs/release.md)。

### Apple Silicon 构建验证

维护者可在 [Verify macOS 工作流](../../.github/workflows/macos.yml)中手动运行构建。工作流会测试桌面集成，检查应用版本和架构，并只读挂载 DMG 核对其中的应用。成功后可在该次 GitHub Actions 运行的 **Artifacts** 中下载 `Farink_<版本>_macOS_arm64-unnotarized`，保留 14 天。

**此镜像使用临时签名。** 它未使用 Apple Developer ID 签名，未经 Apple 公证，已关闭在线更新。工作流仅生成构建产物，维护者核对同一标签后可将 DMG 手动附加到 GitHub Release。压缩包内附源码提交号、项目许可和第三方组件声明。解压后在该目录中运行以下命令校验文件完整性。

```sh
shasum -a 256 -c SHA256SUMS.txt
```
