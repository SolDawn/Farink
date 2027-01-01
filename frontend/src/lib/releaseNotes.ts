type ReleaseText = { summary?: string; changes: string[] };
type ReleaseEntry = ReleaseText & { version: string; english?: ReleaseText };

const release200: ReleaseEntry = {
  "version": "2.0.0",
  "summary": "从 1.5.1 升级：多主机工作区、终端输入保护和多卡监控。",
  "changes": [
    "工作区可保存并恢复主机列表，放大分屏，或同时查看最多四个终端或四台主机。Alt + 1–4 切换同一主机的窗格。平铺时可核对目标和单行命令后同步发送到可见的空闲终端。",
    "终端和文件底栏统一使用鸿蒙字体，字号分别记忆。点击目录定位文件树，点击文件路径复制。终端显示延迟、尺寸和日志状态，支持按主机设置配色、光标、间距和快捷键。",
    "标签显示运行、退出和未读状态。开启命令记录后，新建 Bash 4.4+ 或 Zsh 终端可查看目录、Git 分支、耗时和退出码，跳到输出、展开、复制、收藏或确认后重跑命令。tmux 不注入记录脚本。",
    "多行粘贴先预览，默认去掉末尾换行，可移除提示符。支持模糊搜索历史、查看补全来源、拖入远程路径、正则和全词搜索、错误筛选、暂停跟随和查看新增行数。",
    "输入按会话顺序发送。写入失败时暂停并提示，丢弃未发送的按键，不自动重发。恢复网络后唤醒待重试的终端和监控订阅。恢复传输时跳过目标信息损坏的记录。",
    "在远端目录按内容查找文本，区分大小写，同一文件系统内单文件上限 2 MB。可比较两份已保存的 UTF-8 文本，每份最多 512 KB。分段读取及保存期间禁用重复保存。",
    "NVIDIA GPU 和昇腾 NPU 可逐卡折叠，查看利用率、显存汇总、温度、功耗和趋势，按卡或关键词筛选进程。支持温度与内存告警，统计会标明有效卡数，异常容量不计入总量。监控设置只排列已选卡片。",
    "运维视图集中查看系统、Docker、进程、日志和 AI 环境。容器启停、重启和结束进程需确认。数据取决于远端工具及账号权限。",
    "鸿蒙 PC 记忆窗口位置和大小，可关闭窗口后收起到后台。状态栏提供连接、传输和设置入口，点击通知可定位传输队列或活动会话的监控总览。"
  ],
  "english": {
    "summary": "Since 1.5.1: multi-host workspaces, terminal input safeguards and accelerator monitoring.",
    "changes": [
      "Save and reopen host groups, maximize panes and tile up to four terminals or hosts. Switch local panes with Alt + 1–4 and review one-line commands before sending to visible idle terminals.",
      "Terminal and file status bars share HarmonyOS Sans and independent text sizes. Locate the current directory or copy a file path. See latency, dimensions and recording status, and customize colors, cursor, spacing and shortcuts per host.",
      "Tabs show activity, results and unread output. Enable command recording in a new Bash 4.4+ or Zsh session to see the directory, Git branch, duration and exit code. Jump to output, expand it, copy, save and confirm reruns. The hook is disabled for tmux.",
      "Review multiline pastes, trim trailing newlines by default and optionally remove prompts. Search history, inspect suggestion sources, drop remote paths, search by regex or whole words, find errors and pause scrolling with a new-line count.",
      "Input is ordered per session. A failed write pauses input, warns you and drops queued keys without replay. Reconnection and monitoring retries wake when the network returns. Transfer recovery skips malformed target metadata.",
      "Search case-sensitive text on the same remote filesystem in files up to 2 MB. Compare two saved UTF-8 files up to 512 KB each. Save controls stay disabled during segmented reads and writes.",
      "Collapse NVIDIA GPUs and Ascend NPUs individually, see utilization, memory, temperature, power and trends, filter processes by device or keyword and set alerts. Totals identify partial readings and exclude invalid capacities. Reorder selected cards only.",
      "Inspect system details, Docker, processes, logs and AI environments in Operations. Container actions and process termination require confirmation. Availability depends on remote tools and permissions.",
      "HarmonyOS PC remembers window geometry and can minimize on close. Open connections, transfers and settings from the status bar. Notifications link to transfers or monitoring for active sessions."
    ]
  }
};

