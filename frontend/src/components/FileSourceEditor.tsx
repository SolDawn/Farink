import { tr } from "../lib/i18n.ts";
import { useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { PreviewFormat } from "../lib/fileFormat";
import type { lineMarks } from "../lib/fileDiff";
import { sourceIndent } from "../lib/fileIndent";
import { FileSyntax, MAX_HIGHLIGHT_LENGTH } from "./FileSyntax";
import "../styles/fileSource.css";

const TOP_PADDING = 12;
const indentUnit = (format: PreviewFormat) => {
  if (format === "makefile" || format === "go" || format === "text") return "\t";
  return format === "python" || format === "rust" || format === "powershell" ? "    " : "  ";
};

interface Props {
  fontSize?: number;
  text: string;
  onChange: (text: string) => void;
  format: PreviewFormat;
  readOnly?: boolean;
  textareaRef?: Ref<HTMLTextAreaElement>;
  label?: string;
  searching?: boolean;
  marks?: ReturnType<typeof lineMarks>;
}

export function scrollEditorToLine(field: HTMLTextAreaElement | null, line: number) {
  if (!field) return;
  const height = parseFloat(getComputedStyle(field).lineHeight) || 22;
  field.scrollTop = (line - 2) * height + TOP_PADDING;
}

export function FileSourceEditor({ fontSize = 13, text, onChange, format, readOnly, textareaRef, label, searching, marks }: Props) {
  const lineHeight = Math.round(fontSize * 1.7);
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLPreElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);
  const [composing, setComposing] = useState(false);
  const releaseTab = useRef(false);
  const deferredText = useDeferredValue(text);
  const highlight = !composing && format !== "text" && text.length <= MAX_HIGHLIGHT_LENGTH &&
    (text.length < 8 * 1024 || deferredText === text);
  const painted = highlight || !!searching;

  const lineCount = useMemo(() => {
    let count = 1;
    for (let line = text.indexOf("\n"); line !== -1; line = text.indexOf("\n", line + 1)) count++;
    return count;
  }, [text]);
  const first = Math.min(lineCount, 1 + Math.floor(scrollTop / lineHeight));
  const count = Math.min(lineCount - first + 1, Math.ceil(height / lineHeight) + 2);
  const setInput = useCallback((element: HTMLTextAreaElement | null) => {
    input.current = element;
    if (typeof textareaRef === "function") textareaRef(element);
    else if (textareaRef) textareaRef.current = element;
  }, [textareaRef]);

  const syncScroll = useCallback(() => {
    const field = input.current;
    if (!field) return;
    if (mirror.current) mirror.current.style.transform = `translate(${-field.scrollLeft}px, ${-field.scrollTop}px)`;
    setScrollTop(field.scrollTop);
  }, []);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const resize = () => { setHeight(field.clientHeight); syncScroll(); };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(field);
    return () => observer.disconnect();
  }, [syncScroll]);
  useLayoutEffect(syncScroll, [painted, syncScroll, text]);
  const rows = Array.from({ length: count }, (_, index) => {
    const line = first + index;
    const mark = marks?.find(({ start, end }) => start <= line && line < end)?.mark;
    return { line, mark };
  });

  return (
    <div className="file-source" style={{ lineHeight: `${lineHeight}px` }}>
      <div className="file-source-gutter" aria-hidden="true" style={{ width: `${String(lineCount).length + 2}ch` }}>
        <div style={{ transform: `translateY(${TOP_PADDING + (first - 1) * lineHeight - scrollTop}px)` }}>
          {rows.map(({ line, mark }) => <div key={line} data-diff={mark}>{line}</div>)}
        </div>
      </div>
      <div className="file-source-sheet">
        {marks?.length ? <div className="file-source-diff" aria-hidden="true"
          style={{ transform: `translateY(${TOP_PADDING + (first - 1) * lineHeight - scrollTop}px)` }}>
          {rows.map(({ line, mark }) => <div key={line} data-diff={mark} />)}
        </div> : null}
        {painted && (
          <div className="file-source-colors file-syntax" aria-hidden="true">
            <pre ref={mirror} data-file-find={searching ? "" : undefined}>
              {highlight ? <FileSyntax language={format} text={text} /> : text}
            </pre>
          </div>
        )}
        <textarea ref={setInput} className={painted ? "is-painted" : ""}
          aria-label={label ?? tr("编辑文件内容")} aria-description={tr("按 Esc 后按 Tab 可移出编辑器")}
          value={text} readOnly={readOnly} wrap="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          onChange={(event) => onChange(event.target.value)} onScroll={syncScroll}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          onBlur={() => { releaseTab.current = false; }}
          onKeyDown={(event) => {
            if (composing || event.nativeEvent.isComposing) return;
            if (event.key === "Escape") { releaseTab.current = true; return; }
            const release = releaseTab.current;
            releaseTab.current = false;
            if (readOnly || release || event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
            const field = event.currentTarget;
            const delta = sourceIndent(text, field.selectionStart, field.selectionEnd, indentUnit(format), event.shiftKey);
            if (!delta) return;
            event.preventDefault();
            const direction = field.selectionDirection;
            field.setSelectionRange(delta.from, delta.to);
            // The native editing command adds a regular undo item and dispatches an input event.
            const inserted = delta.insert
              ? document.execCommand("insertText", false, delta.insert)
              : document.execCommand("delete");
            if (!inserted) {
              field.setRangeText(delta.insert, delta.from, delta.to);
              onChange(field.value);
            }
            field.setSelectionRange(delta.start, delta.end, direction);
          }}
        />
      </div>
    </div>
  );
}

export default FileSourceEditor;
