import { tr } from "../lib/i18n.ts";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon } from "./Icon";

export interface QuickSwitchEntry {
  id: string;
  connectionId: string;
  tabId?: number;
  title: string;
  detail: string;
  kind: "host" | "session" | "terminal" | "file";
}

export interface WorkspaceSwitcher {
  targets?: (visibleOnly?: boolean) => import("./CommandBroadcast").BroadcastTarget[];
  unsavedFiles: () => string[];
  pendingTransfers: () => number;
  tabs: () => { id: number; title: string; kind?: "terminal" | "file"; path?: string }[];
  activateTab: (id: number) => void;
}

const kinds = { get host() { return tr("连接主机"); }, get session() { return tr("活动会话"); }, get terminal() { return tr("终端"); }, get file() { return tr("文件"); } };

export function QuickSwitch({ entries, onClose, onSelect }: {
  entries: QuickSwitchEntry[];
  onClose: () => void;
  onSelect: (entry: QuickSwitchEntry) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const results = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return entries.filter((entry) => {
      const searchable = (entry.title + " " + entry.detail + " " + kinds[entry.kind]).toLowerCase();
      return words.every((word) => searchable.includes(word));
    });
  }, [entries, query]);
  const selected = Math.min(index, results.length - 1);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    input.current?.focus();
    return () => element.close();
  }, []);

  useEffect(() => {
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const handleKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (results.length) setIndex((selected + step + results.length) % results.length);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing && event.target === input.current) {
      event.preventDefault();
      if (results[selected]) onSelect(results[selected]);
    }
  };

  return (
    <dialog ref={dialog} className="modal quick-switch" aria-label={tr("快速切换")}
      onKeyDown={handleKey}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="quick-switch-input">
        <Icon name="search" size={17} />
        <input ref={input} role="combobox" aria-label={tr("搜索连接与标签页")}
          aria-expanded="true" aria-controls="quick-switch-results"
          aria-activedescendant={selected >= 0 ? "quick-switch-option-" + selected : undefined}
          value={query} placeholder={tr("搜索连接与标签页")}
          onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
        />
        <button className="icon-btn small" type="button" onClick={onClose} aria-label={tr("关闭快速切换")}>
          <Icon name="close" size={14} />
        </button>
      </div>
      <div className="quick-switch-results" id="quick-switch-results" role="listbox" aria-label={tr("切换目标")}>
        {results.map((entry, position) => (
          <button key={entry.id} ref={position === selected ? activeRow : undefined}
            id={"quick-switch-option-" + position} role="option" aria-selected={position === selected}
            type="button" tabIndex={-1} onClick={() => onSelect(entry)}>
            <Icon name={entry.kind === "file" ? "file" : entry.kind === "terminal" ? "terminal" : "server"} size={16} />
            <span><strong>{entry.title}</strong><small>{entry.detail}</small></span>
            <small className="quick-switch-kind">{kinds[entry.kind]}</small>
          </button>
        ))}
        {!results.length && <div className="quick-switch-empty" role="status">{tr("没有匹配的连接或标签页")}</div>}
      </div>
    </dialog>
  );
}
