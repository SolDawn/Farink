# Farink for HarmonyOS PC

[项目首页](../../README.md) · [构建和运行](#构建和运行) · [验证状态](#验证状态) · [发布指南](../../docs/release.md#harmonyos-pc)

Farink 已上架华为应用市场。在鸿蒙电脑上搜索 **Farink** 即可安装和更新。当前版本和更新日志可在「设置 → 关于」查看。

本工程声明的设备类型为 `2in1`，目标及最低兼容 SDK 为 HarmonyOS `6.0.0(20)`。 [仓库结构](../../README.md#仓库结构)

## 实现方式

1. [EntryAbility.ets](entry/src/main/ets/entryability/EntryAbility.ets) 在鸿蒙窗口中加载 [Index.ets](entry/src/main/ets/pages/Index.ets)。ArkWeb 从 HAP 加载 Vite 生成的 HTML、JS、CSS 和字体。网页桥接限定在包内页面使用的 HTTPS 来源。 [ArkWeb 本地资源加载](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/web-page-loading/)
2. 前端通过 [`platform.ts`](../../frontend/src/lib/platform.ts) 选择鸿蒙桥接。ArkTS 调用 `libfarink_native.so` 导出的 `TerminalService`，处理连接、输入、调整 PTY 和关闭会话。前端通过长轮询分批读取终端输出并交给 xterm.js。
3. Rust 端使用 `russh`，复用桌面版的认证、跳板链、端口转发、PTY、SFTP 传输和监控。首次连接需要确认 SHA256 主机指纹。连接使用应用目录内的 OpenSSH 配置，旧版 JSON 连接可在首页迁移。指纹保存在应用沙箱，记住的密码、私钥口令写入鸿蒙 Asset Store。 [Asset Store Kit](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/asset-store-kit-overview/)

工作区提供终端和隧道视图。在左侧目录右键上传或下载，点击顶部传输图标查看进度和管理队列。文件传输默认使用 Farink 文件目录，授权后也可浏览系统的下载、文档和桌面。配置备份和现有私钥通过系统文件选择器导入。SSH Agent 模式读取运行环境提供的 `SSH_AUTH_SOCK`。 [鸿蒙公共目录权限](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/request-dir-permission/)

## 构建和运行

需要支持 API 20 的 DevEco Studio、HarmonyOS SDK、Node.js 和 Rust。在仓库根目录执行以下命令。非标准安装路径可通过 `DEVECO_STUDIO_HOME` 指定 DevEco Studio 根目录。

```powershell
npm ci
rustup target add aarch64-unknown-linux-ohos
npm run harmonyos:doctor
npm run harmonyos:dev
```

调试构建会编译 ARM64 原生库、生成 ArkWeb 资源和图标，并构建 HAP。使用 DevEco Studio 打开 `apps/harmonyos-desktop/`，配置调试签名后运行 `entry`。若为模拟器另行编译了 x86_64 库，可放到 `native/dist/x86_64/` 后执行 `npm run harmonyos:prepare` 同步。

商店版执行 `npm run harmonyos:build`，输出到 `apps/harmonyos-desktop/build/outputs/default/`。脚本只打包本次编译的 ARM64 库。未配置本地发行签名时会生成未签名 APP，维护者可在 DevEco Studio 的「构建 → 上传产品」中使用云管理证书重签并上传。详见[升级已上架版本](../../docs/release.md#harmonyos-pc)。签名材料和含密码的配置请留在本机，提交前检查差异。

## 验证状态

已在 MateBook Pro 模拟器上验证指纹确认、密码登录、终端输入、SFTP 目录浏览、监控刷新、文件和目录下载、ZIP 上传、SOCKS5 启停、密钥生成、配置备份和重启后使用已保存凭据登录。模拟器使用另行构建的 x86_64 原生库。物理设备运行和外部 SSH Agent 待验证。

后台运行（`ohos.permission.KEEP_BACKGROUND_RUNNING` 与 `backgroundModes`）和剪贴板读取权限（`ohos.permission.READ_PASTEBOARD`）是在模拟器验证之后加入的，尚未在设备上复核；窗口切到后台时 SSH 连接是否保持需要在真机上确认。

### 鸿蒙真机验证步骤

1. 在主页新建连接，填写支持密码认证的 SSH 主机、端口和用户名，点「保存并连接」。
2. 首次连接核对 SHA256 指纹后点击「信任并连接」。终端打开后执行 `printf 'hello\n'`。
3. 执行 `stty size`，改变应用窗口大小后再执行一次，比较返回的行列数。
4. 测试后台传输、拒绝剪贴板权限后粘贴、导出及重新导入备份。检查传输完成后队列状态和后台任务是否正确结束。
5. 点击「断开」，检查是否返回连接列表。也可以先执行 `exit`，检查终端是否显示会话结束。

### Windows 协议集成测试

测试启动仅监听回环地址的 SSH 服务，覆盖指纹确认、密码认证、终端数据与断线重放、PTY 尺寸更新、断开、旧连接迁移和经跳板机使用私钥认证。另有一组测试在真实 SFTP 子系统上走完目录浏览、预览、安全覆盖写入、创建、重命名、改权限、删除和上传下载；一组测试确认卡住的隧道握手不会冻结其他隧道命令；一组测试覆盖密钥生成、列出、导入、删除和配置备份的导入导出。

```powershell
cargo test --locked --manifest-path apps/harmonyos-desktop/native/Cargo.toml
```

工作区与原生宿主的边界见 [项目架构](../../docs/architecture.md)。
