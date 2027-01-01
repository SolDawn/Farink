import { tr } from "../lib/i18n.ts";
import {
  Component, useDeferredValue, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type Ref,
} from "react";
import { describeError } from "../lib/error";
import { useDraftRecovery } from "../lib/draftRecovery";
import { compareLines, lineMarks, type FileDifference } from "../lib/fileDiff";
import { editableText, editorText, encodeEditorText, freshDraft, FULL_TEXT_LIMIT, receiveFile, type FileDraft } from "../lib/fileDraft";
import { detectPreviewFormat, PREVIEW_FORMATS, type PreviewFormat } from "../lib/fileFormat";
import { formatSize } from "../lib/fs";
import { LOG_LEVELS, type LogLevel } from "../lib/logFilter";
import { FontControls, DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE } from "./WorkspaceStatus";
import { readPreference, writePreference } from "../lib/preferences";
import { invoke, writeText } from "../lib/platform";
import type { FileContent, FsEntry, ToastLevel } from "../lib/types";
import { FileFindBar, useFileFind } from "./FileFind";
import FilePreviewContent from "./FilePreviewContent";
import FileSourceEditor, { scrollEditorToLine } from "./FileSourceEditor";
import { FileSyntax } from "./FileSyntax";
import { Icon } from "./Icon";
import { LiveFilePreview } from "./LiveFilePreview";
import { DraftExport } from "./DraftExport";
import "../styles/fileDocument.css";

export interface RemoteFileDocumentHandle {
  focus(): void;
  needsCloseReview(): boolean;
  requestClose(): void;
  edit(): void;
}

interface Props {
  ref?: Ref<RemoteFileDocumentHandle>;
  entry: FsEntry;
  workspaceKey: string;
  sessionId: string | null;
  waitingForConnection: boolean;
  active: boolean;
  visible: boolean;
  initialEdit?: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
  onSaved?: (path: string) => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}

interface FileSegment {
  content: FileContent;
  start: number;
  end: number;
  startsMidLine: boolean;
}

const PREVIEW_BYTES = 512 * 1024;

class PreviewBoundary extends Component<{ source: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed
      ? <><div className="preview-note" role="status">{tr("无法按当前格式显示，已切换为原文。")}</div><pre className="preview-text" data-file-find="">{this.props.source}</pre></>
      : this.props.children;
  }
}

