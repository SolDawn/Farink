import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "../src/lib/platform";
import { UPDATE_INTERVAL_MS, useDesktopUpdate } from "../src/components/DesktopUpdate";
const host = vi.hoisted(() => ({ harmony: false }));

vi.mock("../src/lib/platform", () => ({
  get isHarmony() { return host.harmony; }, get isTauri() { return !host.harmony; }, isMac: false, invoke: vi.fn(),
  Channel: class { constructor(listener) { this.onmessage = listener; } },
}));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); });
const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
const checkCount = () => invoke.mock.calls.filter(([cmd]) => cmd === "check_update").length;
const signal = (type) => (type === "visibilitychange" ? document : window).dispatchEvent(new Event(type));
const transient = { code: "local", message: "离线", retryable: true };

test("updates ignore and remove legacy skip and opt-out preferences", async () => {
  localStorage.setItem("farink.updates.skip", "1.2.0");
  localStorage.setItem("farink.updates.check", "false");
  localStorage.setItem("farink.updates.download", "false");
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "update_enabled") return true;
    if (cmd === "check_update") return { version: "1.2.0" };
    if (cmd === "download_update") args.onProgress.onmessage({ received: 256, total: 512 });
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await waitFor(() => expect(result.current.update?.status).toBe("ready"));
  expect(localStorage.length).toBe(0);
  expect(result.current.skip).toBeUndefined();
  await act(() => result.current.check());
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["update_enabled", "check_update", "download_update"]);
  expect(invoke.mock.calls[2][1].version).toBe("1.2.0");
});

