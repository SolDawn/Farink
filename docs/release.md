# 构建与发布

安装包分别在各平台的受支持工具链中构建。版本号采用 `主版本.次版本.补丁版本`。构建环境和测试命令见 [开发指南](development.md)。

## 安装向导资源

更改产品名或图标后，在 Windows 项目根目录运行 `pwsh -File tools/windows-branding.ps1`，然后检查并提交生成的 NSIS 页眉与侧栏位图。

## 准备版本

1. 将该版本的用户可见变更整理到 [CHANGELOG.md](../CHANGELOG.md)，并在 [应用内更新日志](../frontend/src/lib/releaseNotes.ts) 中增加对应版本。
2. 同步根目录 `package.json` 和 `package-lock.json` 的应用版本。通用桌面端同步 `tauri.conf.json`、`Cargo.toml` 与 `Cargo.lock` 中的 Farink 版本。更改后更新对应锁文件并检查差异。
3. HarmonyOS PC 同步 [AppScope/app.json5](../apps/harmonyos-desktop/AppScope/app.json5) 的 `versionName` 和两份 `oh-package.json5`（工程和 `entry` 模块）的应用版本。将 `versionCode` 提高到超过该应用已发布的最高值。例如从 `1.4.0 (10400)` 升到 `1.4.1 (10401)` 或 `1.5.0 (10500)`。Rust 核心和桥接库有各自的包版本。
4. 更新[中文首页](../README.md)和[英文首页](README.en.md)的版本徽章、更新摘要及日志链接。检查各平台的实际发布状态，确保安装说明指向用户能获取的版本。

## Windows

从装有 MSVC、Windows SDK 和 WebView2 的 Windows 构建机，在仓库根目录运行。 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

```powershell
npm ci
npm run tauri:build -- --bundles nsis -- --locked
```

NSIS `-setup.exe` 位于 `apps/universal-desktop/src-tauri/target/release/bundle/nsis/`。发布前测试全新安装、覆盖安装、带运行中会话的退出、卸载及可选数据清理。当前配置不含 Windows 代码签名，系统可能显示 SmartScreen 提示。Windows 代码签名与 Tauri 更新签名需要分别配置。 [Tauri Windows 签名](https://v2.tauri.app/distribute/sign/windows/)

## macOS

在 Mac 或 macOS 构建机上运行。`tauri.conf.json` 的 `bundle.macOS.minimumSystemVersion` 为 13.3。

```sh
npm ci
npm run tauri:build -- --bundles app,dmg -- --locked
```

同时发布 Apple Silicon 和 Intel 通用包时，安装两个 Rust 目标并在 Tauri 参数中添加 `--target universal-apple-darwin`。当前配置不含签名和公证。直接分发前配置 Developer ID 签名与 Apple 公证，并在真实设备上验证安装、升级和钥匙串访问。 [macOS 构建说明](../apps/universal-desktop/README.md#macos) · [Tauri macOS 签名](https://v2.tauri.app/distribute/sign/macos/)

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

Windows 和 macOS 由 Tauri Updater 检查更新。带更新配置的发行版启动时检查一次，运行期间每四小时再检查。新版会自动下载，校验通过后必须重启安装。旧版记录的跳过版本和关闭更新偏好会被清除。

### GitHub Releases

Windows 和 macOS 安装包通过 GitHub Releases 发布。Gitee 只同步代码。

Windows x64 使用仓库的 **Windows release** 工作流。更新清单固定在当前 GitHub 仓库的 `/releases/latest/download/latest.json`。版本号同步后，从 `main` 手动运行工作流，或对已合入 `main` 的提交推送匹配版本的 `vX.Y.Z` 标签。工作流运行前端测试，将当前版本的更新日志写入清单与草稿说明，上传 NSIS 安装包、更新签名、清单和 `SHA256SUMS.txt`。手动补充其他平台的附件或重新生成多平台清单后，也要更新校验值。只验证构建时，可关闭 `create_draft`，直接下载工作流产物。 [发布工作流](../.github/workflows/release-windows.yml)

首次配置时，在仓库的 Actions Variables 中设置 `FARINK_UPDATE_PUBLIC_KEY`，在 Actions Secrets 中设置 `TAURI_SIGNING_PRIVATE_KEY`，私钥有口令时再设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。持续更新应沿用同一套更新签名密钥。 [Tauri 更新签名](https://v2.tauri.app/plugin/updater/#signing-updates)

验收安装包后发布 Release 草稿。GitHub 仓库公开后，客户端就可以匿名读取已发布的稳定版附件，更新地址无需改变。现有无更新配置的安装版需要手动安装一次带更新配置的版本。从该版本开始，用更高版本验证检查、下载、提示重启、安装和启动。 [GitHub 最新发行附件链接](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)

### 手动构建和发布

默认配置的清单地址和公钥为空，本地普通构建适合手动安装。手动构建带在线更新的安装包时，设置下表变量。

| 变量 | 用途 |
| --- | --- |
| `FARINK_UPDATE_ENDPOINT` | 用户可访问的 HTTPS 更新清单地址 |
| `FARINK_UPDATE_PUBLIC_KEY` | Tauri 更新签名公钥内容，嵌入应用用于校验 |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri 更新签名私钥，由受保护的构建环境提供 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 签名私钥设置口令时使用 |

构建会生成各平台的更新包和 `.sig`，macOS 更新包为 `.app.tar.gz`。先上传更新包，再用当前版本生成的签名生成清单。下例中的版本、域名和文件需要替换成实际发布值。

```sh
npm run --silent update:manifest -- 1.0.0 windows-x86_64 https://example.com/Farink_1.0.0_x64-setup.exe path/to/Farink_1.0.0_x64-setup.exe.sig > latest.json
```

脚本支持重复传入「平台、更新包 URL、签名路径」三元组。以 UTF-8 发布 `latest.json`，再从已安装的旧版测试检查、下载、提示重启、安装和启动。更新签名和各系统的安装包代码签名分别配置。

## 公开仓库和发布前核对

- 检查当前文件、公开分支、标签、提交历史、截图和安装包中的凭据、内网地址及个人路径。使用当前远端分支构建，避免从旧克隆重新引入清理过的开发日志。若发现仍有效的凭据，先撤销或轮换。
- 从私有仓库转为公开前，检查提交作者邮箱、历史版本中的品牌信息、旧 Release 附件、Issues、PR、Actions 日志和构建产物。确认历史内容适合公开。尤其注意签名配置、调试输出和测试录像中的本机信息。 [GitHub 仓库可见性变更说明](https://docs.github.com/zh/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility)
- 保留未修改的官方字体和随字体发布的许可，核对应用图标和其他素材的分发授权。随源码保留项目 `LICENSE`、`NOTICE` 和第三方许可。随安装包附上该版本实际包含的依赖的许可和署名。 [第三方许可](../THIRD_PARTY_NOTICES.md)
- 跑完开发指南里的项目检查后，按发布平台实际验证新装、升级、退出、卸载和数据处理。对断线重连、传输续传和草稿恢复各跑一轮。
- 核对发行说明和安装包的 SHA-256 校验值。Windows 使用 `Get-FileHash -Algorithm SHA256`，macOS 使用 `shasum -a 256`。发布自动更新时将安装包、签名和清单放在同一发行版中。
- 公开后检查 [Issues](https://github.com/SolDawn/Farink/issues) 和[私密安全报告渠道](../SECURITY.md)。用未登录环境验证克隆和文档图片。发布 Release 后，核对[最新更新清单](https://github.com/SolDawn/Farink/releases/latest/download/latest.json)中的版本、平台和下载地址，再验证匿名下载和旧版升级。
