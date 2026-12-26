import { tr } from "../lib/i18n.ts";
import { useRef, useState } from "react";
import type { DirListing, FsEntry, LocalRoot } from "../lib/types";
import { formatSize } from "../lib/fs";
import { Icon } from "./Icon";

interface FilePaneProps {
  remote?: boolean;
  selectionOnly?: boolean;
  listing: DirListing | null;
  loading: boolean;
  error: string;
  selected: FsEntry[];
  directoriesOnly?: boolean;
  onSelect: (entries: FsEntry[]) => void;
  onOpen: (path: string) => void;
  onUp: () => void;
  onRefresh: () => void;
  roots: LocalRoot[];
  activeRoot?: string | null;
  onOpenRoot?: (path: string) => void;
  onAuthorizeRoots?: () => void;
  authorizingRoots?: boolean;
  onJump: (path: string) => void;
  onCreateFolder?: () => void;
}

export function FilePane({
  remote = false, selectionOnly = false,
  listing,
  loading,
  error,
  selected,
  directoriesOnly = false,
  onSelect,
  onOpen,
  onUp,
  onRefresh,
  roots,
  activeRoot,
  onOpenRoot,
  onAuthorizeRoots,
  authorizingRoots,
  onJump,
  onCreateFolder,
}: FilePaneProps) {
  const side = remote ? tr("远程") : tr("本机");
  const [draft, setDraft] = useState<string | null>(null);
  const location = listing?.path ?? "";
  const pathValue = draft ?? location;
  const anchor = useRef<{ location: string; path: string } | null>(null);
  const selectedPaths = new Set(selected.map((entry) => entry.path));
  const entries = listing?.entries.filter((entry) => directoriesOnly ? entry.kind === "dir" : entry.kind !== "special") ?? [];

  const selectRow = (entry: FsEntry, extend: boolean, toggle: boolean) => {
    if (extend && anchor.current?.location === location) {
      const first = entries.findIndex((candidate) => candidate.path === anchor.current?.path);
      const last = entries.indexOf(entry);
      if (first >= 0 && last >= 0) {
        const range = new Set(entries.slice(Math.min(first, last), Math.max(first, last) + 1).map((item) => item.path));
        onSelect(entries.filter((item) => range.has(item.path) || toggle && selectedPaths.has(item.path)));
        return;
      }
    }
    anchor.current = { location, path: entry.path };
    onSelect(!toggle ? [entry] : selectedPaths.has(entry.path)
      ? selected.filter((item) => item.path !== entry.path)
      : [...selected, entry]);
  };

  const openRow = (entry: FsEntry) => {
    if (entry.kind === "dir") onOpen(entry.path);
  };

  return (
    <div className="ft-pane">
      <div className="ft-pane-head">
        <span className="ft-pane-title">
          <Icon name="folder" size={13} />
          {side}{selectionOnly && tr(" · 已选项目")}
        </span>
        <div className="ft-pane-tools">
          {onCreateFolder && (
            <button className="icon-btn small" type="button" aria-label={tr("新建本机文件夹")} title={tr("新建文件夹")} onClick={onCreateFolder}>
              <Icon name="plus" size={13} />
            </button>
          )}
          <button className="icon-btn small" type="button" aria-label={selectionOnly ? tr("浏览远程目录") : tr("刷新") + side + tr("目录")} title={selectionOnly ? tr("浏览远程目录") : tr("刷新")} onClick={onRefresh}>
            <Icon name={selectionOnly ? "folderOpen" : "refresh"} size={13} />
          </button>
          <button
            className="icon-btn small"
            type="button"
            aria-label={side + tr("返回上一级")}
            disabled={!listing?.parent}
            onClick={onUp}
          >
            <Icon name="arrowLeft" size={13} />
          </button>
        </div>
      </div>
      <div className="ft-path">
        <Icon name="folder" size={12} />
        <input
          className="ft-path-input"
          type="text"
          value={pathValue}
          disabled={loading && !listing}
          spellCheck={false}
          autoComplete="off"
          aria-label={side + tr("路径，回车跳转")}
          title={location}
          placeholder={loading ? tr("加载中…") : tr("输入目录后回车跳转")}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={() => setDraft(location)}
          onBlur={() => setDraft(null)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              const next = draft ?? location;
              setDraft(null);
              event.currentTarget.blur();
              onJump(next);
            } else if (event.key === "Escape") {
              event.stopPropagation();
              setDraft(null);
              event.currentTarget.blur();
            }
          }}
        />
      </div>
      <div className="ft-pane-body">
        {(roots.length > 0 || onAuthorizeRoots) && (
          <aside className="ft-roots">
            {roots.map((root) => (
              <button
                key={`${root.kind}:${root.path}`}
                className={`ft-root ${activeRoot === root.path ? "is-active" : ""}`}
                type="button"
                title={root.path}
                onClick={() => onOpenRoot?.(root.path)}
              >
                <Icon
                  name={
                    root.kind === "drive"
                      ? "disk"
                      : root.kind === "home"
                        ? "folderOpen"
                        : "folder"
                  }
                  size={13}
                />
                <span>{root.name}</span>
              </button>
            ))}
            {onAuthorizeRoots && (
              <button className="ft-root" type="button" disabled={authorizingRoots} onClick={onAuthorizeRoots}>
                <Icon name="plus" size={13} />
                <span>{tr("本机目录")}</span>
              </button>
            )}
          </aside>
        )}
        <div
          className="ft-list"
          role="listbox"
          aria-label={side + tr("文件列表")}
          aria-multiselectable={!directoriesOnly}
          tabIndex={0}
          onKeyDown={(event) => {
            if (!directoriesOnly && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && !loading && !error) {
              event.preventDefault();
              onSelect(entries);
            }
          }}
        >
        {loading && <div className="ft-empty">{tr("正在读取目录…")}</div>}
        {!loading && error && <div className="ft-empty" role="alert">{error}</div>}
        {!loading &&
          !error &&
          entries.map((entry) => (
            <div
              key={entry.path}
              className={`ft-row ${entry.kind === "dir" ? "is-dir" : ""} ${
                selectedPaths.has(entry.path) ? "is-selected" : ""
              }`}
              role="option"
              aria-selected={selectedPaths.has(entry.path)}
              tabIndex={0}
              onClick={(event) => {
                if (directoriesOnly) openRow(entry);
                else selectRow(entry, event.shiftKey, event.ctrlKey || event.metaKey);
              }}
              onDoubleClick={(event) => {
                if (!directoriesOnly && !event.shiftKey && !event.ctrlKey && !event.metaKey) openRow(entry);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  if (event.key === "Enter" || directoriesOnly) openRow(entry);
                  else selectRow(entry, event.shiftKey, true);
                }
              }}
            >
              <Icon
                name={entry.kind === "dir" ? "folder" : entry.kind === "link" ? "external" : "file"}
                size={14}
              />
              <span className="ft-name">{entry.name}</span>
              <span className="ft-size">
                {entry.kind === "dir" ? "" : formatSize(entry.size)}
              </span>
            </div>
          ))}
        {!loading && !error && listing && entries.length === 0 && (
          <div className="ft-empty">{directoriesOnly ? tr("没有子目录") : tr("目录为空")}</div>
        )}
        </div>
      </div>
    </div>
  );
}
