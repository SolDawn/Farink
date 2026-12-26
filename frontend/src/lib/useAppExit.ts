import { getLanguage, tr } from "./i18n.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushDraftBackups } from "./draftRecovery";
import { errorMessage } from "./error";
import { getCurrentWindow, hasNativeHost, invoke, isHarmony } from "./platform";

export function useAppExit(closeToBackground: boolean) {
  const [closeAsk, setCloseAsk] = useState(false);
  const [closeError, setCloseError] = useState("");
  const [discardExit, setDiscardExit] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [backgroundPending, setBackgroundPending] = useState(false);
  const pending = useRef(false);
  const dismissClose = useCallback(() => {
    if (pending.current) return;
    setCloseAsk(false);
    setCloseError("");
    setDiscardExit(false);
  }, []);
  const openCloseDialog = useCallback(() => {
    if (pending.current) return;
    setCloseError("");
    setDiscardExit(false);
    setCloseAsk(true);
  }, []);
  const hideInBackground = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setBackgroundPending(true);
    setCloseError("");
    setDiscardExit(false);
    try {
      await invoke("window_background", { language: getLanguage() });
      setCloseAsk(false);
    } catch (error) {
      setCloseError(tr("切换到后台失败：") + errorMessage(error));
      setCloseAsk(true);
    } finally {
      pending.current = false;
      setBackgroundPending(false);
    }
  }, []);
  const requestClose = useCallback(() => {
    if (isHarmony || !closeToBackground) openCloseDialog();
    else void hideInBackground();
  }, [closeToBackground, hideInBackground, openCloseDialog]);

  const exitApp = useCallback(async (discardDrafts = false) => {
    if (pending.current) return;
    pending.current = true;
    setExiting(true);
    setCloseError("");
    setDiscardExit(false);
    let backingUp = !discardDrafts;
    try {
      if (backingUp) await flushDraftBackups();
      backingUp = false;
      await invoke("exit_app");
    } catch (error) {
      // Tray / system quit can arrive without an existing dialog.
      setCloseError((backingUp ? tr("本地草稿未能保存：") : tr("退出失败：")) + errorMessage(error));
      setDiscardExit(backingUp);
      setCloseAsk(true);
      setExiting(false);
      pending.current = false;
    }
  }, []);

  // 系统窗口按钮和应用标题栏共用关闭行为。
  useEffect(() => {
    if (!hasNativeHost) return;
    if (isHarmony) {
      window.addEventListener("farink-window-close", requestClose);
      return () => window.removeEventListener("farink-window-close", requestClose);
    }
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const register = (listener: Promise<() => void>) => {
      void listener.then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      }).catch((error) => console.warn(tr("无法监听窗口事件"), error));
    };
    const appWindow = getCurrentWindow();
    register(appWindow.onCloseRequested((event) => {
      event.preventDefault();
      requestClose();
    }));
    register(appWindow.listen("farink-request-exit", () => { void exitApp(); }));
    return () => {
      disposed = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [requestClose, exitApp]);

  return { closeAsk, closeError, discardExit, exiting, backgroundPending, openCloseDialog,
    dismissClose, hideInBackground, requestClose, exitApp };
}
