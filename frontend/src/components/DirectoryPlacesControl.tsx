import { tr } from "../lib/i18n.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DirectoryPlaces } from "../lib/directoryPlaces";
import { Icon } from "./Icon";

interface DirectoryPlacesControlProps {
  places: DirectoryPlaces;
  currentPath: string;
  connected: boolean;
  onToggleFavorite: (path: string) => void;
  onNavigate: (path: string) => void;
  onClearRecent: () => void;
}

export function DirectoryPlacesControl({
  places, currentPath, connected, onToggleFavorite, onNavigate, onClearRecent,
}: DirectoryPlacesControlProps) {
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const favorite = places.favorites.includes(currentPath);
  const recent = places.recent.filter((path) => !places.favorites.includes(path));

  useLayoutEffect(() => {
    if (open) panel.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !control.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [open]);

  const choose = (path: string) => {
    setOpen(false);
    trigger.current?.focus();
    onNavigate(path);
  };

  return (
    <div ref={control} className="directory-places-control" onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={(event) => {
      if (!open || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }}>
      <button
        ref={trigger}
        className={`icon-btn small${open ? " is-on" : ""}`}
        type="button"
        aria-label={tr("目录收藏和最近访问")}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={tr("目录收藏和最近访问")}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="star" size={14} className={favorite ? "is-filled" : undefined} />
      </button>

      {open && (
        <div ref={panel} className="directory-places-popover" role="dialog" aria-label={tr("目录位置")}>
          {currentPath && (
            <button className="directory-places-action" type="button" onClick={() => onToggleFavorite(currentPath)}>
              <Icon name="star" size={13} className={favorite ? "is-filled" : undefined} />
              {favorite ? tr("取消收藏当前目录") : tr("收藏当前目录")}
            </button>
          )}
          {places.favorites.length > 0 && (
            <section aria-label={tr("收藏")}>
              <div className="directory-places-heading">{tr("收藏")}</div>
              {places.favorites.map((path) => (
                <div className="directory-places-row" key={path}>
                  <button className="directory-places-path" type="button" title={path}
                    disabled={!connected} onClick={() => choose(path)}>{path}</button>
                  <button className="icon-btn small" type="button" title={tr("取消收藏")}
                    aria-label={tr("取消收藏 {0}", path)} onClick={() => {
                      onToggleFavorite(path);
                      trigger.current?.focus();
                    }}>
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ))}
            </section>
          )}
          {recent.length > 0 && (
            <section aria-label={tr("最近访问")}>
              <div className="directory-places-heading">
                <span>{tr("最近访问")}</span>
                <button className="directory-places-clear" type="button" onClick={() => {
                  onClearRecent();
                  trigger.current?.focus();
                }}>{tr("清除")}</button>
              </div>
              {recent.map((path) => (
                <div className="directory-places-row" key={path}>
                  <button className="directory-places-path" type="button" title={path}
                    disabled={!connected} onClick={() => choose(path)}>{path}</button>
                </div>
              ))}
            </section>
          )}
          {places.favorites.length === 0 && recent.length === 0 && (
            <p className="directory-places-empty">{tr("还没有收藏或最近访问的目录。")}</p>
          )}
        </div>
      )}
    </div>
  );
}