test("checks on startup and every hour, then stops when ready", async () => {
  vi.useFakeTimers();
  expect(UPDATE_INTERVAL_MS).toBe(60 * 60 * 1000);
  let available = false;
  invoke.mockImplementation(async (cmd) => {
    if (cmd === "update_enabled") return true;
    if (cmd === "check_update") return available ? { version: "1.3.0" } : null;
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await advance(UPDATE_INTERVAL_MS - 1);
  expect(checkCount()).toBe(1);
  available = true;
  await advance(1);
  expect(result.current.update.status).toBe("ready");
  await advance(UPDATE_INTERVAL_MS);
  await act(async () => { signal("focus"); signal("online"); });
  expect(checkCount()).toBe(2);
});

test("foreground, focus and network events share a five minute throttle and reschedule the hour", async () => {
  vi.useFakeTimers();
  invoke.mockImplementation(async (cmd) => cmd === "update_enabled" ? true : null);
  renderHook(() => useDesktopUpdate());
  await advance(5 * 60_000 - 1);
  await act(async () => { signal("focus"); signal("visibilitychange"); signal("online"); });
  expect(checkCount()).toBe(1);
  await advance(1);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await act(async () => { signal("visibilitychange"); signal("focus"); });
  expect(checkCount()).toBe(1);
  hidden.mockReturnValue(false);
  await act(async () => { signal("visibilitychange"); signal("focus"); });
  expect(checkCount()).toBe(2);
  await advance(5 * 60_000);
  await act(async () => { signal("focus"); });
  expect(checkCount()).toBe(3);
  await advance(5 * 60_000);
  await act(async () => { signal("online"); });
  expect(checkCount()).toBe(4);
  await advance(UPDATE_INTERVAL_MS - 1);
  expect(checkCount()).toBe(4);
  await advance(1);
  expect(checkCount()).toBe(5);
});

test("temporary failures back off three times, then return to hourly checks", async () => {
  vi.useFakeTimers();
  invoke.mockImplementation(async (cmd) => {
    if (cmd === "update_enabled") return true;
    throw transient;
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await advance(0);
  expect(result.current.update.error).toBe("离线");
  let count = 1;
  for (const wait of [30_000, 120_000, 600_000, UPDATE_INTERVAL_MS]) {
    await advance(wait - 1);
    expect(checkCount()).toBe(count);
    await advance(1);
    expect(checkCount()).toBe(++count);
  }
});

test("online recovery shortens a retry after ten seconds without leaving duplicate timers", async () => {
  vi.useFakeTimers();
  let online = false;
  invoke.mockImplementation(async (cmd) => {
    if (cmd === "update_enabled") return true;
    if (!online) throw transient;
    return null;
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await advance(9999);
  await act(async () => { signal("online"); });
  expect(checkCount()).toBe(1);
  online = true;
  await advance(1);
  await act(async () => { signal("focus"); signal("online"); signal("online"); });
  expect(result.current.update).toBeNull();
  await advance(30_000);
  expect(checkCount()).toBe(2);
});

test("a transient download failure rechecks the manifest before retrying", async () => {
  vi.useFakeTimers();
  const downloads = [];
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "update_enabled") return true;
    if (cmd === "check_update") return { version: downloads.length ? "1.3.0" : "1.2.0" };
    downloads.push(args.version);
    if (downloads.length === 1) throw transient;
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await advance(30_000);
  expect(downloads).toEqual(["1.2.0", "1.3.0"]);
  expect(result.current.update.status).toBe("ready");
});

test("unsigned or invalid downloads do not enter the quick retry loop", async () => {
  vi.useFakeTimers();
  invoke.mockImplementation(async (cmd) => {
    if (cmd === "update_enabled") return true;
    if (cmd === "check_update") return { version: "1.3.0" };
    throw { message: "校验失败", retryable: false };
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await advance(UPDATE_INTERVAL_MS - 1);
  expect(result.current.update.status).toBe("failed");
  expect(checkCount()).toBe(1);
});

test("manual checks replace pending retries, never overlap, and unmount removes scheduled work", async () => {
  vi.useFakeTimers();
  let complete;
  invoke.mockImplementation(async (cmd) => {
    if (cmd === "update_enabled") return true;
    if (checkCount() === 1) throw transient;
    return new Promise(resolve => { complete = resolve; });
  });
  const { result, unmount } = renderHook(() => useDesktopUpdate());
  await advance(0);
  await act(async () => { void result.current.check(); });
  expect(checkCount()).toBe(2);
  await advance(6 * 60_000);
  await act(async () => { signal("focus"); signal("online"); await result.current.check(); });
  expect(checkCount()).toBe(2);
  await act(async () => complete(null));
  await advance(6 * 60_000);
  unmount();
  signal("focus"); signal("online"); signal("visibilitychange");
  await advance(UPDATE_INTERVAL_MS);
  expect(checkCount()).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("retry downloads the newly checked version after a failed download", async () => {
  let version = "1.2.0";
  const downloads = [];
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "update_enabled") return true;
    if (cmd === "check_update") return { version };
    if (cmd === "download_update") {
      downloads.push(args.version);
      if (downloads.length === 1) throw new Error("下载失败");
    }
  });
  const { result } = renderHook(() => useDesktopUpdate());
  await waitFor(() => expect(result.current.update?.status).toBe("failed"));
  version = "1.3.0";
  await act(() => result.current.check());
  expect(result.current.update.status).toBe("ready");
  expect(downloads).toEqual(["1.2.0", "1.3.0"]);
});

test("an unconfigured local build makes no network checks", async () => {
  invoke.mockResolvedValue(false);
  const { result } = renderHook(() => useDesktopUpdate());
  await waitFor(() => expect(result.current.enabled).toBe(false));
  await act(async () => { signal("focus"); signal("online"); await result.current.check(); });
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["update_enabled"]);
});

test("Harmony leaves updates to AppGallery even with old preferences enabled", async () => {
  host.harmony = true;
  vi.useFakeTimers();
  try {
    localStorage.setItem("farink.updates.check", "true");
    const { result } = renderHook(() => useDesktopUpdate());
    expect(result.current.enabled).toBe(false);
    signal("focus"); signal("online"); signal("visibilitychange");
    await act(() => result.current.check());
    await act(() => vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000));
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    host.harmony = false;
    vi.useRealTimers();
  }
});