export const HARMONY_RELEASE_NOTES: ReleaseEntry[] = [
  release200,
  {
    version: "1.5.2",
    summary: "改进鸿蒙窗口、通知和监控设置。",
    changes: [
      "NVIDIA GPU 和昇腾 NPU 支持多卡折叠、显存汇总和按卡查看进程。",
      "记住窗口位置和大小。可在通用设置中开启关闭窗口时收起到后台。",
      "从状态栏打开连接列表、传输队列和设置。点击传输通知可查看队列。",
      "监控排序只显示已选卡片。恢复联网后及时重试等待中的终端连接。"
    ],
    english: {
      summary: "Improved HarmonyOS windows, notifications and monitoring.",
      changes: [
        "Collapse NVIDIA GPUs and Ascend NPUs, review memory totals and filter processes by device.",
        "Remember window placement and optionally minimize on close in General settings.",
        "Open connections, transfers or settings from the status bar. Select a transfer notification to view the queue.",
        "Reorder only selected cards. Pending terminal retries wake when the network returns."
      ]
    }
  },
  {
    version: "1.5.1",
    summary: "改进 SSH 连接测试和文件传输提示。",
    changes: [
      "测试直连时，如果服务器拒绝了登录凭据，会提示检查用户名和凭据。",
      "传输提示会说明哪些任务可以续传，哪些需要重新开始。",
      "请通过华为应用市场检查和安装更新。"
    ],
    english: {
      summary: "Clearer SSH connection tests and file transfer messages.",
      changes: [
        "When a direct connection test fails authentication, Farink prompts you to check your username and credentials.",
        "Transfer messages explain which tasks can resume and which need to restart.",
        "Check for and install updates through Huawei AppGallery."
      ]
    }
  }
];

