import { tr, useLanguage } from "../lib/i18n.ts";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke, writeText } from "../lib/platform";
import { format, visit } from "jsonc-parser";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileSyntax } from "./FileSyntax";
import { firstInvalidJsonLine, type PreviewFormat } from "../lib/fileFormat";
import type { ToastLevel } from "../lib/types";
import { Icon } from "./Icon";
import "../styles/fileSource.css";

function formatJson(source: string) {
  if (source.length > 512 * 1024) {
    return { text: source, note: tr("文件较大，已显示 JSON 原文。") };
  }
  const text = source.replace(/^\uFEFF/, "");
  let invalid = false;
  let depth = 0;
  const enter = () => {
    if (++depth > 128) throw new RangeError("JSON nesting");
  };
  const leave = () => { depth--; };
  try {
    visit(text, {
      onObjectBegin: enter,
      onArrayBegin: enter,
      onObjectEnd: leave,
      onArrayEnd: leave,
      onError: () => { invalid = true; },
    }, { allowTrailingComma: true });
    if (invalid) return { text: source, note: tr("JSON 格式有误，已显示原文。") };

    const edits = format(text, undefined, { insertSpaces: true, tabSize: 2 });
    const parts: string[] = [];
    let offset = 0;
    let length = text.length;
    for (const edit of edits) {
      length += edit.content.length - edit.length;
      if (length > 2 * 1024 * 1024) throw new RangeError("Formatted JSON size");
      parts.push(text.slice(offset, edit.offset), edit.content);
      offset = edit.offset + edit.length;
    }
    parts.push(text.slice(offset));
    return { text: parts.join(""), note: "" };
  } catch {
    return { text: source, note: tr("无法格式化此 JSON，已显示原文。") };
  }
}

const RECORDS_PER_PAGE = 200;

function JsonLinesPreview({ text, truncated, startsMidLine, matchOffset, findRequest, onNotify }: {
  text: string;
  truncated: boolean;
  startsMidLine?: boolean;
  matchOffset?: number;
  findRequest?: object;
  onNotify?: (message: string, level?: ToastLevel) => void;
}) {
  const records = useMemo(() => {
    let offset = 0;
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line, index) => {
      const record = { line, offset, number: index + 1 };
      offset += line.length + 1;
      return record;
    });
  }, [text]);
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lastPage = Math.max(0, Math.ceil(records.length / RECORDS_PER_PAGE) - 1);
  const currentPage = Math.min(page, lastPage);
  const first = currentPage * RECORDS_PER_PAGE;
  const record = expanded === null ? undefined : records[expanded];
  const partialStart = startsMidLine ? 1 : 0;
  const partialEnd = truncated && !text.endsWith("\n") ? records.length : 0;
  const detail = useMemo(() => {
    if (!record) return "";
    if (record.number === partialStart || record.number === partialEnd || firstInvalidJsonLine(record.line, false) !== null) return record.line;
    return formatJson(record.line).text;
  }, [record, partialStart, partialEnd]);
  const invalid = useMemo(() => {
    if (!startsMidLine) return firstInvalidJsonLine(text, truncated);
    const newline = text.indexOf("\n");
    if (newline === -1) return null;
    const line = firstInvalidJsonLine(text.slice(newline + 1), truncated);
    return line === null ? null : line + 1;
  }, [text, truncated, startsMidLine]);

  useLayoutEffect(() => {
    if (matchOffset === undefined || matchOffset < 0) return;
    let low = 0;
    let high = records.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if (records[middle].offset <= matchOffset) low = middle;
      else high = middle - 1;
    }
    setPage(Math.floor(low / RECORDS_PER_PAGE));
  }, [records, matchOffset, findRequest]);
  useLayoutEffect(() => { scroller.current?.scrollTo(0, 0); }, [currentPage, text]);

  if (!records.length) return <div className="preview-empty">{tr("文件为空")}</div>;
  return <>
    {invalid !== null && <div className="preview-note" role="status">{tr("第")} {invalid} {tr("行无法解析为 JSON，已保留原文。")}</div>}
    <div ref={scroller} className="jsonl-records file-syntax" tabIndex={0} aria-label={tr("JSONL 记录")}>
      {records.slice(first, first + RECORDS_PER_PAGE).map(({ line, offset, number }) => {
        const index = number - 1;
        const open = expanded === index;
        const partial = number === partialStart || number === partialEnd;
        return <div className="jsonl-record" key={offset}>
          <div className="jsonl-record-row">
            <button className="icon-btn small" type="button" aria-label={tr("{0}第 {1} 行", open ? tr("收起") : tr("展开"), number)}
              aria-expanded={open} onClick={() => setExpanded(open ? null : index)}>
              <Icon name={open ? "chevronDown" : "chevronRight"} size={13} />
            </button>
            <span className="jsonl-record-number" aria-hidden="true">{number}</span>
            <code data-file-find="" data-file-offset={offset} onClick={() => {
              if (document.getSelection()?.isCollapsed !== false) setExpanded(open ? null : index);
            }}>
              {line.length <= 1024 ? <FileSyntax language="jsonl" text={line} /> : line}
            </code>
            {partial && <span className="jsonl-record-partial">{tr("部分记录")}</span>}
            <button className="icon-btn small jsonl-copy" type="button" aria-label={tr("复制第 {0} 行原文", number)}
              title={tr("复制原始记录")} onClick={() => {
                void writeText(line).then(
                  () => onNotify?.(tr("已复制原始记录"), "success"),
                  () => onNotify?.(tr("复制失败"), "error"),
                );
              }}><Icon name="copy" size={13} /></button>
          </div>
          {open && record && <pre className="jsonl-record-detail">
            <FileSyntax language="jsonl" text={detail} />
          </pre>}
        </div>;
      })}
    </div>
    {lastPage > 0 && <div className="jsonl-record-tools">
      <span>{first + 1}–{Math.min(first + RECORDS_PER_PAGE, records.length)} / {records.length} {tr("行")}</span>
      <button type="button" className="btn ghost small" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>{tr("上一页")}</button>
      <button type="button" className="btn ghost small" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>{tr("下一页")}</button>
    </div>}
  </>;
}

