import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "../src/lib/platform";
import { UPDATE_INTERVAL_MS, useDesktopUpdate } from "../src/components/DesktopUpdate";
const host = vi.hoisted(() => ({ harmony: false }));

vi.mock("../src/lib/platform", () => ({
  get isHarmony() { return host.harmony; }, get isTauri() { return !host.harmony; }, isMac: false, invoke: vi.fn(),
  Channel: class { constructor(listener) { this.onmessage = listener; } },
}));
afterEach(() => { cleanup(); localStorage.clear(); });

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

test("four-hour checks retry after an offline startup, then stop once ready", async () => {
  vi.useFakeTimers();
  try {
    let online = false;
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "update_enabled") return true;
      if (cmd === "check_update") {
        if (!online) throw new Error("离线");
        return { version: "1.3.0" };
      }
    });
    const { result } = renderHook(() => useDesktopUpdate());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.update.error).toBe("离线");
    online = true;
    await act(() => vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS));
    expect(result.current.update.status).toBe("ready");
    await act(() => vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "check_update")).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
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
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["update_enabled"]);
});

test("Harmony leaves updates to AppGallery even with old preferences enabled", async () => {
  host.harmony = true;
  vi.useFakeTimers();
  try {
    localStorage.setItem("farink.updates.check", "true");
    const { result } = renderHook(() => useDesktopUpdate());
    expect(result.current.enabled).toBe(false);
    await act(() => result.current.check());
    await act(() => vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000));
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    host.harmony = false;
    vi.useRealTimers();
  }
});