export const RELEASE_NOTES: ReleaseEntry[] = [
  release200,
  {
    version: "1.9.0",
    summary: "更清晰的终端状态和多主机工作区。",
    changes: ["为每台主机设置终端外观和快捷键，搜索历史与错误。","预览多行粘贴，在命令记录中展开输出和收藏命令。","同时查看最多四个终端或主机。"],
    english: {
      summary: "Terminal status and multi-host workspaces.",
      changes: ["Customize terminal appearance and shortcuts per host and search history or errors.","Review multiline pastes and expand command output or save snippets.","View up to four terminals or hosts at once."]
    }
  },
  {
    version: "1.8.0",
    summary: "集中管理服务器、工作区和监控。",
    changes: [
      "按主机记住折叠状态，支持 GPU 和 NPU 汇总、进程搜索、温度和内存告警。",
      "保存并恢复主机列表，放大分屏窗格，核对后向多台主机同步发送命令。",
      "搜索远程文件内容，对比两份已保存的文本。",
      "运维视图新增系统概览、Docker、进程、日志和 AI 环境。"
    ],
    english: {
      summary: "Manage servers, workspaces and monitoring in one place.",
      changes: [
        "Remember collapsed cards by host. Review accelerator totals, search processes and configure temperature and memory alerts.",
        "Restore host groups, maximize panes and review commands before sending to multiple hosts.",
        "Search remote file contents and compare saved text files.",
        "Explore system details, Docker, processes, logs and AI environments in Operations."
      ]
    }
  },
  {
    version: "1.5.2",
    summary: "改进监控排序和连接恢复。",
    changes: ["NVIDIA GPU 和昇腾 NPU 支持多卡折叠、显存汇总和按卡查看进程。", "仅排列已选监控卡片。", "恢复联网后及时重试等待中的终端连接。"],
    english: {
      summary: "Improved monitoring and reconnection.",
      changes: ["Collapse NVIDIA GPUs and Ascend NPUs, review memory totals and filter processes by device.", "Reorder only selected cards.", "Pending terminal retries wake when the network returns."]
    }
  },
  {
    version: "1.5.1",
    english: {
      summary: "More reliable Windows updates from GitHub Releases.",
      changes: [
        "Check at startup, hourly and when returning to the window or getting back online. Repeated focus changes are throttled.",
        "Retry temporary network failures after 30 seconds, 2 minutes and 10 minutes. You can also check manually in Settings → About.",
        "Windows builds include the update URL and verification key by default. Restart when prompted after the download is verified.",
        "HarmonyOS PC updates continue to be managed by Huawei AppGallery."
      ]
    },
    summary: "改进 Windows 在线更新和网络中断后的恢复。",
    changes: [
      "启动及每小时自动检查更新，切回窗口或恢复联网时也会检查，避免短时间内重复请求。",
      "遇到临时网络故障，依次在 30 秒、2 分钟和 10 分钟后重试。也可以在「设置 → 关于」手动检查。",
      "Windows 默认内置 GitHub 更新地址和验签公钥。下载完成并通过校验后会提示重启。",
      "鸿蒙 PC 继续通过华为应用市场更新。"
    ]
  },
  {
    version: "1.5.0",
    english: {
      summary: "Compare folders, reconnect to tmux and monitor multiple connected hosts in one view.",
      changes: [
        "Leave a new connection's name blank to use its host. Test a connection and copy a redacted diagnostic summary.",
        "Open a tmux terminal to reattach from the same tab after reconnecting. Record terminal output on demand. Group commands and preview parameterized templates.",
        "Retry regular folder transfers and compare folders before syncing selected items in one direction. ZIP transfers restart from the beginning.",
        "If a remote save fails, export your draft locally or save a new remote copy.",
        "View connected hosts on the home screen and monitor Ascend NPUs. Enable optional system notifications in Settings → General.",
        "HarmonyOS PC refreshes monitor data and connection status on resume. Paste manually when clipboard access is denied."
      ]
    },
    summary: "新增文件夹同步、tmux 会话恢复和多主机监控总览。",
    changes: [
      "新建连接可留空名称，自动使用主机地址。测试连接后可复制脱敏诊断结果。",
      "在终端工具中新开 tmux 会话，同一标签重连时尝试恢复。可按需记录并导出输出。常用命令支持分组和参数预览。",
      "普通目录传输支持中断后重试。同步前可比较两个目录，选择要上传或下载的项目。ZIP 任务仍从头开始。",
      "远程保存失败时，可将草稿导出到本机或另存为新的远程副本。",
      "首页可查看已连接主机的监控总览，新增昇腾 NPU 监控。可在「设置 → 通用」开启系统通知。",
      "鸿蒙 PC 改进回到前台时的监控和连接状态恢复。拒绝剪贴板权限后可手动粘贴。"
    ]
  },
  {
    version: "1.4.0",
    english: {
      summary: "Switch between Simplified Chinese and English without closing terminals or reconnecting SSH sessions.",
      changes: [
        "Choose a language in Settings → Appearance. The default is Simplified Chinese. Configuration backups include your language preference.",
        "Press Ctrl + F (⌘ + F on macOS) in Settings to find options and actions. Use the arrow keys and Enter to jump to a result. Buttons now share a consistent layout.",
        "The workspace shows the host address once and keeps nonstandard ports visible. The monitor timestamp now sits beside the heading.",
        "Desktop apps with online updates enabled download updates automatically. After verification, resolve drafts and transfers, then restart to install. Updates can no longer be skipped or disabled.",
        "AppGallery manages updates on HarmonyOS PC. Fixed stalled transfer status after returning to the app, incomplete backup writes and failed retries after authentication errors."
      ]
    },
    summary: "新增简体中文和英文界面。切换语言时，已打开的终端和 SSH 会话保持不变。",
    changes: [
      "在「设置 → 外观」选择语言。默认使用简体中文，语言偏好随配置一起备份和恢复。",
      "设置搜索框移至顶部中央。按 Ctrl + F（macOS 上为 ⌘ + F）搜索设置和操作，用方向键选择，回车定位。统一按钮样式和右侧对齐。",
      "工作区标题不再重复显示主机地址，保留非默认端口。监控时间移到标题旁，采样范围选择器改用直角样式。",
      "启用在线更新的桌面应用会自动检查并下载更新。校验完成后需重启安装，不再提供跳过版本或关闭检查的选项。更新前可先处理草稿和传输任务。",
      "鸿蒙 PC 版由华为应用市场管理更新。修复切回前台后传输状态未恢复、配置备份写入不完整和认证失败后无法重试的问题。"
    ]
  },
  {
    version: "1.3.0",
    english: {
      summary: "Rich terminal highlighting is now on by default. Choose a theme and customize keywords in Settings → Appearance.",
      changes: [
        "Rich highlighting distinguishes commands, arguments, paths, addresses, timestamps, durations and settings. Focused highlighting emphasizes log levels, errors, states and HTTP status codes.",
        "Preview Farink, Dracula, One Dark, Tokyo Night and Nord. Turning highlighting off preserves remote colors. Turn it back on to restore your choices.",
        "Toggle input highlighting independently and assign colors to up to 16 case-insensitive keywords. Your preferences are included in configuration backups.",
        "Search and copy use the original text. Highlighting adapts to wrapping and split panes, updates only visible text and pauses in the alternate screen.",
        "Appearance now includes terminal colors and app themes. General contains background and quit actions. Search for a color scheme or highlighting to jump to these settings.",
      ],
    },
    summary: "终端默认开启丰富高亮。可在「设置 → 外观」切换高亮范围、预览五套配色，或为常用关键词指定颜色。",
    changes: [
      "默认开启丰富高亮，区分命令、参数、路径、地址、时间、耗时和配置项。重点高亮突出日志级别、异常、运行状态和 HTTP 状态码。",
      "在「设置 → 外观 → 终端颜色模式」实时预览 Farink、Dracula、One Dark、Tokyo Night 和 Nord 五套配色。关闭后保留远端原有颜色，重新开启时恢复上次选择。",
      "可单独关闭命令输入高亮。支持为最多 16 个自定义关键词指定颜色，忽略大小写，随配置备份迁移。",
      "保留远端已有配色，复制和搜索使用原文。适配中文、折行和分屏缩放。仅为可见区域补色，快速滚屏时降低刷新频率，进入备用屏幕时暂停高亮。",
      "界面主题和终端颜色集中到「外观」，窗口后台运行与退出操作移到「通用」。在设置中搜索配色名称或「高亮」即可定位。",
    ],
  },
  {
    version: "1.2.0",
    summary: "新增连接卡片和双栏文件传输，改进目录上传、终端标签和监控图表，修复连接移除、传输暂停和自动更新问题。",
    changes: [
      "首页可切换列表和卡片，按标签筛选，折叠或拖动分组，并查看最近访问时间。大列表按需渲染。",
      "移除前重新核对 SSH 配置。外部连接和仍被引用的跳板机只在列表中隐藏，可从首页恢复。批量操作分别显示删除和隐藏的数量。",
      "同一窗格内可拖动标签排序，右键设置颜色。支持 OSC 7 的 Shell 可显示工作目录，点击路径即可定位文件。批量发送部分失败时，可逐个查看发送状态。",
      "本机与远程目录并排显示，上传前可切换目标目录。点击路径下方的上级目录快速返回，在文件属性中可按需计算和复制 SHA-256。",
      "边扫描边上传，向新目录上传时最多并行处理 3 个文件。可按名称或后缀排除子项，普通上传和 ZIP 压缩上传均支持。",
      "暂停任务后，其他目标的任务可以继续，同一目标仍会等待。队列显示等待原因、总速率和可计算的剩余大小。",
      "采样启动失败后自动重试，也可手动重试。显示上次采样时间，支持悬停查看读数、点击放大趋势图和使用方向键浏览。",
      "新增设置搜索。修复关闭自动检查后仍可能触发下载、重新开启后丢失跳过版本记录的问题。鸿蒙 PC 从 GitHub 最近 20 条发布记录中查找匹配的稳定版安装包。",
    ],
  },
  {
    version: "1.1.0",
    summary: "新增连接批量管理和多终端命令发送，改进大目录下载、主机监控和软件更新。",
    changes: [
      "按最近使用、名称或分组排序，复制配置，批量移动分组或移除连接。首页可查看已打开会话的 CPU、内存和延迟。",
      "双击重命名，右键复制会话。支持向同一工作区的多个终端发送单行命令，确认时会再次检查每个会话。",
      "倒计时期间可取消重连。Shell 退出后，如果 SSH 连接仍在，可以直接重新打开终端。",
      "大目录按需渲染。下载文件夹时边扫描边传输，最多并行下载 3 个文件。队列显示文件数和预计剩余时间。",
      "修复文件已传完、任务记录清理失败后重试可能重复传输的问题。断开前会提示未完成的传输和隧道影响。",
      "调整采样间隔和趋势图范围，按名称、用户或 PID 搜索热门进程，查看最近 100 条告警。采样缺失或阈值变化后重新计算连续超限次数。",
      "偏好存储不可用时显示提示。读取常用命令失败时停止导入，避免覆盖原列表。",
      "支持手动检查、重试、跳过版本和查看更新内容。配置了签名更新的桌面版可控制自动下载。鸿蒙 PC 可检查 GitHub 发行版并前往下载。",
    ],
  },
  {
    version: "1.0.3",
    summary: "加强草稿和下载文件保护，修复窗口恢复时的意外重连，让隧道配置和传输队列更容易管理。",
    changes: [
      "断开连接、切换目标或从托盘退出时，草稿备份失败会提示重试、取消或放弃草稿。取消后再次操作仍会检查备份。",
      "下载期间若其他任务创建了同名文件或目录，会保留已有内容并提示冲突。支持 Windows 长路径。",
      "传输队列可以单独移除或批量清理失败任务。确认期间新失败的任务会保留，重试不会影响其他窗口正在传输的任务。",
      "恢复窗口时只继续已到期的重试。主动退出 Shell 或关闭自动重连后，可点「立即重连」手动连接。",
      "修改隧道转发地址后，可以对照当前地址和新配置，再点「重启并应用」切换。保存时不会中断现有连接。",
      "监控采样、延迟和传输进度更新时，减少终端和目录树的重复渲染。随包字体资源减少约 7.85 MiB。",
    ],
  },
  {
    version: "1.0.2",
    summary: "修复标题栏 Logo、文件草稿和传输重试，并为 Windows x64 正式安装包启用签名更新。",
    changes: [
      "标题栏在亮色和暗色主题下恢复显示 Farink Logo。",
      "远程文件改名时会迁移草稿，迁移失败时保留旧备份。",
      "传输重试会先清理旧任务，再启动续传。",
      "鸿蒙 PC 修正后台任务和退出处理。窗口恢复时会取消旧轮询，终端末尾输出可在收到确认前重放。",
      "鸿蒙 PC 上一个隧道启动失败时，其他正在启动的隧道仍可继续使用共用的 SSH 连接。",
      "Windows x64 正式安装包接入 GitHub Releases。更新服务可访问时，软件可以检查并下载后续版本。",
    ],
  },
  {
    version: "1.0.1",
    summary: "修复一批影响日常使用的问题，并让鸿蒙 PC 版在窗口切到后台时保持连接。",
    changes: [
      "命令补全不再记入手滑输错的命令。同一条命令输入第二次才进入列表，能拿到退出码时只记成功的。",
      "终端输出不会因为桥接超时而丢失或重复。鸿蒙 PC 窗口切到后台时 SSH 连接保持不断，粘贴需要剪贴板授权时会先申请。",
      "隧道在握手卡住时不再连带冻结其他隧道操作。连接已断开时监控会标记数据过期，不再继续显示旧数值。",
      "首次连接会先让你确认服务器指纹，不再静默信任。草稿保存失败会中止并提示，不会悄悄丢掉未保存的修改。",
      "文件下载在没有硬链接的文件系统上改用改名提交。目录读取、隧道读取和保存失败都有明确提示。",
      "鸿蒙打包在缺少原生库时直接报错，不再打出装上才发现缺库的安装包。",
      "补上 GitHub Actions 持续集成，扩充使用指南。",
    ],
  },
  {
    version: "1.0.0",
    summary: "Farink 首个正式版。连接主机、运行命令、编辑远程文件和查看监控，都可以在同一个工作区完成。",
    changes: [
      "SSH 连接管理支持 OpenSSH 配置、收藏与分组。可用密码、私钥或跳板机连接，并在首次登录时核对服务器指纹。",
      "终端支持多标签、上下和左右分屏、快捷切换、常用命令和自动补全。断线时显示正在重连，也可手动重连。",
      "远程目录支持树形和逐层浏览、按名称搜索、过滤和多选。文件可在标签页编辑并恢复草稿，支持语法高亮、Markdown、JSONL 和实时日志预览。",
      "通过 SFTP 拖拽上传或从目录下载。顶部传输面板汇总各主机的进度、速率和完成数，支持暂停、继续、重试及单文件续传。",
      "工作区持续显示 SSH 延迟、CPU、内存、磁盘、网络和可用 GPU 指标，并支持阈值提醒。",
      "隧道支持本地和远端端口转发以及 SOCKS5。SSH 密钥可以在设置中生成、部署或撤销服务器上的授权。",
      "提供亮色和暗色外观，使用官方 HarmonyOS Sans 字体。设置中可导入或导出连接和偏好，并离线查看当前版本的更新日志。",
    ],
  },
  {
    version: "0.2.6",
    changes: [
      "终端和文件标签都支持右键菜单。批量关闭时保留已固定的标签和未保存的文件。",
      "树形目录展开时只刷新下一层，再点名称即可收起。选中分支增加缩进引导线。",
      "设置开关显示「开」或「关」，工作区的悬停、选中和键盘焦点在亮暗主题下更容易分辨。",
      "文件工具栏按查看与操作分组，底部集中显示路径、编码和编辑状态。",
      "分屏标出当前接收键盘输入的窗格，监控卡片统一主数值和单位的排版。",
    ],
  },
  {
    version: "0.2.5",
    changes: [
      "左侧目录中的文件名或文件夹名被省略时，鼠标悬停可查看全称。",
      "设置的「关于」页新增更新日志，可离线查看当前安装版本的改动。",
    ],
  },
  {
    version: "0.2.4",
    changes: [
      "终端标签可通过右键重命名、固定，或关闭其他终端和右侧终端。",
      "远程文件支持恢复未保存的草稿，并对比本机编辑与服务器上的内容。",
      "实时日志支持按文本和日志级别筛选。",
      "可续传的单文件任务在重启后仍可继续。鸿蒙版会恢复已有的目录授权，并保留续传所需的拖拽文件副本。",
    ],
  },
  {
    version: "0.2.3",
    changes: [
      "远程文件支持在应用内查找，大文件可分段预览，JSONL 可逐条展开。",
      "实时预览可跟随日志新增内容，并提示有新行。",
      "修复 Windows 上查找快捷键打开浏览器搜索框的问题，调整新建终端的光标显示。",
    ],
  },
  {
    version: "0.2.1",
    changes: [
      "远程文件可在工作区标签页查看和编辑，支持分屏、语法高亮和 Markdown 预览。",
      "目录支持多选和批量删除，删除失败的项目可单独重试。",
      "整理 SSH 密钥的生成、部署和撤销流程，改进跳板机认证和隧道重连。",
      "Windows 和 macOS 支持后台检查及下载更新，并在安装前提示保存草稿和处理传输任务。",
    ],
  },
  {
    version: "0.1.0",
    changes: ["初始版本，包含 SSH 连接管理、终端、SFTP 文件传输和主机监控。"],
  },
];
