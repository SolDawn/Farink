# 第三方许可与署名

Farink 的项目许可见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。项目依赖和第三方资产保留各自的许可及署名。

## HarmonyOS Sans

Farink 使用 HarmonyOS Sans 字体。Copyright 2021 Huawei Device Co., Ltd. 字体适用 [HarmonyOS Sans Fonts License Agreement](frontend/src/assets/fonts/LICENSE-HarmonyOS-Sans.txt)。 [华为官方字体资源](https://developer.huawei.com/consumer/cn/doc/design-guides/font-0000001828772001/)

Farink 随软件打包华为官方字体包中 `HarmonyOS Sans/HarmonyOS_Sans_SC/` 下的 1.0 版 TTF，字体与原始许可均按字节保留。许可允许将未修改的字体与软件一起嵌入及再分发，要求在软件中显示字体使用声明并保留版权和许可证。下载与发布时请将字体作为 Farink 的组成部分交付，避免单独打包字体。 [华为官方字体包](https://developer.huawei.com/images/download/general/HarmonyOS-Sans.zip)

| 厂商原文件 | SHA-256 |
| --- | --- |
| `HarmonyOS_Sans_SC_Regular.ttf` | `297b088424be212207df2ce8b98e335468b782aa6b96832af0b8b773d711e2b1` |
| `HarmonyOS_Sans_SC_Medium.ttf` | `6ed1553edccddc48eb27ff25d134a4a715cf54211238d4840b3038576cba1944` |
| `HarmonyOS_Sans_SC_Bold.ttf` | `43a424b85e47fb53a17b3b32026a71801f86f8e022ca6798d186b47d39fa5f01` |
| `LICENSE.txt` | `b2ffec0e6269ee41c3b5fc0345ab37600b46d66ebea6c9c58ff37f517bdfa164` |

原始许可在仓库中命名为 [LICENSE-HarmonyOS-Sans.txt](frontend/src/assets/fonts/LICENSE-HarmonyOS-Sans.txt)。前端构建产物仅随附 Regular 和 Bold，Medium 优先使用系统已安装的字体，未安装时使用 Regular。

## 主要组件

| 组件 | 许可证 |
| --- | --- |
| [React](https://github.com/facebook/react) | MIT |
| [xterm.js](https://github.com/xtermjs/xterm.js) | MIT |
| [Tauri](https://github.com/tauri-apps/tauri) | Apache-2.0 或 MIT |
| [highlight.js](https://github.com/highlightjs/highlight.js) | BSD-3-Clause |
| [GitHub Octicons](https://github.com/primer/octicons/blob/main/icons/mark-github-16.svg) · GitHub 发布页图标 | [MIT](frontend/src/assets/LICENSE-Octicons.txt) |
| [Lucide](https://github.com/lucide-icons/lucide) | ISC，部分图标含 Feather 的 MIT 署名 |
| [russh](https://github.com/warp-tech/russh) | Apache-2.0 |
| [russh-sftp](https://github.com/AspectUnk/russh-sftp) | Apache-2.0 |
| [napi-ohos](https://github.com/ohos-rs/ohos-rs) | MIT |

## 随包完整清单

通过 `npm run tauri:build` 或 `npm run harmonyos:build` 构建时，[许可清单脚本](tools/notices.mjs)读取锁定的前端生产依赖、目标平台的 Cargo 依赖图和第三方资产许可，按原文合并相同条款。部分库只在上游仓库根目录提供许可，补充文本位于 [tools/licenses](tools/licenses/)。生成的许可可在「设置 → 关于 → 许可与署名 → 第三方组件许可」离线查看，Windows Release 同时提供 `THIRD-PARTY-NOTICES.txt`。

更新依赖后请重新核对许可、原始版权和 `NOTICE`，检查清单中缺少许可文件的项目。 [发布指南](docs/release.md)
