import { tr } from "../lib/i18n.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { invoke } from "../lib/platform";
import { directoryPathVisible } from "../lib/directoryFilter";
import type { DirectoryFilter } from "../lib/directoryFilter";
import { errorMessage } from "../lib/error";
import type { SearchHit } from "../lib/types";
import { Icon } from "./Icon";
import { ModalDialog } from "./ModalDialog";

type SearchResult = { hits: SearchHit[]; partial: boolean };
type SearchState =
  | { type: "idle" | "loading" }
  | { type: "error"; message: string }
  | ({ type: "done" } & SearchResult);

export function DirectorySearchDialog({
  sessionId,
  root,
  filter,
  onOpen,
  onClose,
}: {
  sessionId: string;
  root: string;
  filter: DirectoryFilter;
  onOpen: (hit: SearchHit) => void;
  onClose: () => void;
}) {
  const requestId = useRef(0);
  const [content, setContent] = useState(false);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<SearchState>({ type: "idle" });
  const hits = state.type === "done" ? state.hits : [];

  useLayoutEffect(() => {
    return () => { requestId.current++; };
  }, []);

  const search = async () => {
    const term = query.trim();
    if (!term || state.type === "loading") return;
    const request = ++requestId.current;
    setState({ type: "loading" });
    try {
      if (content) {
        const raw = await invoke<string>("host_operation", { sessionId, action: "search", target: root, query: term });
        if (request !== requestId.current) return;
        const paths = raw.split("\0").slice(0, -1).filter(path => directoryPathVisible(path, root, filter));
        setState({ type: "done", hits: paths.slice(0, 300).map(path => ({ path, kind: "file" })),
          partial: paths.length > 300 || raw.length >= 262144 || (!!raw && !raw.endsWith("\0")) });
        return;
      }
      const result = await invoke<SearchResult>("search_remote", { sessionId, root, query: term, filter });
      if (request === requestId.current) setState({ type: "done", ...result });
    } catch (reason) {
      if (request === requestId.current) setState({ type: "error", message: errorMessage(reason) });
    }
  };

  return (
    <ModalDialog className="directory-search-modal" label={tr("搜索文件名")} onCancel={onClose}>
        <header className="modal-head">
          <h2>{content ? tr("搜索文件内容") : tr("搜索文件名")}</h2>
          <label><input type="checkbox" checked={content} onChange={e => {
            requestId.current++;
            setContent(e.target.checked);
            setState({ type: "idle" });
          }} /> {tr("文件内容")}</label>
          <button className="icon-btn" type="button" aria-label={tr("关闭搜索")} title={tr("关闭搜索")} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="directory-search-controls">
          <form
            className="directory-search-form"
            onSubmit={(event) => {
              event.preventDefault();
              void search();
            }}
          >
            <div className="directory-search-input">
              <Icon name="search" size={15} />
              <input
                data-initial-focus=""
                className="input"
                value={query}
                aria-label={content ? tr("文件内容") : tr("文件名")}
                placeholder={content ? tr("输入要查找的文本") : tr("输入文件或文件夹名称")}
                autoComplete="off"
                spellCheck={false}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown" || event.nativeEvent.isComposing) return;
                  const first = event.currentTarget.closest("dialog")?.querySelector<HTMLButtonElement>(".directory-search-hit");
                  if (first) {
                    event.preventDefault();
                    first.focus();
                  }
                }}
                onChange={(event) => {
                  requestId.current++;
                  setQuery(event.target.value);
                  setState({ type: "idle" });
                }}
              />
            </div>
            <button className="btn primary" type="submit" disabled={!query.trim() || state.type === "loading"}>
              {state.type === "loading" ? tr("搜索中…") : tr("搜索")}
            </button>
          </form>
          <div className="directory-search-scope">
            <span>{content ? tr("同一文件系统内的文本文件，最大 2 MB，区分大小写") : tr("搜索此目录及其子目录")}</span>
            <span className="mono" title={root}>{root}</span>
          </div>
        </div>

        {state.type === "done" && hits.length > 0 && (
          <div className="directory-search-count" role="status">
            {state.partial ? tr("仅列出部分结果 · {0} 项", hits.length) : tr("找到 {0} 项", hits.length)}
          </div>
        )}
        <div className="directory-search-results" onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          const results = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
          const index = results.findIndex((item) => item === event.target);
          if (index < 0) return;
          event.preventDefault();
          results[index + (event.key === "ArrowUp" ? -1 : 1)]?.focus();
        }}>
          {state.type === "loading" && <div className="tree-empty" role="status">{tr("正在搜索…")}</div>}
          {state.type === "error" && <div className="tree-empty directory-search-error" role="alert">{tr("搜索失败：")}{state.message}</div>}
          {state.type === "done" && hits.length === 0 && (
            <div className="tree-empty" role="status">
              {state.partial ? tr("仅搜索了部分目录，已检查的范围内没有匹配项") : tr("没有匹配的文件或文件夹")}
            </div>
          )}
          {hits.map((hit) => {
            const index = hit.path.lastIndexOf("/");
            const name = hit.path.slice(index + 1);
            const dir = index === -1 ? "." : hit.path.slice(0, index) || "/";
            return (
              <button
                className="directory-search-hit"
                key={hit.path}
                type="button"
                title={hit.path}
                onClick={() => onOpen(hit)}
              >
                <Icon name={hit.kind === "dir" ? "folder" : "file"} size={17} />
                <span className="directory-search-entry">
                  <span>{name}</span>
                  <span className="mono">{dir}</span>
                </span>
                <Icon name="chevronRight" size={13} />
              </button>
            );
          })}
        </div>
    </ModalDialog>
  );
}
