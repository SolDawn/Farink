# 项目架构

Farink 由共享界面、共享 Rust 核心，以及两个桌面壳组成。应用各自编译和打包，npm 依赖和开发命令集中在仓库根目录。

```text
Farink/
├── frontend/
│   ├── src/
│   │   ├── pages/              连接列表、工作区、设置
│   │   ├── components/         终端、目录、文件编辑和传输面板
│   │   ├── lib/                平台桥接、设置、草稿和续传状态
│   │   ├── styles/
│   │   └── assets/
│   └── tests/                  Node.js 前端逻辑测试
├── farink-core/src/           OpenSSH 配置、SSH、PTY、SFTP、转发和监控
├── apps/
│   ├── universal-desktop/
│   │   └── src-tauri/          Tauri 命令、系统集成及 NSIS、DMG 配置
│   └── harmonyos-desktop/
│       ├── AppScope/           应用标识和全局资源
│       ├── entry/              ArkTS、ArkWeb 与窗口集成
│       ├── native/             napi-ohos 桥接和真实 SSH 集成测试
│       └── hvigor/             鸿蒙构建配置
├── docs/                       用户、开发与发布资料
└── tools/                      Tauri 启动和更新清单脚本
```

## 界面到 SSH 的调用链

```text
React / xterm.js → frontend/src/lib/platform.ts
  ├─ Windows / macOS → Tauri IPC  → 桌面 Rust 命令  ┐
  └─ HarmonyOS PC   → ArkWeb     → ArkTS / napi-ohos ├→ farink-core → SSH 服务器
                                                    ┘
```

- **共享界面**维护标签页、分屏、文件编辑、草稿、传输队列和监控展示。Tauri 使用 IPC 通道推送输出和进度，鸿蒙使用宿主桥接分批读取事件。
- **共享核心**处理 SSH 认证、跳板链、PTY、主机指纹、SFTP、端口转发和监控采样。桌面壳持有连接状态，并把结构化错误返回给界面。
- **宿主集成**管理窗口、剪贴板、文件访问、系统凭据和安装包。ArkWeb 从应用包加载构建后的页面，桥接仅用于应用本地页面来源。

## 会话和恢复

一个工作区可以通过同一 SSH 传输连接运行多个终端。终端各有 PTY 通道，目录、传输和监控使用工作区的 SSH 连接。连接丢失后，新 PTY 通过工作区的重连流程打开。

保存远程文件前会核对服务端内容，检测到变化时保留本地草稿供核对。可续传的单文件任务保留工作区与任务编号，继续时会重新核对源文件版本以及临时文件内容。

## 开发入口

- [共享开发和测试](development.md)
- [Windows 与 macOS 宿主](../apps/universal-desktop/README.md)
- [鸿蒙 PC 宿主](../apps/harmonyos-desktop/README.md)
- [配置、凭据和本地数据](privacy.md)
