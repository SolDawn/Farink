import { useMonitorSummary } from "../src/lib/monitorSummary";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useWorkspaceMonitor } from "../src/lib/useWorkspaceMonitor";
import { defaultMonitorSettings } from "../src/lib/settings";
import { RemoteDirectory } from "../src/components/RemoteDirectory";
import { invoke } from "../src/lib/platform";

vi.mock("../src/lib/platform", () => ({
  hasNativeHost: true, isTauri: false, isMac: false, isHarmony: false, writeText: vi.fn(),
  invoke: vi.fn(async () => {}), Channel: class {},
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("monitor retries failed starts, leaves transient misses to native and cancels stale timers", async () => {
  vi.useFakeTimers();
  try {
    invoke.mockRejectedValueOnce(new Error("offline"));
    const starts = () => invoke.mock.calls.filter(([cmd]) => cmd === "start_monitor");
    const settings = defaultMonitorSettings();
    const hook = renderHook(() => useWorkspaceMonitor("retry", settings, true, "demo", vi.fn()));
    await act(async () => {});
    expect(hook.result.current.monitorStale).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(starts()).toHaveLength(2);
    const channel = starts().at(-1)[1].onSample;
    act(() => channel.onmessage(null));
    await act(async () => vi.advanceTimersByTimeAsync(30000));
    expect(starts()).toHaveLength(2);
    act(() => channel.onFailure());
    act(() => hook.result.current.retryMonitor());
    expect(starts()).toHaveLength(3);
    act(() => starts().at(-1)[1].onSample.onFailure());
    hook.unmount();
    await vi.advanceTimersByTimeAsync(60000);
    expect(starts()).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});

test("missing readings, disabling an alert and changing thresholds reset its streak", () => {
  const notify = vi.fn();
  const settings = defaultMonitorSettings();
  const { rerender } = renderHook((s) => useWorkspaceMonitor("link", s, false, "demo", notify),
    { initialProps: settings });
  const push = (cpuTemp) => {
    const [, { onSample }] = invoke.mock.calls.filter(([name]) => name === "start_monitor").at(-1);
    act(() => onSample.onmessage({ cpu: 10, memory: 20, cpuTemp, disks: [], gpus: [] }));
  };
  const rule = (enabled, value) => rerender({ ...settings, alerts: { ...settings.alerts, temp: { enabled, value } } });
  [90, 90, null, 90, 90].forEach(push);
  rule(false, 85);
  rule(true, 85);
  [90, 90].forEach(push);
  rule(true, 95);
  [98, 98].forEach(push);
  expect(notify).not.toHaveBeenCalled();
  push(98);
  expect(notify).toHaveBeenCalledTimes(1);
});

test("large directory keeps DOM bounded while keyboard focus crosses both ends", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const entries = Array.from({ length: 3000 }, (_, i) => ({
    kind: "file", name: "f" + i, path: "/f" + i, size: i, modified: 10,
  }));
  invoke.mockImplementation(async (command) => {
    if (command === "list_remote_dir") return { path: "/", entries };
  });
  await act(async () => {
    render(<RemoteDirectory sessionId="link" connectionId="demo" filter={{ enabled: false, prefixes: [], allowlist: [] }}
      view="level" onNotify={() => {}} documents={{ current: null }} refreshDirectoryRef={{ current: null }} />);
  });
  const count = () => document.querySelectorAll(".tree-row").length;
  expect(count()).toBeLessThan(60);
  const first = document.querySelector(".tree-row");
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "End" });
  expect(document.activeElement.dataset.directoryEntry).toBe("/f2999");
  expect(count()).toBeLessThan(60);
  fireEvent.keyDown(document.activeElement, { key: "Home" });
  expect(document.activeElement.dataset.directoryEntry).toBe("/f0");
  const scroll = document.querySelector(".tree-scroll");
  fireEvent.scroll(scroll, { target: { scrollTop: 32000 } });
  expect(document.querySelector('[data-directory-entry="/f1000"]')).toBeTruthy();
  expect(count()).toBeLessThan(60);
});

test("home summaries use only active metrics and drop stale session readings", () => {
  const settings = defaultMonitorSettings();
  const { result } = renderHook(() => useMonitorSummary("summary-link"));
  const hook = renderHook(() => useWorkspaceMonitor("summary-link", settings, false, "demo", vi.fn()));
  const [, { onSample, intervalSeconds }] = invoke.mock.calls.filter(([cmd]) => cmd === "start_monitor").at(-1);
  expect(intervalSeconds).toBe(2);
  const sample = { cpu: 21, memory: 39, disks: [], gpus: [] };
  act(() => onSample.onmessage(sample));
  expect(result.current).toBe("CPU 21% · 内存 39%");
  act(() => onSample.onmessage(null));
  expect(result.current).toBe("");
  act(() => onSample.onmessage(sample));
  hook.unmount();
  expect(result.current).toBe("");
});
