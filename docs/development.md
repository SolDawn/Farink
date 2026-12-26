# 开发和测试

推荐使用 Node.js 24、Git 和当前稳定版 Rust。Tauri 工程的 Rust 最低版本在 [Cargo.toml](../apps/universal-desktop/src-tauri/Cargo.toml) 中声明，锁定依赖可能要求更新的编译器。各平台的系统依赖见下文。

## 开发环境

| 平台 | 依赖和入口 |
| --- | --- |
| Windows | Visual Studio C++ Build Tools、Windows SDK、WebView2、Rust MSVC 工具链。使用 [Tauri 桌面工程](../apps/universal-desktop/README.md#windows)。 |
| macOS | Xcode 命令行工具和 Rust。使用 [Tauri 桌面工程](../apps/universal-desktop/README.md#macos)。 |
| HarmonyOS PC | 支持 API 20 的 DevEco Studio、SDK 和 Rust ARM64 OHOS 目标。使用 [鸿蒙桌面工程](../apps/harmonyos-desktop/README.md#构建和运行)。 |

详细系统依赖见官方文档。 [Tauri 开发环境](https://v2.tauri.app/start/prerequisites/)

## 拉取和启动

```sh
git clone https://github.com/SolDawn/Farink.git
cd Farink
npm ci
npm run tauri:dev
```

`npm run dev` 只启动 Vite，可预览共享界面。使用 SSH、系统文件选择器或凭据管理需要真正的桌面宿主。Tauri 开发版使用 `127.0.0.1:1420`，启动失败时可先确认该端口的占用者。

## 验证改动

从仓库根目录执行。根据改动范围运行对应命令。

| 范围 | 命令 |
| --- | --- |
| 前端逻辑和界面交互（完整测试） | `npm test` |
| 仅运行界面交互测试（Vitest、jsdom） | `npm run test:ui` |
| 前端类型检查和 Web 构建 | `npm run build` |
| 共享 Rust 核心 | `cargo test --manifest-path farink-core/Cargo.toml --all-features` |
| Windows 或 macOS 桌面壳 | `cargo test --locked --manifest-path apps/universal-desktop/src-tauri/Cargo.toml` |
| 鸿蒙环境检查、调试构建与商店构建 | `npm run harmonyos:doctor`、`npm run harmonyos:dev`、`npm run harmonyos:build` |
| 鸿蒙 Web 资源构建 | `npm run harmonyos:build-web` |
| 鸿蒙 Rust 桥接及 SSH 回环 | `cargo test --locked --manifest-path apps/harmonyos-desktop/native/Cargo.toml` |

SSH 回环测试会在本机临时端口启动测试服务。运行真实工作区验证时使用自己的测试主机。修改共享 IPC 时同步检查两个宿主的请求字段和结构化错误。

## 构建产物

`frontend/dist/` 是通用桌面端嵌入的页面。鸿蒙 Web 产物在 `apps/harmonyos-desktop/dist/`，由 `npm run harmonyos:prepare` 同步到 ArkWeb 的包内资源目录。原生应用和桌面安装包分别由各自的工具链构建。

项目的发布版本、签名和文件校验步骤见 [发布指南](release.md)。