export function RemoteFileDocument({ ref, entry, workspaceKey, sessionId, waitingForConnection, active, visible, initialEdit, onDirtyChange, onClose, onSaved, onNotify }: Props) {
  const [fontSize, setFontSize] = useState(() => {
    const size = Number(readPreference("farink.file.font"));
    return Number.isInteger(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE ? size : DEFAULT_FONT_SIZE;
  });
  const [draft, setDraft] = useState<FileDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [full, setFull] = useState(false);
  const [language, setLanguage] = useState<"auto" | PreviewFormat>("auto");
  const [live, setLive] = useState(false);
  const [filterLines, setFilterLines] = useState(false);
  const [level, setLevel] = useState<LogLevel | "">("");
  const [diffIndex, setDiffIndex] = useState(0);
  const [segment, setSegment] = useState<FileSegment | null>(null);
  const [segmentLoading, setSegmentLoading] = useState(false);
  const [segmentError, setSegmentError] = useState("");
  const [view, setView] = useState<"preview" | "source">(() => {
    const format = detectPreviewFormat(entry.path);
    return !initialEdit && (format === "markdown" || format === "jsonl") ? "preview" : "source";
  });
  const [prompt, setPrompt] = useState<"close" | "remote" | null>(null);
  const generation = useRef(0);
  const location = useRef({ path: entry.path, sessionId });
  const pendingWrite = useRef(false);
  const submitted = useRef<string | null>(null);
  const loadedFull = useRef(false);
  const section = useRef<HTMLElement>(null);
  const segmentRequest = useRef<object | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const remoteTextarea = useRef<HTMLTextAreaElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const previewPosition = useRef({ left: 0, top: 0 });
  const defaultAction = useRef<HTMLButtonElement>(null);
  const dirty = !!draft && draft.text !== draft.original;
  const recovery = useDraftRecovery(workspaceKey, entry.path, draft, onNotify);
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;
  useLayoutEffect(() => { dirtyCallback.current(dirty); }, [dirty]);

  useLayoutEffect(() => {
    if (live) return;
    const current = ++generation.current;
    if (entry.path !== location.current.path || sessionId !== location.current.sessionId) {
      location.current = { path: entry.path, sessionId };
      setSaveError("");
      setSaved(false);
    }
    pendingWrite.current = false;
    setSaving(false);
    setReadError("");
    setLoading(!!sessionId);
    if (sessionId) {
      void invoke<FileContent>("read_remote_file", {
        sessionId, path: entry.path, ...(full || loadedFull.current ? { maxBytes: FULL_TEXT_LIMIT } : {}),
      }).then((file) => {
        if (current !== generation.current) return;
        if (submitted.current !== null && editableText(file) && submitted.current === file.text) {
          // A lost acknowledgement can arrive as a verified read after reconnect.
          const next = freshDraft(file);
          setDraft((previous) => ({ ...next, text: previous?.text ?? next.text }));
          setSaveError("");
          setSaved(true);
        } else {
          setDraft((previous) => receiveFile(previous, file));
        }
        submitted.current = null;
        setLoading(false);
      }, (error) => {
        if (current !== generation.current) return;
        setReadError(describeError(error).message);
        setLoading(false);
      });
    }
    return () => { generation.current++; };
  }, [entry.path, sessionId, readAttempt, full, live]);

  const base = draft?.base;
  const incoming = draft?.remote;
  const remoteText = useMemo(() => incoming ? editorText(incoming.text) : "", [incoming]);
  const deferredDraftText = useDeferredValue(draft?.text ?? "");
  const comparison = useMemo(() => incoming && !incoming.binary
    ? compareLines(deferredDraftText, remoteText) : null, [incoming, deferredDraftText, remoteText]);
  const differences = comparison?.differences;
  const localMarks = useMemo(() => differences && lineMarks(differences, "local"), [differences]);
  const remoteMarks = useMemo(() => differences && lineMarks(differences, "remote"), [differences]);
  const currentDiff = Math.min(diffIndex, Math.max(0, (differences?.length ?? 0) - 1));
  const readOnly = !base || !editableText(base);
  const recoveryPending = !recovery.ready || !!recovery.record;
  const detected = detectPreviewFormat(entry.path, draft?.original);
  const format = language === "auto" ? detected : language;
  const canSave = !live && !segment && !segmentLoading && !saving && !!sessionId && !!draft && !readOnly && !readError && !loading && !incoming && dirty && !recoveryPending;
  const showSource = !!incoming || view === "source";
  const showText = !!base && !base.binary;
  const segmentText = useMemo(() => segment ? editorText(segment.content.text) : "", [segment]);
  const canFind = live || !!segment || showText;
  const findSurface = live ? "live" : segment ? `segment:${segment.start}:${segment.end}:${format}` : showSource ? "source" : `preview:${format}`;
  const find = useFileFind(section, active && canFind && !prompt, findSurface, !live && format === "jsonl"
    ? segment ? segmentText : !showSource ? draft?.text : undefined
    : undefined);
  const jumpDifference = ({ local, remote }: FileDifference) => {
    scrollEditorToLine(textarea.current, local.start);
    scrollEditorToLine(remoteTextarea.current, remote.start);
  };
  useLayoutEffect(() => {
    if (!incoming || live || segment) return;
    setDiffIndex(0);
    if (differences?.[0]) jumpDifference(differences[0]);
  }, [incoming, live, segment]);

  useLayoutEffect(() => {
    if (base?.truncated && recovery.record && base.size <= FULL_TEXT_LIMIT && !full) setFull(true);
  }, [base, full, recovery.record]);

  const restoreDraft = () => {
    if (!base || !recovery.record || loading || (base.truncated && base.size <= FULL_TEXT_LIMIT && !full)) return;
    const restored = { ...freshDraft(recovery.record.base), text: recovery.record.text };
    if (dirty) {
      onNotify(tr("当前标签已有修改。可放弃这份恢复草稿，继续编辑当前内容。"), "warn");
      return;
    }
    setDraft(receiveFile(restored, base));
    setView("source");
    recovery.accept();
  };

  const focusDocument = () => {
    const target = prompt ? defaultAction.current : live || segment
      ? section.current?.querySelector<HTMLElement>(".live-file-text, [data-segment-body] [tabindex='0']")
      : showSource ? textarea.current : preview.current;
    (target ?? section.current)?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (!active) return;
    const onFindKey = (event: KeyboardEvent) => {
      if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.shiftKey ||
        event.altKey || event.key.toLowerCase() !== "f") return;
      const root = section.current;
      const target = event.target;
      const tab = target instanceof Element && target.closest<HTMLElement>("[data-pane-tab]");
      if (!root || !(target instanceof Node) || (!root.contains(target) && target !== document.body &&
        (!tab || tab.dataset.paneTab !== root.closest<HTMLElement>("[data-document-id]")?.dataset.documentId))) return;
      event.preventDefault();
      event.stopPropagation();
      if (canFind && !prompt) find.show();
    };
    window.addEventListener("keydown", onFindKey, true);
    return () => window.removeEventListener("keydown", onFindKey, true);
  }, [active, canFind, prompt, find.show]);

  useLayoutEffect(() => {
    setSegmentLoading(false);
    return () => { segmentRequest.current = null; };
  }, [entry.path, sessionId]);

  useLayoutEffect(() => {
    if (live || segment || !active || !showText || (!!find.input.current && !prompt)) return;
    if (!prompt && document.activeElement?.closest('.term-tabs-list [role="tab"]')) return;
    if (prompt) {
      defaultAction.current?.focus({ preventScroll: true });
    } else if (showSource) {
      textarea.current?.focus({ preventScroll: true });
    } else {
      preview.current?.focus({ preventScroll: true });
      const scroller = preview.current?.querySelector<HTMLElement>(".preview-document, .preview-text, .jsonl-records");
      if (scroller) scroller.scrollTo(previewPosition.current.left, previewPosition.current.top);
    }
  }, [live, segment, active, showSource, showText, prompt, find.input]);

  useLayoutEffect(() => {
    if (prompt === "close" && !dirty && !saving) onClose();
  }, [prompt, dirty, saving, onClose]);

  const needsCloseReview = () => dirty || pendingWrite.current;
  useImperativeHandle(ref, () => ({
    focus: focusDocument,
    needsCloseReview,
    requestClose() {
      if (needsCloseReview()) {
        setLive(false);
        setSegment(null);
        setPrompt("close");
      } else onClose();
    },
    edit() {
      if (live || segment) return;
      setView("source");
      textarea.current?.focus({ preventScroll: true });
    },
  }));

  const reread = () => {
    setSaveError("");
    setSaved(false);
    setReadAttempt((attempt) => attempt + 1);
  };

  const readSegment = async (bounds: { startByte?: number; endByte?: number } = {}) => {
    if (!sessionId || segmentRequest.current || saving || prompt) return;
    const request = {};
    segmentRequest.current = request;
    setSegmentLoading(true);
    setSegmentError("");
    try {
      const next = await invoke<FileSegment>("read_remote_file_segment", { sessionId, path: entry.path, ...bounds });
      if (segmentRequest.current !== request) return;
      if (next.content.binary) {
        setSegmentError(tr("此片段含有二进制内容，无法预览。"));
      } else {
        setSegment(next);
      }
    } catch (error) {
      if (segmentRequest.current === request) setSegmentError(describeError(error).message);
    } finally {
      if (segmentRequest.current === request) {
        segmentRequest.current = null;
        setSegmentLoading(false);
      }
    }
  };

  const closeFind = () => {
    find.close();
    focusDocument();
  };

  const saveFile = async () => {
    if (segment || segmentRequest.current || !canSave || !draft || pendingWrite.current) return;
    const raw = encodeEditorText(draft.text, draft.base.text);
    const size = new TextEncoder().encode(raw).length;
    if (size > FULL_TEXT_LIMIT) {
      setSaveError(tr("修改后的文件超过 4 MB，无法在此保存。"));
      return;
    }
    const current = generation.current;
    submitted.current = raw;
    if (size > 512 * 1024) loadedFull.current = true;
    setSaving(true);
    pendingWrite.current = true;
    setSaveError("");
    try {
      await invoke("write_remote_file", { sessionId, path: entry.path, content: raw, expectedContent: draft.base.text });
      if (current !== generation.current) return;
      const next = freshDraft({ ...draft.base, text: raw, size });
      submitted.current = null;
      // Typing during a write creates the next draft, even if this write succeeds.
      setDraft((previous) => ({ ...next, text: previous?.text ?? next.text }));
      setSaved(true);
      onSaved?.(entry.path);
    } catch (error) {
      const message = describeError(error).message;
      if (current !== generation.current) {
        // The tab moved on while the write was in flight, so the inline error
        // has nowhere to render; the draft still survives in recovery.
        onNotify(tr("保存失败：{0}", message), "error");
        return;
      }
      setSaveError(message);
      setPrompt(null);
      // Re-read after a rejected or unacknowledged save. The draft survives.
      setReadAttempt((attempt) => attempt + 1);
    } finally {
      if (current === generation.current) {
        setSaving(false);
        pendingWrite.current = false;
      }
    }
  };

  const changeText = (text: string) => {
    setDraft((previous) => previous ? { ...previous, text } : previous);
    setSaved(false);
  };
  const acceptRemote = () => {
    if (!incoming) return;
    setDraft(freshDraft(incoming));
    setSaveError("");
    setSaved(false);
    setPrompt(null);
  };
  const finishMerge = () => {
    if (!incoming || !editableText(incoming)) return;
    setDraft((previous) => previous ? { ...freshDraft(incoming), text: previous.text } : previous);
    setSaveError("");
    setView("source");
    textarea.current?.focus({ preventScroll: true });
  };
  const copyDraftText = (text: string) => {
    void writeText(text).then(
      () => onNotify(tr("已复制草稿"), "success"),
      (error) => onNotify(tr("复制失败：{0}", describeError(error).message), "error"),
    );
  };
  const copyDraft = () => { if (draft) copyDraftText(draft.text); };
  const remoteFile = incoming ?? base;
  const displayedFile = segment?.content ?? remoteFile;
  const viewStatus = live ? tr("实时预览 · 只读") : segment ? tr("分段预览 · 只读")
    : remoteFile?.truncated && !remoteFile.binary ? tr("文件开头 · 只读") : base && readOnly ? tr("只读") : "";
  const editStatus = dirty ? (live || segment ? tr("已保留草稿") : tr("未保存"))
    : live || segment || (base && readOnly) ? tr("只读") : saved ? tr("已保存") : "";
  const fileStatus = [editStatus !== tr("只读") && editStatus, !live && loading && base && tr("正在核对…")]
    .filter(Boolean).join(" · ");
  const fileIssue = segmentError || (readError ? tr("读取失败：{0}", readError) : saveError && !incoming ? tr("保存失败：{0}", saveError) : "");
  const range = segment && (segment.end > segment.start
    ? `${formatSize(segment.start)}–${formatSize(segment.end)} / ${formatSize(segment.content.size)}`
    : formatSize(segment.content.size));
  const findScope = live ? tr("当前实时内容") : segment ? tr("当前片段") : base?.truncated ? tr("已加载的文件开头") : dirty ? tr("当前草稿") : tr("当前文件");
  const unavailable = !sessionId ? waitingForConnection ? tr("等待连接") : tr("连接已断开") : "";
  const saveHint = live || segment || readOnly ? tr("当前视图只读") : unavailable || (incoming ? tr("请先核对草稿") : tr("保存 (Ctrl/Cmd+S)"));
  return (
    <section className="file-document" style={{ "--file-size": fontSize + "px" } as React.CSSProperties} ref={section} tabIndex={-1} aria-label={entry.name} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key.toLowerCase() === "s" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (!prompt) void saveFile();
      } else if (event.key === "Escape" && prompt && !saving) {
        event.preventDefault();
        event.stopPropagation();
        setPrompt(null);
      } else if (event.key === "Escape" && find.open) {
        event.preventDefault();
        event.stopPropagation();
        closeFind();
      }
    }}>
      <div className="file-document-tools">
        {(showText || live) && <div className="file-document-tool-group file-document-tool-view">
          {!live && !segment && !incoming && <div className="file-document-views" role="group" aria-label={tr("文件视图")}>
            <button type="button" aria-pressed={showSource} onClick={() => setView("source")}>{readOnly ? tr("原文") : tr("编辑")}</button>
            <button type="button" aria-pressed={!showSource} onClick={() => setView("preview")}>{tr("预览")}</button>
          </div>}
          <select className="file-document-format" aria-label={tr("文件格式")} value={language}
            onChange={(event) => setLanguage(event.target.value as typeof language)}>
            <option value="auto">{tr("自动 ·")} {PREVIEW_FORMATS[detected]}</option>
            {Object.entries(PREVIEW_FORMATS).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
          </select>
        </div>}
        <div className="file-document-tool-group file-document-tool-actions">
          {(viewStatus || unavailable) && <span className="file-document-mode" role="status">
            {[viewStatus, unavailable].filter(Boolean).join(" · ")}
          </span>}
          {canFind && <button type="button" className="icon-btn small" title={tr("在文件中查找 (Ctrl/Cmd+F)")} aria-label={tr("在文件中查找")}
            aria-pressed={find.open} disabled={!!prompt} onClick={find.open ? closeFind : find.show}><Icon name="search" size={14} /></button>}
          {!live && <button type="button" className="icon-btn small" title={tr("重新读取远端文件")} aria-label={tr("重新读取远端文件")}
            disabled={!sessionId || loading || segmentLoading || saving || !!prompt}
            onClick={() => segment ? void readSegment({ startByte: segment.start }) : reread()}><Icon name="refresh" size={14} /></button>}
          <button type="button" className="btn ghost small live-file-toggle" aria-pressed={live}
            disabled={!live && (!sessionId || loading || segmentLoading || saving || !!prompt || !!base?.binary || !!recovery.record)}
            onClick={() => setLive(!live)}>
            <Icon name="activity" size={14} />{live ? tr("停止实时") : tr("实时预览")}
          </button>
          <span title={saveHint}><button type="button"
            className={`btn small file-document-save${dirty ? " primary" : ""}`}
            disabled={!canSave || saving || !!prompt}
            onClick={() => {
              (showSource ? textarea.current : preview.current)?.focus({ preventScroll: true });
              void saveFile();
            }}>{saving ? tr("保存中…") : tr("保存")}</button></span>
        </div>
      </div>
      {find.open && canFind && !prompt && <FileFindBar find={find} scope={findScope} onClose={closeFind} />}
      {live && find.open && <div className="file-diff-tools">
        <label><input type="checkbox" checked={filterLines} onChange={(event) => setFilterLines(event.target.checked)} />{tr("只显示匹配行")}</label>
        <select className="file-document-format" aria-label={tr("日志级别")} value={level}
          onChange={(event) => setLevel(event.target.value as LogLevel | "")}>
          <option value="">{tr("全部级别")}</option>
          {LOG_LEVELS.map((value) => <option key={value} value={value}>{value.toUpperCase()}</option>)}
        </select>
      </div>}
      {live && <LiveFilePreview key={entry.path} sessionId={sessionId} path={entry.path} visible={visible} format={format}
        query={filterLines ? find.query : ""} level={level} onClearFilter={() => { setFilterLines(false); setLevel(""); }} />}
      {!live && <>
      {prompt ? <div className="file-document-notice" role="alert">
        <span>{prompt === "close" ? tr("关闭前保存修改？") : tr("放弃当前草稿并采用远端版本？")}</span>
        <button ref={defaultAction} type="button" className="btn ghost small" disabled={saving} onClick={() => setPrompt(null)}>{tr("继续编辑")}</button>
        {prompt === "close" ? <>
          <button type="button" className="btn danger small" disabled={saving}
            onClick={() => { recovery.discardCurrent(); onClose(); }}>{tr("放弃修改")}</button>
          <button type="button" className="btn primary small" disabled={!canSave || saving} onClick={() => void saveFile()}>{tr("保存并关闭")}</button>
        </> : <button type="button" className="btn danger small" onClick={acceptRemote}>{tr("采用远端版本")}</button>}
      </div> : incoming ? <div className="file-document-notice" role="status">
        <span>{editableText(incoming) ? tr("远端文件已更改。请对照远端版本修改草稿。") : tr("远端版本当前只读。你可以复制草稿或采用远端版本。")}</span>
        {editableText(incoming)
          ? <button type="button" className="btn primary small" onClick={finishMerge}>{tr("保留草稿并完成核对")}</button>
          : <button type="button" className="btn primary small" onClick={copyDraft}>{tr("复制草稿")}</button>}
        <button type="button" className="btn ghost small" onClick={() => setPrompt("remote")}>{tr("采用远端版本")}</button>
      </div> : recovery.record ? <div className={`file-document-notice${fileIssue ? " is-error" : ""}`} role={fileIssue ? "alert" : "status"}>
        <span>{tr("有未保存的本地草稿。")}{fileIssue}</span>
        <button className="btn small" type="button" disabled={!base || loading || !!readError ||
          (base.truncated && base.size <= FULL_TEXT_LIMIT && !full)} onClick={restoreDraft}>{tr("恢复草稿")}</button>
        {(!base || !!readError) && <button className="btn ghost small" type="button"
          onClick={() => { if (recovery.record) copyDraftText(recovery.record.text); }}>{tr("复制草稿")}</button>}
        <button className="btn ghost small" type="button" onClick={recovery.discard}>{tr("放弃草稿")}</button>
      </div> : fileIssue && <div className="file-document-notice is-error" role="alert">
        <span>{fileIssue}</span>
        {dirty && <button type="button" className="btn ghost small" onClick={copyDraft}>{tr("复制草稿")}</button>}
      </div>}
      {!prompt && !segment && !saving && (dirty && draft || recovery.record) && (incoming || fileIssue || !sessionId) &&
        <DraftExport key={entry.path} sessionId={sessionId} path={entry.path}
          draft={dirty && draft ? draft : recovery.record!} onSaved={onSaved} onNotify={onNotify} />}
      {!prompt && !segment && !segmentLoading && remoteFile?.truncated && !remoteFile.binary &&
        (!incoming || (remoteFile.size <= FULL_TEXT_LIMIT && !full)) && <div className="file-segment-tools">
        <span>{tr("文件开头")}</span>
        {remoteFile.size <= FULL_TEXT_LIMIT && !full && <button className="btn small" type="button" disabled={loading || !sessionId}
          onClick={() => setFull(true)}>{tr("加载全文")}</button>}
        {!incoming && <>
          <button className="btn ghost small" type="button" disabled={segmentLoading || loading || !sessionId || !!prompt}
            onClick={() => void readSegment({ startByte: PREVIEW_BYTES })}>{tr("下一段")}</button>
          <button className="btn ghost small" type="button" disabled={segmentLoading || loading || !sessionId || !!prompt}
            onClick={() => void readSegment()}>{tr("查看末尾")}</button>
        </>}
      </div>}
      {(segment || segmentLoading) && <div className="file-segment-tools">
        <span role="status">{segmentLoading ? tr("正在读取片段…") : tr("字节范围 {0}", range)}</span>
        {segment && <>
          <button className="btn ghost small" type="button" disabled={segmentLoading} onClick={() => {
            setSegment(null);
            setSegmentError("");
          }}>{tr("返回文件")}</button>
          <button className="btn ghost small" type="button" disabled={segmentLoading || !sessionId || segment.start === 0}
            onClick={() => void readSegment({ endByte: segment.start })}>{tr("上一段")}</button>
          <button className="btn ghost small" type="button" disabled={segmentLoading || !sessionId || segment.end >= segment.content.size}
            onClick={() => void readSegment({ startByte: segment.end })}>{tr("下一段")}</button>
          <button className="btn ghost small" type="button" disabled={segmentLoading || !sessionId}
            onClick={() => void readSegment()}>{tr("查看末尾")}</button>
        </>}
      </div>}
      {comparison && differences && !segment && <div className="file-diff-tools">
        <span role="status">{differences.length ? tr("{0} / {1} 处差异", currentDiff + 1, differences.length) : tr("内容一致")}</span>
        {comparison.limited ? <span>{tr("差异较多，已合并显示")}</span> : <>
          <span className="file-diff-legend" data-mark="added">{tr("新增")}</span>
          <span className="file-diff-legend" data-mark="removed">{tr("删除")}</span>
          <span className="file-diff-legend" data-mark="changed">{tr("修改")}</span>
        </>}
        {[-1, 1].map((step) => <button key={step} className="icon-btn small" type="button"
          aria-label={step === -1 ? tr("上一处差异") : tr("下一处差异")} title={step === -1 ? tr("上一处差异") : tr("下一处差异")}
          disabled={differences.length < 2} onClick={() => {
            const index = (currentDiff + step + differences.length) % differences.length;
            setDiffIndex(index);
            jumpDifference(differences[index]);
          }}><Icon name={step === -1 ? "chevronUp" : "chevronDown"} size={14} /></button>)}
      </div>}
      {!base && loading && <div className="preview-empty" role="status">{tr("正在读取文件…")}</div>}
      {base?.binary && <div className="preview-empty"><b>{tr("二进制文件")}</b><span>{tr("可从文件树下载后查看。")}</span></div>}
      {segment && <div className="file-document-body" data-segment-body key={`${segment.start}:${segment.end}`}>
        {format === "jsonl"
          ? <FilePreviewContent text={segmentText} format={format} truncated={segment.content.truncated}
            startsMidLine={segment.startsMidLine} matchOffset={find.result.offset} findRequest={find.requested} onNotify={onNotify} />
          : <pre className="preview-text file-syntax" tabIndex={0}>
            <code data-file-find=""><FileSyntax language={format} text={segmentText} /></code>
          </pre>}
      </div>}
      </>}
      {showText && draft && <div className={`file-document-body${incoming ? " is-comparing" : ""}`} hidden={live || !!segment}>
        <div className="file-document-surface" hidden={!showSource}>
          {incoming && <h3>{tr("我的草稿")}</h3>}
          <FileSourceEditor fontSize={fontSize} text={draft.text} format={format} onChange={changeText} readOnly={live || !!segment || readOnly || !!prompt || recoveryPending}
            marks={localMarks}
            searching={find.open && !live && !segment && showSource}
            textareaRef={textarea} label={readOnly ? tr("文件原文") : tr("编辑文件内容")} />
        </div>
        {!live && !showSource && <div className="file-document-surface" ref={preview} tabIndex={-1}
          onScrollCapture={(event) => {
            const scroller = event.target as HTMLElement;
            if (scroller.matches(".preview-document, .preview-text, .jsonl-records")) previewPosition.current = { left: scroller.scrollLeft, top: scroller.scrollTop };
          }}>
          <PreviewBoundary key={format} source={draft.text}>
            <FilePreviewContent text={draft.text} format={format} truncated={draft.base.truncated}
              matchOffset={segment ? undefined : find.result.offset} findRequest={find.requested} onNotify={onNotify} />
          </PreviewBoundary>
        </div>}
        {incoming && <div className="file-document-surface"><h3>{tr("远端版本")}</h3>
          {incoming.binary ? <div className="preview-empty">{tr("二进制文件")}</div> :
            <FileSourceEditor fontSize={fontSize} text={remoteText} format={format} readOnly label={tr("远端文件内容")} onChange={() => {}}
              marks={remoteMarks} textareaRef={remoteTextarea} />}
        </div>}
      </div>}
      <footer className="workspace-status file-document-status">
        <button type="button" className="status-path file-document-path" title={tr("复制路径") + " · " + entry.path}
          aria-label={tr("复制路径")} onClick={() => void writeText(entry.path).then(
            () => onNotify(tr("已复制路径"), "success"),
            error => onNotify(tr("复制失败：{0}", describeError(error).message), "error"),
          )}>
          <Icon name="file" size={12} /><span>{entry.path}</span>
        </button>
        <div className="status-spacer" />
        <span className="file-document-state" data-dirty={dirty || undefined} role="status">{fileStatus}</span>
        {!live && displayedFile && !displayedFile.binary && <span className={displayedFile.lossy ? "file-document-encoding" : "file-document-encoding status-encoding"}
          title={displayedFile.lossy ? tr("文件包含非 UTF-8 字节，当前仅供预览。") : tr("文件编码")}>
          {displayedFile.lossy ? tr("非 UTF-8") : "UTF-8"}
        </span>}
        {!live && remoteFile && <span className="file-document-size">{formatSize(remoteFile.size)}</span>}
        {(live || (displayedFile && !displayedFile.binary)) && <FontControls size={fontSize} change={next => {
          setFontSize(next);
          writePreference("farink.file.font", String(next));
        }} />}
      </footer>
    </section>
  );
}
