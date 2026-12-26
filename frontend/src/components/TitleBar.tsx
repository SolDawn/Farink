import { tr } from "../lib/i18n.ts";
import { useEffect, useState, type ReactNode } from "react";
import { hasNativeHost, isHarmony, isMac, getCurrentWindow, invoke } from "../lib/platform";
import { errorMessage } from "../lib/error";
import type { ToastLevel } from "../lib/types";
import { Icon } from "./Icon";

interface TitleBarProps {
  updateIndicator?: ReactNode;
  transferIndicator?: ReactNode;
  onNotify: (message: string, level?: ToastLevel) => void;
  onQuickSwitch?: () => void;
  onOpenSettings: () => void;
  onRequestClose: () => void;
}

export function TitleBar({ updateIndicator, transferIndicator, onNotify, onQuickSwitch, onOpenSettings, onRequestClose }: TitleBarProps) {
  const [windowState, setWindowState] = useState({ custom: false, maximized: false });
  useEffect(() => {
    if (!isHarmony) return;
    const update = (event: Event) => {
      setWindowState((event as CustomEvent<typeof windowState>).detail);
    };
    window.addEventListener("farink-window-state", update);
    void invoke<typeof windowState>("window_state").then(setWindowState).catch(() => {});
    return () => window.removeEventListener("farink-window-state", update);
  }, []);

  const control = async (action: "minimize" | "maximize") => {
    if (!hasNativeHost) {
      onNotify(tr("窗口控制仅在桌面端可用"), "warn");
      return;
    }
    try {
      if (isHarmony) {
        await invoke(action === "minimize" ? "window_minimize" : "window_toggle_maximize");
      } else {
        const win = getCurrentWindow();
        if (action === "minimize") await win.minimize();
        else await win.toggleMaximize();
      }
    } catch (error) {
      onNotify(errorMessage(error), "error");
    }
  };

  return (
    <header className="titlebar">
      <div className="tb-brand">
        <span className="tb-logo" aria-hidden="true" />
        <span className="tb-name">Farink</span>
      </div>

      <div className="tb-drag" data-tauri-drag-region onDoubleClick={() => {
        if (!isHarmony) void control("maximize");
      }} />

      <div className="tb-actions">
        {updateIndicator}
        {transferIndicator}
        <button className="tb-btn" type="button" aria-label={tr("快速切换")}
          title={tr("快速切换 ({0})", isMac ? "⌘K" : "Ctrl+K")}
          aria-keyshortcuts={isMac ? "Meta+K" : "Control+K Meta+K"}
          disabled={!onQuickSwitch} onClick={onQuickSwitch}>
          <Icon name="search" size={13} />
        </button>
        <button
          className="tb-btn"
          type="button"
          aria-label={tr("设置")}
          title={tr("设置")}
          onClick={onOpenSettings}
        >
          <Icon name="settings" size={13} />
        </button>
        {(!isHarmony || windowState.custom) && <>
          <button className="tb-btn" type="button" aria-label={tr("最小化")} onClick={() => control("minimize")}>
            <Icon name="minimize" size={13} />
          </button>
          <button className="tb-btn" type="button" aria-label={windowState.maximized ? tr("还原") : tr("最大化")}
            onClick={() => control("maximize")}>
            <Icon name={windowState.maximized ? "copy" : "maximize"} size={11} />
          </button>
          <button className="tb-btn close" type="button" aria-label={tr("关闭")} onClick={onRequestClose}>
            <Icon name="close" size={13} />
          </button>
        </>}
      </div>
    </header>
  );
}
