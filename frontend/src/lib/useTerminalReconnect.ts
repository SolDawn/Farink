import { tr } from "./i18n.ts";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { SessionStatus } from "../components/TerminalTabs";

const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000];

// A foreground event can only wake this PTY's scheduled retry. It cannot
// start a new connection, reset the budget or revive an exited shell.
export function useTerminalReconnect(enabled: boolean, status: RefObject<(value: SessionStatus) => void>) {
  const allowed = useRef(enabled);
  allowed.current = enabled;
  const attemptsRef = useRef(0);
  const pending = useRef<{ timer: number; ticker: number; due: number } | null>(null);
  const [reconnectTick, setReconnectTick] = useState(0);

  const [secondsLeft, setSecondsLeft] = useState(0);
  const cancel = () => {
    if (!pending.current) return;
    window.clearTimeout(pending.current.timer);
    window.clearInterval(pending.current.ticker);
    setSecondsLeft(0);
    pending.current = null;
  };
  const resetReconnect = () => {
    cancel();
    attemptsRef.current = 0;
  };
  const retry = () => {
    if (!pending.current) return;
    cancel();
    if (allowed.current) setReconnectTick((value) => value + 1);
    else status.current("closed");
  };

  useEffect(() => {
    if (!enabled && pending.current) retry();
  }, [enabled]);

  useEffect(() => {
    const onResume = () => {
      if (pending.current && Date.now() >= pending.current.due) retry();
    };
    window.addEventListener("farink-resume", onResume);
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("farink-resume", onResume);
      window.removeEventListener("online", retry);
      cancel();
    };
  }, []);

  const scheduleReconnect = (term: { write: (message: string) => void }) => {
    if (pending.current) return true;
    const attempt = attemptsRef.current;
    if (!allowed.current || attempt >= RECONNECT_DELAYS.length) return false;
    const delay = RECONNECT_DELAYS[attempt];
    attemptsRef.current = attempt + 1;
    term.write(
      tr("\r\n\u001b[90m[连接已断开，{0} 秒后自动重连（第 {1}/{2} 次）]\u001b[0m\r\n", Math.round(delay / 1000), attempt + 1, RECONNECT_DELAYS.length)
    );
    status.current("reconnecting");
    const due = Date.now() + delay;
    const tick = () => setSecondsLeft(Math.max(1, Math.ceil((due - Date.now()) / 1000)));
    tick();
    pending.current = { timer: window.setTimeout(retry, delay), ticker: window.setInterval(tick, 1000), due };
    return true;
  };
  const cancelRetry = () => {
    if (!pending.current) return;
    resetReconnect();
    status.current("closed");
  };
  return { attemptsRef, reconnectTick, scheduleReconnect, resetReconnect, secondsLeft, cancelRetry };
}