const FilePreviewContent = memo(function FilePreviewContent({
  text,
  format: view,
  truncated,
  startsMidLine,
  matchOffset,
  findRequest,
  onNotify,
}: {
  text: string;
  format: PreviewFormat;
  truncated: boolean;
  startsMidLine?: boolean;
  matchOffset?: number;
  findRequest?: object;
  onNotify?: (message: string, level?: ToastLevel) => void;
}) {
  useLanguage();
  if (view === "jsonl") {
    return <JsonLinesPreview {...{ text, truncated, startsMidLine, matchOffset, findRequest, onNotify }} />;
  }
  if (view === "markdown" && text.length > 128 * 1024) {
    return <>
      <div className="preview-note" role="status">{tr("文档较大，已显示 Markdown 原文。")}</div>
      <pre className="preview-text" tabIndex={0} data-file-find="">{text}</pre>
    </>;
  }
  if (view === "markdown") {
    return (
      <div className="preview-document file-syntax" tabIndex={0}>
        <article className="preview-markdown" data-file-find="blocks">
          <Markdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            components={{
              code: ({ className, children }) => {
                const language = className?.match(/^language-(\S+)/)?.[1]?.toLowerCase();
                const code = language && typeof children === "string"
                  ? <FileSyntax language={language} text={children} />
                  : children;
                return <code className={className}>{code}</code>;
              },
              a: ({ href, children }) => {
                if (!href || !/^https?:\/\//i.test(href)) return <span title={href}>{children}</span>;
                return (
                  <button
                    type="button"
                    className="preview-markdown-link"
                    title={href}
                    onClick={() => {
                      void invoke("open_external", { url: href }).catch(() =>
                        writeText(href).catch(() => undefined)
                      );
                    }}
                  >
                    {children}
                  </button>
                );
              },
              img: ({ alt }) => alt ? <span className="preview-image-alt">{alt}</span> : null,
              table: ({ children }) => <div className="preview-table" tabIndex={0}><table>{children}</table></div>,
            }}
          >
            {text}
          </Markdown>
        </article>
      </div>
    );
  }

  const preview = view === "json" && !truncated
    ? formatJson(text)
    : { text, note: "" };

  return (
    <>
      {preview.note && <div className="preview-note" role="status">{preview.note}</div>}
      <pre className="preview-text file-syntax" tabIndex={0}><code data-file-find=""><FileSyntax language={view} text={preview.text} /></code></pre>
    </>
  );
});

export default FilePreviewContent;
