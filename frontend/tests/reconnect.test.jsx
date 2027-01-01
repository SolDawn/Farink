import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useTerminalReconnect } from "../src/lib/useTerminalReconnect";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const resume = () => act(() => window.dispatchEvent(new Event("farink-resume")));

test("resume wakes only overdue retries and cannot replenish the five-attempt budget", () => {
  vi.useFakeTimers();
  const term = { write: vi.fn() };
  const status = { current: vi.fn() };
  const { result } = renderHook(() => useTerminalReconnect(true, status));
  for (const [index, delay] of [1000, 2000, 4000, 8000, 15000].entries()) {
    act(() => { expect(result.current.scheduleReconnect(term)).toBe(true); });
    resume();
    expect(result.current.reconnectTick).toBe(index);
    vi.setSystemTime(Date.now() + delay);
    resume();
    resume();
    act(() => vi.runAllTimers());
    expect(result.current.reconnectTick).toBe(index + 1);
  }
  act(() => { expect(result.current.scheduleReconnect(term)).toBe(false); });
  resume();
  expect(result.current.reconnectTick).toBe(5);
  act(() => { result.current.resetReconnect(); });
  act(() => { expect(result.current.scheduleReconnect(term)).toBe(true); });
});

test("disabling automatic reconnect cancels pending retries even across resume", () => {
  vi.useFakeTimers();
  const status = { current: vi.fn() };
  const { result, rerender } = renderHook((enabled) => useTerminalReconnect(enabled, status), { initialProps: true });
  act(() => { expect(result.current.scheduleReconnect({ write: vi.fn() })).toBe(true); });
  rerender(false);
  expect(status.current).toHaveBeenLastCalledWith("closed");
  act(() => { expect(result.current.scheduleReconnect({ write: vi.fn() })).toBe(false); });
  act(() => vi.advanceTimersByTime(5000));
  resume();
  rerender(true);
  resume();
  expect(result.current.reconnectTick).toBe(0);
});

test("a cancelled countdown cannot be revived by returning to the app", () => {
  vi.useFakeTimers();
  const status = { current: vi.fn() };
  const { result } = renderHook(() => useTerminalReconnect(true, status));
  const schedule = () => act(() => { result.current.scheduleReconnect({ write: vi.fn() }); });
  schedule();
  act(() => vi.advanceTimersByTime(1000));
  schedule();
  expect(result.current.secondsLeft).toBe(2);
  act(() => vi.advanceTimersByTime(1000));
  expect(result.current.secondsLeft).toBe(1);
  act(() => result.current.cancelRetry());
  expect(result.current.secondsLeft).toBe(0);
  expect(status.current).toHaveBeenLastCalledWith("closed");
  act(() => vi.runAllTimers());
  resume();
  expect(result.current.reconnectTick).toBe(1);
});

test("network restoration wakes a pending retry once and respects cancellation", () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useTerminalReconnect(true, { current: vi.fn() }));
  const online = () => act(() => window.dispatchEvent(new Event("online")));
  const schedule = () => act(() => { result.current.scheduleReconnect({ write: vi.fn() }); });
  schedule();
  online();
  online();
  act(() => vi.runAllTimers());
  expect(result.current.reconnectTick).toBe(1);
  schedule();
  act(() => result.current.cancelRetry());
  online();
  expect(result.current.reconnectTick).toBe(1);
});
