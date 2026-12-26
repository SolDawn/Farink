import { tr } from "../lib/i18n.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { describeError } from "../lib/error";
import type { PreviewFormat } from "../lib/fileFormat";
import { filterLog, type LogLevel } from "../lib/logFilter";
import { invoke } from "../lib/platform";
import { FileSyntax, MAX_HIGHLIGHT_LENGTH } from "./FileSyntax";
import { Icon } from "./Icon";

interface Cursor {
  offset: number;
  anchor: string;
  modified: number | null;
}

interface Chunk {
  cursor: Cursor;
  text: string;
  reset: boolean;
  skipped: boolean;
}

const POLL_INTERVAL = 1000;
const RETRY_INTERVAL = 3000;
const EMPTY_BUFFER = { text: "", lines: 0, resets: 0 };

function updateBuffer(buffer: typeof EMPTY_BUFFER, chunk: Chunk) {
  const text = chunk.reset ? chunk.text : buffer.text + chunk.text;
  const excess = text.length - MAX_HIGHLIGHT_LENGTH;
  const nextLine = excess > 0 ? text.indexOf("\n", excess - 1) : -1;
  let start = nextLine >= 0 && nextLine - excess < 1024 ? nextLine + 1 : Math.max(0, excess);
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return {
    text: text.slice(start),
    lines: buffer.lines + (chunk.reset ? 0 : chunk.text.match(/\n/g)?.length ?? 0),
    resets: buffer.resets + Number(chunk.reset),
  };
}

export function LiveFilePreview({ sessionId, path, visible, format, query, level, onClearFilter }: {
  sessionId: string | null;
  path: string;
  visible: boolean;
  format: PreviewFormat;
  query: string;
  level: LogLevel | "";
  onClearFilter: () => void;
}) {
  const cursor = useRef<Cursor | null>(null);
  const inFlight = useRef(false);
  const scroller = useRef<HTMLPreElement>(null);
  const [buffer, setBuffer] = useState(EMPTY_BUFFER);
  const [frozen, setFrozen] = useState<typeof EMPTY_BUFFER | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const display = frozen ?? buffer;
  const filtered = useMemo(() => query || level ? filterLog(display.text, query, level, format === "jsonl") : null,
    [display.text, query, level, format]);

  useEffect(() => {
    if (!visible || !sessionId) return;
    let disposed = false;
    let timer: number | undefined;
    const poll = async () => {
      if (disposed) return;
      if (inFlight.current) {
        timer = window.setTimeout(poll, POLL_INTERVAL);
        return;
      }
      let delay = POLL_INTERVAL;
      inFlight.current = true;
      try {
        const previous = cursor.current;
        const chunk = await invoke<Chunk>("read_live_remote_file", { sessionId, path, cursor: previous });
        if (disposed) return;
        cursor.current = chunk.cursor;
        if (chunk.reset || chunk.text) {
          setBuffer((current) => updateBuffer(current, chunk));
        }
        if (previous && chunk.reset) {
          setNotice(chunk.skipped ? tr("新增内容较多，已跳到文件末尾。") : tr("文件已变更，已重新读取末尾。"));
        }
        setLoaded(true);
        setError("");
      } catch (failure) {
        if (!disposed) setError(describeError(failure).message);
        delay = RETRY_INTERVAL;
      } finally {
        inFlight.current = false;
        if (!disposed) timer = window.setTimeout(poll, delay);
      }
    };
    void poll();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [path, sessionId, visible]);

  useLayoutEffect(() => {
    const target = scroller.current;
    if (!target || !visible) return;
    if (!frozen) target.scrollTop = target.scrollHeight;
  }, [buffer, frozen, visible, filtered]);

  useLayoutEffect(() => {
    if (frozen) scroller.current?.scrollTo(0, 0);
  }, [query, level]);

  const newLines = frozen ? buffer.lines - frozen.lines : 0;
  const resetWhilePaused = frozen !== null && frozen.resets !== buffer.resets;

  return (
    <div className="file-document-body">
      {!sessionId && <div className="file-document-notice" role="status">{tr("等待重新连接…")}</div>}
      {sessionId && error && <div className="file-document-notice is-error" role="status">{error}{tr("。正在重试。")}</div>}
      {sessionId && !error && !frozen && notice && <div className="file-document-notice" role="status">{notice}</div>}
      <pre ref={scroller} className="preview-text file-syntax live-file-text" aria-label={tr("实时文件预览")} tabIndex={0}
        onScroll={(event) => {
          const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
          if (!clientHeight || frozen && scrollHeight <= clientHeight + 8) return;
          if (scrollHeight - clientHeight - scrollTop <= 8) setFrozen(null);
          else setFrozen((current) => current ?? buffer);
        }}>
        <code data-file-find=""><FileSyntax language={format} text={filtered?.text ?? display.text} /></code>
      </pre>
      {!loaded && !!sessionId && !error && <div className="live-file-tools" role="status">{tr("正在读取文件末尾…")}</div>}
      {loaded && <div className="live-file-tools">
        {filtered && <span className="live-file-filter-status">
          {filtered.count} / {filtered.total} {tr("行")}
          <button className="btn ghost small" type="button" onClick={onClearFilter}>{tr("清除筛选")}</button>
        </span>}
        <span>{frozen ? tr("已暂停跟随") : tr("跟随末尾")}</span>
        {frozen && <button className="btn ghost small" type="button" onClick={() => setFrozen(null)}>
          <Icon name="chevronDown" size={13} />
          {resetWhilePaused ? tr("有新的内容 · ") : newLines > 0 ? tr("有 {0} 行新内容 · ", newLines) : ""}{tr("跳到最新")}
        </button>}
      </div>}
    </div>
  );
}
