import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { MonitorOverview } from "../src/components/MonitorOverview";
import { NotificationSetting } from "../src/components/NotificationSetting";
import { setLanguage } from "../src/lib/i18n";
import { invoke } from "../src/lib/platform";
import { defaultMonitorSettings } from "../src/lib/settings";
import {
  notifyLongCommand, setSystemNotifications, systemNotificationsEnabled, systemNotify,
} from "../src/lib/systemNotifications";
import { useWorkspaceMonitor } from "../src/lib/useWorkspaceMonitor";

vi.mock("../src/lib/platform", () => ({
  hasNativeHost: true, isHarmony: false, invoke: vi.fn(async () => true), Channel: class {},
}));

afterEach(() => {
  cleanup();
  setLanguage("zh-CN");
  localStorage.clear();
  vi.restoreAllMocks();
});

const starts = () => invoke.mock.calls.filter(([cmd]) => cmd === "start_monitor");
const notices = () => invoke.mock.calls.filter(([cmd]) => cmd === "show_system_notification");

test("overview requests only visible metrics, shows per-host peaks and releases its subscriptions", () => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
  const settings = defaultMonitorSettings();
  for (const rule of Object.values(settings.alerts)) rule.enabled = false;
  settings.enabled = ["cpu", "disk", "npu", "processes"];
  renderHook(() => useWorkspaceMonitor("a", settings, false, "one", vi.fn()));
  renderHook(() => useWorkspaceMonitor("b", settings, false, "two", vi.fn()));
  expect(starts()).toHaveLength(0);
  const sessions = [{ id: "1", name: "one" }, { id: "2", name: "two" }];
  const open = vi.fn();
  const view = render(<MonitorOverview sessions={sessions} links={{ 1: { id: "a" }, 2: { id: "b" } }}
    close={vi.fn()} open={open} />);
  expect(starts()).toHaveLength(2);
  const first = starts().find(([, args]) => args.sessionId === "a")[1];
  expect(first.background).toBe(true);
  expect(first.metrics.sort()).toEqual(["cpu", "disk", "npu"]);
  act(() => first.onSample.onmessage({
    cpu: 42, memory: 11, disks: [{ percent: 41 }, { percent: 80 }],
    gpus: [], npus: [{ util: null }, { util: 67 }, { util: 22 }],
  }));
  const one = screen.getByRole("button", { name: /one/ });
  expect(one.textContent).toContain("42%");
  expect(one.textContent).toContain("67%");
  expect(one.textContent).toContain("80%");
  expect(one.textContent).not.toContain("11%");
  expect(screen.getByRole("button", { name: /two/ }).textContent).not.toContain("67%");
  act(() => first.onSample.onmessage(null));
  expect(one.textContent).not.toContain("42%");
  fireEvent.click(one);
  expect(open).toHaveBeenCalledWith(sessions[0]);
  view.unmount();
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "stop_monitor")).toHaveLength(2);
});

test("notification permission is opt-in and a denial leaves the switch off", async () => {
  render(<NotificationSetting />);
  const control = screen.getByRole("switch");
  expect(control.checked).toBe(false);
  systemNotify("downloaded");
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockRejectedValueOnce(new Error("denied"));
  await act(async () => fireEvent.click(control));
  expect(invoke).toHaveBeenCalledWith("request_system_notifications");
  expect(control.checked).toBe(false);
  expect(systemNotificationsEnabled()).toBe(false);
  expect(screen.getByRole("status").textContent).toContain("通知权限");
});

test("finished long commands require a real exit marker and bursts of transfer notices coalesce", async () => {
  setLanguage("en");
  await setSystemNotifications(true);
  notifyLongCommand(null, 90_000);
  notifyLongCommand(0, 29_999);
  expect(notices()).toHaveLength(0);
  notifyLongCommand(0, 30_000);
  notifyLongCommand(1, 31_000);
  systemNotify("downloaded");
  systemNotify("downloaded");
  systemNotify("uploaded");
  expect(notices().map(([, args]) => args.text)).toEqual([
    "A long-running command finished", "A long-running command exited with an error",
    "Download complete", "Upload complete",
  ]);
  await setSystemNotifications(false);
  systemNotify("downloadError");
  expect(notices()).toHaveLength(4);
});

test("Ascend alerts require consecutive real samples and do not duplicate or leak a host name", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await setSystemNotifications(true);
  const settings = defaultMonitorSettings();
  settings.alerts.npu.enabled = true;
  const notify = vi.fn();
  renderHook(() => useWorkspaceMonitor("npu", settings, false, "private-host", notify));
  const { onSample, metrics } = starts().at(-1)[1];
  expect(metrics).toContain("npu");
  const push = (util) => act(() => onSample.onmessage({
    cpu: 3, memory: 4, disks: [], gpus: [], npus: [{ util }],
  }));
  [98, 99, null, 99, 99].forEach(push);
  expect(notices()).toHaveLength(0);
  [96, 96, 96, 96].forEach(push);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notices()).toHaveLength(1);
  expect(JSON.stringify(notices())).not.toContain("private-host");
});

test("foreground in-app alerts do not also produce a desktop notification", async () => {
  await setSystemNotifications(true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  systemNotify("monitor");
  systemNotify("downloadError");
  expect(notices()).toHaveLength(0);
});

test("network and resume events only wake a failed monitor subscription once", () => {
  const settings = defaultMonitorSettings();
  const count = () => starts().filter(([, args]) => args.sessionId === "retry").length;
  renderHook(() => useWorkspaceMonitor("retry", settings, true, "host", vi.fn()));
  const wake = () => act(() => window.dispatchEvent(new Event("online")));
  wake();
  expect(count()).toBe(1);
  act(() => starts().at(-1)[1].onSample.onFailure());
  wake();
  act(() => window.dispatchEvent(new Event("farink-resume")));
  expect(count()).toBe(2);
});

test("accelerator thresholds cannot combine streaks from different cards", () => {
  const settings = defaultMonitorSettings();
  for (const rule of Object.values(settings.alerts)) rule.enabled = false;
  settings.alerts.gpuMemory.enabled = true;
  settings.alerts.npuTemp.enabled = true;
  const notify = vi.fn();
  renderHook(() => useWorkspaceMonitor("multi", settings, false, "cluster", notify));
  const { onSample, metrics } = starts().at(-1)[1];
  expect(metrics.sort()).toEqual(["gpu", "npu"]);
  const sample = index => act(() => onSample.onmessage({
    cpu: 0, memory: 0, disks: [], gpus: [{ index, vramUsed: 79, vramTotal: 80 }],
    npus: [{ id: String(index), temp: 91 }],
  }));
  [1,2,1,2].forEach(sample);
  expect(notify).not.toHaveBeenCalled();
  [2,2,2,2].forEach(sample);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls[0][1]).toContain("GPU 2");
  expect(notify.mock.calls[1][1]).toContain("NPU 2");
});
