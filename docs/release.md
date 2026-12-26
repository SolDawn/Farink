# 构建与发布

安装包分别在各平台的受支持工具链中构建。版本号采用 `主版本.次版本.补丁版本`。构建环境和测试命令见 [开发指南](development.md)。

## 安装向导资源

更改产品名或图标后，在 Windows 项目根目录运行 `pwsh -File tools/windows-branding.ps1`，然后检查并提交生成的 NSIS 页眉与侧栏位图。

## 准备版本

1. 将该版本的用户可见变更整理到 [CHANGELOG.md](../CHANGELOG.md)，并在 [应用内更新日志](../frontend/src/lib/releaseNotes.ts) 中增加对应版本。
2. 同步根目录 `package.json` 和 `package-lock.json` 的应用版本。通用桌面端同步 `tauri.conf.json`、`Cargo.toml` 与 `Cargo.lock` 中的 Farink 版本。更改后更新对应锁文件并检查差异。
3. HarmonyOS PC 同步 [AppScope/app.json5](../apps/harmonyos-desktop/AppScope/app.json5) 的 `versionName` 和两份 `oh-package.json5`（工程和 `entry` 模块）的应用版本。将 `versionCode` 提高到超过该应用已发布的最高值。例如从 `1.5.0 (10500)` 升到 `1.5.1 (10501)`。Rust 核心和桥接库有各自的包版本。
4. 更新[中文首页](../README.md)和[英文首页](README.en.md)的版本徽章、更新摘要及日志链接。检查各平台的实际发布状态，确保安装说明指向用户能获取的版本。

## Windows

从装有 MSVC、Windows SDK 和 WebView2 的 Windows 构建机，在仓库根目录运行。 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

```powershell
npm ci
npm run tauri:build -- --bundles nsis -- --locked
```

