import { tr } from "./i18n";
import { hasNativeHost, invoke, isHarmony } from "./platform";
import { readPreference, writePreference } from "./preferences";

const key = "farink.systemNotifications";
const messages = {
  uploaded: "上传任务已完成",
  downloaded: "下载任务已完成",
  uploadError: "上传任务失败，请查看传输列表",
  downloadError: "下载任务失败，请查看传输列表",
  monitor: "主机指标超过阈值，请查看监控告警",
  command: "长时间运行的命令已完成",
  commandError: "长时间运行的命令异常退出",
} as const;
type Notice = keyof typeof messages;
const lastSent = new Map<Notice, number>();

export function systemNotificationsEnabled() {
  return readPreference(key) === "true";
}

// Never request permission at startup or as a side effect of a remote event.
export async function setSystemNotifications(enabled: boolean) {
  const granted = enabled && hasNativeHost &&
    await invoke<boolean>("request_system_notifications").catch(() => false);
  writePreference(key, String(granted));
  lastSent.clear();
  return granted && systemNotificationsEnabled();
}

// Use a fixed catalog: no remote text, filenames, connection names or output
// can appear on the lock screen. Collapse bursts such as many small transfers.
export function systemNotify(type: Notice) {
  if (!systemNotificationsEnabled() || !hasNativeHost) return;
  // These events already display a visible in-app alert in the active window.
  if ((type === "monitor" || type === "uploadError" || type === "downloadError") &&
    !document.hidden && document.hasFocus()) return;
  const now = performance.now();
  if (now - (lastSent.get(type) ?? -Infinity) < 3000) return;
  lastSent.set(type, now);
  const page = type === "monitor" ? "overview" : type.startsWith("command") ? "" : "transfers";
  void invoke<boolean>("show_system_notification", { text: tr(messages[type]), ...(isHarmony ? { page } : {}) }).catch(() => false);
}

export function notifyLongCommand(code: number | null, duration: number) {
  if (code !== null && duration >= 30_000) systemNotify(code === 0 ? "command" : "commandError");
}
