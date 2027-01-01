import { tr } from "./i18n.ts";
import { readPreference, writePreference } from "./preferences.ts";
import { readColors, type TerminalColors } from "./terminalColors.ts";
export type MonitorBlockId =
  | "cpu"
  | "iowait"
  | "memory"
  | "memDetail"
  | "swap"
  | "gpu"
  | "gpuExtra"
  | "npu"
  | "net"
  | "interfaces"
  | "latency"
  | "disk"
  | "diskIo"
  | "inodes"
  | "processes"
  | "connections"
  | "tcpErrors"
  | "pressure"
  | "hotZones";

export type Theme = "dark" | "light" | "system";

export type ResolvedTheme = "dark" | "light";

export const THEMES: { id: Theme; label: string }[] = [
  { id: "dark", get label() { return tr("暗色"); } },
  { id: "light", get label() { return tr("亮色"); } },
  { id: "system", get label() { return tr("跟随系统"); } },
];

const THEME_KEY = "farink.theme";
const CLOSE_TO_BACKGROUND_KEY = "farink.window.closeToBackground";

export function readCloseToBackground(): boolean {
  return readPreference(CLOSE_TO_BACKGROUND_KEY) === "true";
}

export function writeCloseToBackground(enabled: boolean) {
  writePreference(CLOSE_TO_BACKGROUND_KEY, String(enabled));
}

export function readTheme(): Theme {
  const raw = readPreference(THEME_KEY);
  return THEMES.some((theme) => theme.id === raw) ? (raw as Theme) : "dark";
}

export function writeTheme(theme: Theme) {
  writePreference(THEME_KEY, theme);
}

