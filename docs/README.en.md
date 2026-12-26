<div align="center">
  <img src="../apps/universal-desktop/src-tauri/icons/128x128.png" alt="" width="80" height="80">
  <h1>Farink</h1>
  <p><strong>A local-first desktop SSH client with a terminal, SFTP, remote editing and host monitoring.</strong></p>
  <p><strong>Now on Huawei AppGallery for HarmonyOS PC</strong> · Search for <code>Farink</code> on your computer</p>
  <p>
    <a href="../CHANGELOG.md#151"><img alt="Version 1.5.1" src="https://img.shields.io/badge/version-1.5.1-2563eb?style=flat-square"></a>
    <a href="../LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-16805e?style=flat-square"></a>
    <a href="https://github.com/SolDawn/Farink/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/SolDawn/Farink/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  </p>
  <p>
    <a href="../README.md">简体中文</a> · <strong>English</strong>
    &nbsp; | &nbsp;
    <a href="#installation">Install and update</a> · <a href="#first-connection">First connection</a> · <a href="usage.md">User guide</a> · <a href="../CHANGELOG.md">Changelog</a> · <a href="#build-from-source">Build from source</a> · <a href="#contributing">Contributing</a>
  </p>
</div>

![Project tree, a colorized training log and live CPU, memory and GPU charts in Farink](assets/screenshots/01-workspace.png)

Connect to your own SSH server without a Farink account. Edit a remote configuration file, follow a log in a split terminal and watch the load on the server in one window. You can switch hosts while your sessions stay connected.

> These screenshots use simulated data. In the example above, a script in the terminal queries a separate Ascend training node. The sidebar shows two NVIDIA H100 GPUs on the connected SSH host. GPU metrics come from `nvidia-smi` on that host.

## Installation