NSIS `-setup.exe` 位于 `apps/universal-desktop/src-tauri/target/release/bundle/nsis/`。发布前测试全新安装、覆盖安装、带运行中会话的退出、卸载及可选数据清理。当前配置不含 Windows 代码签名，系统可能显示 SmartScreen 提示。Windows 代码签名与 Tauri 更新签名需要分别配置。 [Tauri Windows 签名](https://v2.tauri.app/distribute/sign/windows/)

**本地构建默认接收 Farink 官方更新。** 安装程序内置 GitHub 更新清单地址和验签公钥。接收更新无需私钥，发布签名更新时才需要私钥。如果需要保留自己的修改，请在打包前[关闭官方更新或配置独立渠道](#桌面在线更新)，以免日后升级时被官方版本覆盖。

## macOS

在 Mac 或 macOS 构建机上运行。`tauri.conf.json` 的 `bundle.macOS.minimumSystemVersion` 为 13.3。

```sh
npm ci
npm run tauri:build -- --bundles app,dmg -- --locked
```

维护者可手动运行 [Verify macOS](https://github.com/SolDawn/Farink/actions/workflows/macos.yml)。它会在 Apple Silicon 上构建应用和 DMG，运行桌面集成测试，并挂载镜像核对版本和架构。成功后可从该次运行的 **Artifacts** 下载 `Farink_<版本>_macOS_arm64-unnotarized`，解压后运行 `shasum -a 256 -c SHA256SUMS.txt` 检查文件完整性。

此 DMG **仅供验证**，保留 14 天，在线更新已关闭。它未使用 Apple Developer ID 签名、未经公证，不进入 GitHub Releases 或官方更新清单。正式分发前需要完成签名、公证和真机回归，验证安装、升级和钥匙串访问。若需构建 Apple Silicon 和 Intel 通用包，安装两个 Rust 目标并在 Tauri 参数中添加 `--target universal-apple-darwin`。 [macOS 构建说明](../apps/universal-desktop/README.md#macos) · [Tauri macOS 签名](https://v2.tauri.app/distribute/sign/macos/)

## HarmonyOS PC

鸿蒙 PC 版已在华为应用市场上架。后续版本沿用开发者中心的 **Farink** 应用、包名 `dev.farink.desktop`、发布签名身份和 PC/2in1 设备类型。应用市场负责推送更新，GitHub Release 和 Tauri 更新清单均不包含鸿蒙包。

按[鸿蒙构建指南](../apps/harmonyos-desktop/README.md#构建和运行)配置工具链，完成[版本准备](#准备版本)后在仓库根目录运行。

```powershell
npm ci
npm run harmonyos:doctor
npm run harmonyos:build
```

1. **检查产物。** 在 `apps/harmonyos-desktop/build/outputs/default/` 找到本次生成的 ARM64 Release APP。核对修改时间、包名、版本和构建模式，避免选中上次上传留下的 `re-signed` 文件。
2. **重签并上传。** 使用 DevEco Studio 打开 `apps/harmonyos-desktop/`，选择「构建 → 上传产品」，选中本次的 `harmonyos-desktop-default-unsigned.app`，点击「App发布 → AppGallery Connect（测试并发布）」，按向导用云管理证书重签并上传。完成后在「软件包管理」核对版本和合法性检测结果，无需再次手工上传。若采用本地发行签名，手工上传签名后的 APP。调试 HAP 仅用于开发验证。 [DevEco Studio 上传应用](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/ide-publish-app/)
3. **验证升级。** 用测试渠道从当前商店版覆盖升级，确认连接配置、已记住的凭据、主机指纹和编辑草稿仍可用。复测后台连接、剪贴板、公共目录和文件传输。核对权限、ACL、签名 Profile 与隐私声明，运行上架自检，处理检测结果。
4. **提交审核。** 在华为开发者中心进入「应用管理 → Farink → 分发 → 应用上架 → 版本信息」，打开在架版本，点击「升级」。选择新上传的包，填写更新说明，按需更新截图、隐私信息及审核演示视频。确认发布方式后提交审核。上传成功后仍需完成这一步。 [华为升级版本指南](https://developer.huawei.com/consumer/cn/doc/app/agc-help-maintain-upgrade-0000002236494386/)
5. **验证分发。** 审核通过并按设置发布后，在有旧版的鸿蒙电脑上从应用市场更新，在「设置 → 关于」核对版本和更新日志。

## 桌面在线更新

Windows x64 只从 GitHub Releases 获取官方更新。客户端通过 Tauri Updater 读取固定地址 [latest.json](https://github.com/SolDawn/Farink/releases/latest/download/latest.json)，比较版本并下载对应安装包，校验签名和签名中的版本后提示重启。1.5.1 启动时检查，之后每小时检查，也支持回到窗口时检查和网络故障重试。具体时机见[更新说明](usage.md#软件更新)。Gitee 只同步源码。

### GitHub Releases

#### 首次配置

官方地址和公钥见 [tauri.windows.conf.json](../apps/universal-desktop/src-tauri/tauri.windows.conf.json)。在 GitHub 仓库的 Actions Variables 中设置 `FARINK_UPDATE_PUBLIC_KEY`，内容应与该文件中的 `pubkey` 一致。在 Actions Secrets 中保存 `TAURI_SIGNING_PRIVATE_KEY`，私钥有口令时另设 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。持续更新应沿用已安装客户端信任的密钥。不要将私钥或口令写入仓库。 [Tauri 更新签名](https://v2.tauri.app/plugin/updater/#signing-updates)

#### 发布 Windows x64

1. **启动构建。** 完成[版本准备](#准备版本)，将提交合入 `main`，再推送与版本匹配的 `vX.Y.Z` 标签。也可从 `main` 手动运行 [Windows release](../.github/workflows/release-windows.yml)。仅验证构建时关闭 `create_draft`，从 Actions 下载产物。
2. **核对签名。** 工作流检查版本、运行测试，并设置 `FARINK_OFFICIAL_RELEASE=1`。若签名密钥缺失、在线更新被禁用、更新地址或公钥与官方配置不符，构建将失败。打包后检查 `farink.exe` 中的更新地址和公钥，再用 [verify-update](../tools/verify-update/Cargo.toml) 验证安装包签名和版本。
3. **检查草稿。** 工作流从更新日志提取当前版本说明，生成清单和校验值。核对 Release 草稿中的五个附件，包括 `Farink_X.Y.Z_x64-setup.exe`、对应的 `.exe.sig`、`latest.json`、`SHA256SUMS.txt` 和 `THIRD-PARTY-NOTICES.txt`。清单中的 `windows-x86_64` 应指向同一标签的安装包。
4. **正式发布。** 验收安装包后，在 GitHub 上将草稿发布为稳定版，确认它是 **Latest**。只有完成这一步，客户端才能从[最新发行附件链接](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)读到新的清单。
5. **验证旧版升级。** 在未登录环境下载清单，核对版本、地址和签名，按清单下载安装包并复核校验值。在官方 Windows 1.5.0 上点击「设置 → 关于 → 检查更新」或彻底退出后重启，验证下载、提示、草稿和传输保护、安装及重新启动。没有更新配置的旧版需先手动覆盖安装一次。

### 手动构建和发布

使用仓库的 [Tauri 构建脚本](../tools/tauri.mjs) 时，[更新配置](../tools/updater-config.mjs)会根据目标平台和命令选择默认设置。Windows 发行构建默认接收官方更新。`npm run tauri:dev` 和 macOS 构建默认关闭在线更新。若希望本次 Windows 构建关闭在线更新，可在单独的 PowerShell 窗口中执行以下命令，完成后关闭该窗口。

```powershell
$env:FARINK_UPDATE_DISABLED = "1"
npm run tauri:build -- --bundles nsis -- --locked
```

若自行维护更新渠道，请在未设置 `FARINK_UPDATE_DISABLED=1` 的构建环境中同时指定自己的清单地址和公钥。使用自定义配置打包时，还须提供匹配的签名私钥。官方发布工作流会强制核对官方配置，独立发行时请同步调整工作流。

| 变量 | 用途 |
| --- | --- |
| `FARINK_UPDATE_ENDPOINT` | 用户可访问的 HTTPS 更新清单地址 |
| `FARINK_UPDATE_PUBLIC_KEY` | Tauri 更新签名公钥内容，嵌入应用用于校验 |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri 更新签名私钥，由受保护的构建环境提供 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 签名私钥设置口令时使用 |

发布者可在签名构建完成后运行以下命令，先验证安装包和同目录下的 `.exe.sig`，再生成更新清单。运行验签工具需要环境变量 `FARINK_UPDATE_PUBLIC_KEY`。下例以 Windows x64 为例，请替换版本、安装包路径和下载地址。

```sh
cargo run --quiet --locked --manifest-path tools/verify-update/Cargo.toml -- path/to/Farink_1.5.1_x64-setup.exe 1.5.1
npm run --silent update:manifest -- 1.5.1 windows-x86_64 https://example.com/Farink_1.5.1_x64-setup.exe path/to/Farink_1.5.1_x64-setup.exe.sig > latest.json
```

脚本支持重复传入「平台、更新包 URL、签名路径」三元组。先上传更新包，确认可下载后再以 UTF-8 发布 `latest.json`。用已安装的旧版测试完整升级流程。更新签名和各系统的安装包代码签名分别配置。

## 公开仓库和发布前核对

- 检查当前文件、公开分支、标签、提交历史、截图和安装包中的凭据、内网地址及个人路径。使用当前远端分支构建，避免从旧克隆重新引入清理过的开发日志。若发现仍有效的凭据，先撤销或轮换。
- 从私有仓库转为公开前，检查提交作者邮箱、历史版本中的品牌信息、旧 Release 附件、Issues、PR、Actions 日志和构建产物。确认历史内容适合公开。尤其注意签名配置、调试输出和测试录像中的本机信息。 [GitHub 仓库可见性变更说明](https://docs.github.com/zh/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility)
- 保留未修改的官方字体和随字体发布的许可，核对应用图标和其他素材的分发授权。随源码保留项目 `LICENSE`、`NOTICE` 和第三方许可。随安装包附上该版本实际包含的依赖的许可和署名。 [第三方许可](../THIRD_PARTY_NOTICES.md)
- 跑完开发指南里的项目检查后，按发布平台实际验证新装、升级、退出、卸载和数据处理。对断线重连、传输续传和草稿恢复各跑一轮。
- 核对发行说明和安装包的 SHA-256 校验值。Windows 使用 `Get-FileHash -Algorithm SHA256`，macOS 使用 `shasum -a 256`。发布自动更新时将安装包、签名和清单放在同一发行版中。
- 公开后检查 [Issues](https://github.com/SolDawn/Farink/issues) 和[私密安全报告渠道](../SECURITY.md)。用未登录环境验证克隆和文档图片。发布 Release 后，核对[最新更新清单](https://github.com/SolDawn/Farink/releases/latest/download/latest.json)中的版本、平台和下载地址，再验证匿名下载和旧版升级。