export function systemTheme(): ResolvedTheme {
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function resolveTheme(theme: Theme): ResolvedTheme {
  return theme === "system" ? systemTheme() : theme;
}

export type NetUnit = "auto" | "KB/s" | "MB/s" | "Mbps";

/** 可以设阈值的指标。 */
export type AlertId = "cpu" | "memory" | "disk" | "gpu" | "npu" | "temp" | "gpuTemp" | "gpuMemory" | "npuTemp" | "npuMemory";

export interface AlertRule {
  enabled: boolean;
  /** 百分比，温度则是摄氏度。 */
  value: number;
}

export const ALERTS: {
  id: AlertId;
  label: string;
  unit: string;
  /** 默认阈值：超过才提醒，误报少。 */
  value: number;
}[] = [
  { id: "cpu", get label() { return tr("CPU 占用"); }, unit: "%", value: 90 },
  { id: "memory", get label() { return tr("内存占用"); }, unit: "%", value: 90 },
  { id: "disk", get label() { return tr("磁盘占用"); }, unit: "%", value: 90 },
  { id: "gpu", get label() { return tr("GPU 占用"); }, unit: "%", value: 95 },
  { id: "npu", get label() { return tr("NPU 占用"); }, unit: "%", value: 95 },
  { id: "gpuTemp", get label() { return tr("GPU 温度"); }, unit: "°C", value: 85 },
  { id: "gpuMemory", get label() { return tr("GPU 显存占用"); }, unit: "%", value: 95 },
  { id: "npuTemp", get label() { return tr("NPU 温度"); }, unit: "°C", value: 85 },
  { id: "npuMemory", get label() { return tr("NPU 内存占用"); }, unit: "%", value: 95 },
  { id: "temp", get label() { return tr("CPU 温度"); }, unit: "°C", value: 85 },
];

export interface MonitorSettings {
  intervalSeconds: number;
  order: MonitorBlockId[];
  /** 在面板上显示的指标。告警独立决定所需的后台采样。 */
  enabled: MonitorBlockId[];
  /** 连续三个采样超过阈值才提醒，提醒后五分钟内不重复。 */
  alerts: Record<AlertId, AlertRule>;
  netUnit: NetUnit;
}

export const MONITOR_BLOCKS: { id: MonitorBlockId; label: string }[] = [
  { id: "cpu", label: "CPU" },
  { id: "memory", get label() { return tr("内存"); } },
  { id: "memDetail", get label() { return tr("内存拆分"); } },
  { id: "swap", label: "Swap" },
  { id: "gpu", label: "GPU" },
  { id: "gpuExtra", get label() { return tr("GPU 功耗 / 风扇"); } },
  { id: "npu", get label() { return tr("昇腾 NPU"); } },
  { id: "net", get label() { return tr("网络"); } },
  { id: "interfaces", get label() { return tr("每网卡"); } },
  { id: "latency", get label() { return tr("SSH 延迟"); } },
  { id: "disk", get label() { return tr("磁盘"); } },
  { id: "diskIo", get label() { return tr("磁盘 IO"); } },
  { id: "inodes", label: "inode" },
  { id: "iowait", get label() { return tr("IO 等待"); } },
  { id: "processes", get label() { return tr("Top 进程"); } },
  { id: "connections", get label() { return tr("连接数"); } },
  { id: "tcpErrors", get label() { return tr("TCP 错误"); } },
  { id: "pressure", get label() { return tr("压力 PSI"); } },
  { id: "hotZones", get label() { return tr("热区温度"); } },
];

/** 子指标并进父卡片显示，不再单独占一张卡。 */
export const METRIC_PARENT: Partial<Record<MonitorBlockId, string>> = {
  iowait: "CPU",
  hotZones: "CPU",
  get memDetail() { return tr("内存"); },
  get swap() { return tr("内存"); },
  gpuExtra: "GPU",
  get interfaces() { return tr("网络"); },
  get diskIo() { return tr("磁盘"); },
  get inodes() { return tr("磁盘"); },
};

export const SUB_METRICS: MonitorBlockId[] = [
  "iowait",
  "hotZones",
  "memDetail",
  "swap",
  "gpuExtra",
  "interfaces",
  "diskIo",
  "inodes",
];

export const METRIC_CHILDREN: Partial<Record<MonitorBlockId, MonitorBlockId[]>> = {
  cpu: ["iowait", "hotZones"],
  memory: ["memDetail", "swap"],
  gpu: ["gpuExtra"],
  net: ["interfaces"],
  disk: ["diskIo", "inodes"],
};

/** 设置页按组展示：父项在上，子项紧跟其后。 */
export const MONITOR_GROUPS: { label: string; ids: MonitorBlockId[] }[] = [
  { label: "CPU", ids: ["cpu", "iowait", "hotZones"] },
  { get label() { return tr("内存"); }, ids: ["memory", "memDetail", "swap"] },
  { label: "GPU", ids: ["gpu", "gpuExtra"] },
  { label: "NPU", ids: ["npu"] },
  { get label() { return tr("网络"); }, ids: ["net", "interfaces", "latency"] },
  { get label() { return tr("磁盘"); }, ids: ["disk", "diskIo", "inodes"] },
  { get label() { return tr("进程与连接"); }, ids: ["processes", "connections", "tcpErrors", "pressure"] },
];

/** SSH 延迟由连接采样，CPU 占用和温度共用 CPU 采样。 */
const overviewMetrics = new Set<MonitorBlockId>(["cpu", "memory", "disk", "gpu", "npu", "net"]);
export function activeMonitorMetrics(settings: MonitorSettings, includeCards: boolean, overview = false): MonitorBlockId[] {
  const alertMetrics = new Set<MonitorBlockId>();
  for (const { id } of ALERTS) {
    if (!settings.alerts[id]?.enabled) continue;
    if (id === "gpuTemp" || id === "gpuMemory") alertMetrics.add("gpu");
    else if (id === "npuTemp" || id === "npuMemory") alertMetrics.add("npu");
    else alertMetrics.add(id === "temp" ? "cpu" : id);
  }
  return IDS.filter((id) => id !== "latency" &&
    (alertMetrics.has(id) || ((includeCards || (overview && overviewMetrics.has(id))) && metricVisible(settings, id))));
}

/** 卡片是否显示：自己开着，或有任意子项开着。 */
export function metricVisible(settings: MonitorSettings, id: MonitorBlockId): boolean {
  if (settings.enabled.includes(id)) return true;
  return (METRIC_CHILDREN[id] ?? []).some((child) => settings.enabled.includes(child));
}

/** 新安装自动检测加速卡，升级后保留用户已有的监控选项。 */
const DEFAULT_ENABLED: MonitorBlockId[] = [
  "cpu",
  "memory",
  "gpu",
  "npu",
  "net",
  "disk",
  "latency",
];

export const NET_UNITS: { id: NetUnit; label: string }[] = [
  { id: "auto", get label() { return tr("自动"); } },
  { id: "KB/s", label: "KB/s" },
  { id: "MB/s", label: "MB/s" },
  { id: "Mbps", label: "Mbps" },
];

const KEY = "farink.monitor";

const IDS = MONITOR_BLOCKS.map((block) => block.id);

export function defaultMonitorSettings(): MonitorSettings {
  return {
    intervalSeconds: 2,
    order: [...IDS],
    enabled: [...DEFAULT_ENABLED],
    alerts: Object.fromEntries(
      ALERTS.map((alert) => [alert.id, { enabled: !["npu", "npuTemp", "npuMemory", "gpuTemp", "gpuMemory"].includes(alert.id), value: alert.value }])
    ) as Record<AlertId, AlertRule>,
    netUnit: "auto",
  };
}

export function readMonitorSettings(): MonitorSettings {
  const fallback = defaultMonitorSettings();
  const raw = readPreference(KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<MonitorSettings>;
    const stored = Array.isArray(parsed.order) ? parsed.order : [];
    const restoreLatency = Array.isArray(parsed.order) && !stored.includes("latency");
    const order = [...new Set(stored.filter((id): id is MonitorBlockId => IDS.includes(id)))];
    if (restoreLatency) {
      const network = order.indexOf("interfaces");
      if (network >= 0) order.splice(network + 1, 0, "latency");
    }
    for (const id of IDS) if (!order.includes(id)) order.push(id);
    const enabled = Array.isArray(parsed.enabled)
      ? [...new Set(parsed.enabled.filter((id): id is MonitorBlockId => IDS.includes(id)))]
      : fallback.enabled;
    if (restoreLatency && !enabled.includes("latency")) enabled.push("latency");
    for (const [parent, children] of Object.entries(METRIC_CHILDREN)) {
      if (children?.some((id) => enabled.includes(id)) && !enabled.includes(parent as MonitorBlockId)) {
        enabled.push(parent as MonitorBlockId);
      }
    }
    const netUnit = NET_UNITS.some((unit) => unit.id === parsed.netUnit)
      ? (parsed.netUnit as NetUnit)
      : fallback.netUnit;
    const alerts = { ...fallback.alerts };
    if (parsed.alerts && typeof parsed.alerts === "object") {
      for (const alert of ALERTS) {
        const stored = (parsed.alerts as Record<string, unknown>)[alert.id];
        if (!stored || typeof stored !== "object") continue;
        const rule = stored as Partial<AlertRule>;
        alerts[alert.id] = {
          enabled: typeof rule.enabled === "boolean" ? rule.enabled : alerts[alert.id].enabled,
          value:
            typeof rule.value === "number" && Number.isFinite(rule.value)
              ? Math.min(100, Math.max(1, rule.value))
              : alerts[alert.id].value,
        };
      }
    }
    const intervalSeconds = [2, 5, 10, 15].find((seconds) => seconds === parsed.intervalSeconds) ?? 2;
    return { order, enabled, alerts, netUnit, intervalSeconds };
  } catch {
    return fallback;
  }
}

export function writeMonitorSettings(settings: MonitorSettings) {
  writePreference(KEY, JSON.stringify(settings));
}

/** 终端会话行为：断线重连与启动恢复。 */
export interface TerminalSettings {
  colors: TerminalColors;
  /** 网络中断后自动重连，最多 5 次。 */
  autoReconnect: boolean;
  /** 手动连接后恢复该主机的终端标签和分屏布局。 */
  resumeSession: boolean;
  /** 新建终端时切换到远程登录用户的主目录。 */
  startInHome: boolean;
  /** 选中文字即复制到剪贴板。 */
  copyOnSelect: boolean;
  /** 为新开的 Bash/Zsh 终端启用命令记录。 */
  shellIntegration: boolean;
}

const TERMINAL_KEY = "farink.terminal";

export function defaultTerminalSettings(): TerminalSettings {
  return {
    colors: readColors(),
    autoReconnect: true,
    resumeSession: true,
    startInHome: true,
    copyOnSelect: false,
    shellIntegration: false,
  };
}

export function readTerminalSettings(): TerminalSettings {
  const fallback = defaultTerminalSettings();
  const raw = readPreference(TERMINAL_KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<TerminalSettings>;
    return {
      colors: readColors(parsed.colors),
      autoReconnect:
        typeof parsed.autoReconnect === "boolean" ? parsed.autoReconnect : fallback.autoReconnect,
      resumeSession:
        typeof parsed.resumeSession === "boolean" ? parsed.resumeSession : fallback.resumeSession,
      startInHome:
        typeof parsed.startInHome === "boolean" ? parsed.startInHome : fallback.startInHome,
      copyOnSelect:
        typeof parsed.copyOnSelect === "boolean" ? parsed.copyOnSelect : fallback.copyOnSelect,
      shellIntegration:
        typeof parsed.shellIntegration === "boolean"
          ? parsed.shellIntegration
          : fallback.shellIntegration,
    };
  } catch {
    return fallback;
  }
}

export function writeTerminalSettings(settings: TerminalSettings) {
  writePreference(TERMINAL_KEY, JSON.stringify(settings));
}

export type DirectoryView = "tree" | "level";

export const DIRECTORY_VIEWS: { id: DirectoryView; label: string }[] = [
  { id: "tree", get label() { return tr("树形展开"); } },
  { id: "level", get label() { return tr("逐层浏览"); } },
];

const DIRECTORY_VIEW_KEY = "farink.directory.view";

export function readDirectoryView(): DirectoryView {
  return readPreference(DIRECTORY_VIEW_KEY) === "level" ? "level" : "tree";
}

export function writeDirectoryView(view: DirectoryView) {
  writePreference(DIRECTORY_VIEW_KEY, view);
}

/** The backend reports KB/s; render it in the configured unit. */
export function formatNet(kbps: number, unit: NetUnit): string {
  if (unit === "KB/s") return `${kbps.toFixed(1)} KB/s`;
  if (unit === "MB/s") return `${(kbps / 1024).toFixed(2)} MB/s`;
  if (unit === "Mbps") return `${((kbps * 8) / 1000).toFixed(2)} Mbps`;
  const bytes = kbps * 1024;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB/s`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB/s`;
  return `${bytes.toFixed(0)} B/s`;
}