| Platform | Install | Update |
| --- | --- | --- |
| **HarmonyOS PC 6.0+** | Open **Huawei AppGallery** on a HarmonyOS PC or 2-in-1, search for **Farink** and select **Install**. | AppGallery manages updates. The HarmonyOS app does not check GitHub for updates. |
| Windows x64 | [Download for Windows](https://github.com/SolDawn/Farink/releases/download/v1.5.1/Farink_1.5.1_x64-setup.exe) · [Release and checksums](https://github.com/SolDawn/Farink/releases/tag/v1.5.1) | Farink downloads updates from GitHub Releases and verifies their signatures automatically. Restart to install when prompted. |
| macOS 13.3+ | [Build from source](../apps/universal-desktop/README.md#macos). [Apple Silicon verification DMGs](../apps/universal-desktop/README.md#apple-silicon-构建验证) are available only as GitHub Actions artifacts for 14 days. They lack Developer ID signing and notarization. | Online updates are off by default. Pull the latest source and rebuild. |

**Upgrading from Windows 1.5.0?** Choose **Settings → About → Check for updates**, or quit Farink completely and reopen it. If your older build only links to GitHub Releases, run the installer above once over your existing installation. Save your edits and finish transfers before restarting. Restarting disconnects SSH sessions and tunnels.

**New in 1.5.1** · Windows checks for updates on startup and hourly thereafter. Returning to the window or going back online can trigger a check, with a cooldown to prevent repeated requests. Farink retries checks and downloads after temporary network failures. Check AppGallery for the current HarmonyOS version. [Update guide](usage.md#软件更新) · [Full changelog](../CHANGELOG.md#151)

## First connection

1. For English, open **设置 → 外观 → 界面语言 → English**. You can also change the app theme and terminal colors here.
2. Choose **New connection** and enter a host, port (default `22`) and username for an SSH server you can access. Leave the name blank to use the host address.
3. Choose a password or private key. Add a jump host if needed. Select **Save and connect** and verify the server's SHA256 fingerprint through a trusted channel before accepting it.
4. Double-click a remote file to preview it. Use the split controls in the tab bar to keep a shell in view. Press `Ctrl + K` (`⌘ + K` on macOS) to switch hosts, sessions or terminals.

Windows and macOS can read `~/.ssh/config`. HarmonyOS PC keeps its configuration in the app sandbox. To move connections between devices, use **Settings → About** to export and import a [configuration backup](usage.md#配置备份). Transfer passwords and private key files separately.

## Common tasks

| Task | Where to start |
| --- | --- |
| Diagnose a failed connection | Test the connection in the editor and copy a redacted summary if needed. |
| Keep a task running | Open a new tmux terminal in Terminal tools. With tmux installed remotely, reconnecting the same tab attempts to reattach. |
| Sync project folders | Choose Sync folders in the transfer window. Pick a direction, compare and review replacements. Sync never deletes target-only files. |
| Watch connected hosts | Open Monitor overview on the home screen. NVIDIA and Ascend metrics require `nvidia-smi` and `npu-smi` respectively. |
| Receive completion alerts | Enable system notifications in Settings → General. Command alerts depend on command recording and shell completion events. |

## Features

| Connection manager | Split workspace |
| --- | --- |
| [![Connection cards and an active session](assets/screenshots/02-connections.png)](assets/screenshots/02-connections.png) | [![Source code above a live terminal](assets/screenshots/03-split-view.png)](assets/screenshots/03-split-view.png) |
| Browse cards or a list. Find hosts by group, tag, favorite or recent activity. | Split and pin tabs, read highlighted code, recover drafts and compare remote changes before saving. |
| **Two-pane SFTP** | **Markdown preview** |
| [![Choosing local files to upload](assets/screenshots/04-transfer.png)](assets/screenshots/04-transfer.png) | [![A Markdown document on the remote host](assets/screenshots/05-markdown.png)](assets/screenshots/05-markdown.png) |
| Browse local and remote folders side by side. Manage queued uploads and downloads, and resume eligible single-file and directory transfers. | Switch between source and rendered documentation with tables and code blocks. |
| **Host monitoring** | **Terminal colors** |
| [![Network throughput chart](assets/screenshots/06-monitor.png)](assets/screenshots/06-monitor.png) | [![Live terminal color preview](assets/screenshots/07-appearance.png)](assets/screenshots/07-appearance.png) |
| Track CPU, memory, network, disks and GPUs. Expand a chart to inspect samples and set alert thresholds. | Preview five color schemes. Highlighting preserves remote colors and keeps the original text for copy and search. |

See the [user guide](usage.md) for SSH key management, local and remote forwarding, SOCKS5, saved commands, session recovery and backups. Most supporting documentation is in Simplified Chinese.

## Data and privacy

Terminal recording is opt-in. Review exported logs for sensitive output before sharing.

- Saved passwords and passphrases use Windows Credential Manager, macOS Keychain or HarmonyOS Asset Store.
- Backups include connections, saved commands, completion history and preferences. Manage passwords, private key files and unsaved drafts separately. Review hostnames, paths, usernames and commands before sharing a backup.
- Terminals, transfers, monitoring and tunnels connect to the SSH servers you choose. See [storage and network activity](privacy.md) for platform details and update requests.

## Build from source

Install Git, Node.js 24 and stable Rust. Windows requires MSVC, the Windows SDK and WebView2. On macOS, install the Xcode Command Line Tools. See [development prerequisites](development.md#开发环境).

```sh
git clone https://github.com/SolDawn/Farink.git
cd Farink
npm ci
npm run tauri:dev
```

`npm run dev` starts the web UI alone. SSH connections, native file access and system credentials require a desktop host. Development mode disables updates by default. Self-built Windows installers receive official updates by default without a private key. If you maintain a fork, set `FARINK_UPDATE_DISABLED=1` at build time or [configure your own channel](release.md#桌面在线更新).

**Tests and builds**

```sh
npm test
npm run build
cargo test --manifest-path farink-core/Cargo.toml --all-features
cargo test --locked --manifest-path apps/universal-desktop/src-tauri/Cargo.toml
```

For HarmonyOS PC, install DevEco Studio and the API 20 SDK. Follow the [HarmonyOS build guide](../apps/harmonyos-desktop/README.md#构建和运行) and run `npm run harmonyos:doctor`. See the [release guide](release.md) for packaging and signing.

## Repository layout

| Directory | Purpose |
| --- | --- |
| [frontend/](../frontend/) | Shared UI built with React, TypeScript and xterm.js |
| [farink-core/](../farink-core/) | SSH, SFTP, forwarding and monitoring in Rust |
| [apps/universal-desktop/](../apps/universal-desktop/) | Tauri host for Windows and macOS |
| [apps/harmonyos-desktop/](../apps/harmonyos-desktop/) | ArkTS host, ArkWeb and native Rust bridge |

[Architecture](architecture.md) · [Development and testing](development.md) · [Troubleshooting](usage.md#常见情况)

## Contributing

Development and issue tracking take place on [GitHub](https://github.com/SolDawn/Farink). Gitee mirrors the source code. HarmonyOS PC releases are distributed exclusively through Huawei AppGallery.

[Open an issue](https://github.com/SolDawn/Farink/issues) with your app version, operating system and steps to reproduce the problem. Remove identifying information from logs and screenshots. Read the [contributing guide](../CONTRIBUTING.md) and [code of conduct](../CODE_OF_CONDUCT.md) before submitting a change. Report vulnerabilities privately through the [security policy](../SECURITY.md).

## License

Farink's original code and documentation are licensed under the [Apache License 2.0](../LICENSE). See [NOTICE](../NOTICE) and [third-party notices](../THIRD_PARTY_NOTICES.md) for attribution and separate terms covering fonts, icons and other dependencies.
