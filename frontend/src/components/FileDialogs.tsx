import { tr, getLanguage } from "../lib/i18n.ts";
import { invoke, writeText } from "../lib/platform";
import { errorMessage } from "../lib/error";
import { uploadExclusions } from "../lib/preferences";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { FsEntry, RemoteProperties } from "../lib/types";
import { formatSize } from "../lib/fs";
import { Icon } from "./Icon";
import { ModalDialog } from "./ModalDialog";
export interface PromptState {
  mode: "mkdir" | "rename";
  target: string;
  title: string;
  label: string;
  value?: string;
}

export interface PropertiesState {
  entry: FsEntry;
  loading: boolean;
  error: string;
  data: RemoteProperties | null;
}

function formatTime(seconds: number | null) {
  if (seconds === null) return "—";
  return new Date(seconds * 1000).toLocaleString(getLanguage(), { hour12: false });
}

/** rwx triads → plain Chinese, per owner / group / others. */
function permissionChinese(label: string | null) {
  if (!label || label.length < 9) return null;
  const triad = (offset: number) => {
    const parts: string[] = [];
    if (label[offset] === "r") parts.push(tr("读"));
    if (label[offset + 1] === "w") parts.push(tr("写"));
    if (label[offset + 2] === "x") parts.push(tr("执行"));
    return parts.length ? parts.join("、") : tr("无");
  };
  return tr("所有者：{0} · 同组用户：{1} · 其他用户：{2}", triad(0), triad(3), triad(6));
}

function Checksum({ sessionId, path }: { sessionId: string; path: string }) {
  const [hash, setHash] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const run = async () => {
    setWorking(true);
    setError("");
    try {
      if (hash) {
        await writeText(hash);
        setCopied(true);
      } else setHash(await invoke<string>("remote_checksum", { sessionId, path }));
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setWorking(false); }
  };
  return <div className="file-checksum">
    {hash ? <code className="mono">{hash}</code> : <small>{tr("通过 SFTP 读取完整文件，耗时超过 25 秒将停止。")}</small>}
    {error && <span role="alert">{error}</span>}
    <button className="btn small ghost" disabled={working} onClick={() => void run()}>
      {hash ? copied ? tr("已复制") : tr("复制校验值") : working ? tr("计算中…") : tr("计算 SHA-256")}
    </button>
  </div>;
}

export function PropertiesDialog({
  state,
  sessionId,
  onClose,
}: {
  sessionId?: string | null;
  state: PropertiesState;
  onClose: () => void;
}) {
  const { entry, loading, error, data } = state;

  const rows: [string, ReactNode][] = [
    [tr("名称"), entry.name],
    [tr("路径"), <span className="mono">{entry.path}</span>],
  ];

  let status: ReactNode = null;
  if (loading) {
    status = <div className="preview-empty">{tr("正在读取属性…")}</div>;
  } else if (error) {
    status = <div className="preview-empty is-error">{tr("无法读取属性")}</div>;
  } else if (data) {
    const kindLabel =
      data.kind === "dir" ? tr("文件夹") : data.kind === "link" ? tr("符号链接") : tr("文件");
    const permZh = permissionChinese(data.permissions);
    rows.push(
      [tr("类型"), kindLabel],
      [
        tr("大小"),
        data.kind === "dir"
          ? tr("{0}（{1} 个文件，{2} 个文件夹）", formatSize(data.size), data.files, data.dirs)
          : formatSize(data.size),
      ],
      [
        tr("权限"),
        <>
          <span className="mono">{data.permissions ?? "—"}</span>
          {permZh && <span className="props-perm-zh">{permZh}</span>}
        </>,
      ],
      [tr("所有者"), data.owner ?? "—"],
      [tr("用户组"), data.group ?? "—"],
      [tr("修改时间"), formatTime(data.modified)],
      [tr("访问时间"), formatTime(data.accessed)],
    );
    if (data.kind === "file" && sessionId) {
      rows.push(["SHA-256", <Checksum key={sessionId + ":" + entry.path} sessionId={sessionId} path={entry.path} />]);
    }
    if (data.kind === "link") {
      rows.push([tr("链接目标"), <span className="mono">{data.linkTarget ?? "—"}</span>]);
    }
  }

  return (
    <ModalDialog className="props-modal" label={tr("{0} 属性", entry.name)} onCancel={onClose}>
        <header className="modal-head">
          <h2>{tr("属性")}</h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="modal-body props-body">
          <dl className="props-table">
            {rows.map(([label, value]) => (
              <div className="props-row" key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {status}
        </div>
    </ModalDialog>
  );
}

function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

export function PromptDialog({
  state,
  onCancel,
  onSubmit,
}: {
  state: PromptState;
  onCancel: () => void;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(state.value ?? "");
  return (
    <ModalDialog className="prompt-modal" label={state.title} onCancel={onCancel}>
        <header className="modal-head">
          <h2>{state.title}</h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onCancel}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="modal-body">
          <label className="field">
            <span className="field-label">{state.label}</span>
            <input
              className="input mono"
              value={value}
              data-initial-focus=""
              onChange={(event) => setValue(event.target.value)}
              onFocus={(event) => event.target.select()}
              onKeyDown={(event) => {
                if (event.key === "Enter" && value.trim() && !event.nativeEvent.isComposing) onSubmit(value);
              }}
            />
          </label>
        </div>
        <footer className="modal-foot">
          <span className="spacer" />
          <button className="btn ghost small" type="button" onClick={onCancel}>
            {tr("取消")}
          </button>
          <button
            className="btn small primary"
            type="button"
            disabled={!value.trim()}
            onClick={() => onSubmit(value)}
          >
            {tr("确定")}
          </button>
        </footer>
    </ModalDialog>
  );
}

export interface RemoteDeleteTarget {
  entry: FsEntry;
  error?: string;
}

export function DeleteRemoteDialog({ targets, busy, onCancel, onDelete }: {
  targets: RemoteDeleteTarget[];
  busy: boolean;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const failed = targets.some((target) => target.error);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancel.current?.focus();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (failed && !busy) cancel.current?.focus();
  }, [failed, busy]);

  return (
    <dialog ref={dialog} className="modal prompt-modal remote-delete-dialog" aria-label={tr("删除远程项目")}
      onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}>
      <header className="modal-head"><h2>{failed ? tr("删除未完成") : tr("删除 {0} 项？", targets.length)}</h2></header>
      <div className="modal-body">
        <p className="credential-desc">
          {failed ? tr("以下项目未能完全删除。") : tr("此操作不可撤销。")}
          {targets.some(({ entry }) => entry.kind === "dir") && tr("删除文件夹会递归删除其中的全部内容。")}
        </p>
        <ul className="remote-delete-list">
          {targets.map(({ entry, error }) => (
            <li key={entry.path}>
              <Icon name={entry.kind === "dir" ? "folder" : entry.kind === "link" ? "external" : "file"} size={14} />
              <div><div title={entry.path}>{entry.path}</div>{error && <small>{error}</small>}</div>
            </li>
          ))}
        </ul>
      </div>
      <footer className="modal-foot">
        <span className="spacer" />
        <button ref={cancel} className="btn ghost small" type="button" disabled={busy} onClick={onCancel}>{failed ? tr("关闭") : tr("取消")}</button>
        <button className="btn danger small" type="button" disabled={busy} onClick={onDelete}>
          {busy ? tr("删除中…") : failed ? tr("重试失败项") : tr("删除")}
        </button>
      </footer>
    </dialog>
  );
}

export type TransferConflict = "reject" | "overwrite" | "keepBoth" | "skip";

export function TransferConflictChoice({
  value, onChange, allowOverwrite = true,
}: {
  value: TransferConflict;
  onChange: (value: TransferConflict) => void;
  allowOverwrite?: boolean;
}) {
  return (
    <label className="field">
      <span className="field-label">{tr("目标位置已有同名文件或目录")}</span>
      <select className="input" value={value} onChange={(event) => onChange(event.target.value as TransferConflict)}>
        <option value="skip">{tr("跳过")}</option>
        <option value="keepBoth">{tr("保留两份")}</option>
        {allowOverwrite && <option value="overwrite">{tr("覆盖同名文件")}</option>}
      </select>
    </label>
  );
}

export function uploadConflicts(items: FsEntry[], existingEntries: FsEntry[], compress: boolean, extract: boolean) {
  const existing = new Map(existingEntries.map((item) => [item.name, item.kind]));
  let collision = false;
  let allowOverwrite = true;
  for (const item of items) {
    const archive = existing.get(compress ? item.name + ".zip" : item.name);
    const extracted = compress && extract ? existing.get(item.name) : undefined;
    if (archive || extracted) collision = true;
    if (archive && archive !== (!compress && item.kind === "dir" ? "dir" : "file")
      || extracted && (item.kind === "dir" || extracted !== "file")) allowOverwrite = false;
  }
  return { collision, allowOverwrite };
}

export function UploadCompressionOptions({
  compress, extract, onCompressChange, onExtractChange, directories,
}: {
  directories?: boolean;
  compress: boolean;
  extract: boolean;
  onCompressChange: (value: boolean) => void;
  onExtractChange: (value: boolean) => void;
}) {
  const rules = directories ? uploadExclusions().join("、") : "";
  return (
    <>
      {rules && <span className="upload-exclusions" title={rules}>{tr("目录内排除 ·")} {rules}</span>}
      <label className="upload-check">
        <input type="checkbox" checked={compress} onChange={(event) => onCompressChange(event.target.checked)} />
        <span>{tr("压缩为 ZIP 后上传")}</span>
      </label>
      {compress && (
        <label className="upload-check">
          <input type="checkbox" checked={extract} onChange={(event) => onExtractChange(event.target.checked)} />
          <span>{tr("上传后在服务器解压")}</span>
        </label>
      )}
    </>
  );
}

export function DroppedUploadDialog({
  items, remoteDir, existingEntries, onCancel, onConfirm,
}: {
  items: FsEntry[];
  remoteDir: string;
  existingEntries: FsEntry[];
  onCancel: () => void;
  onConfirm: (compress: boolean, extract: boolean, conflict: TransferConflict) => void;
}) {
  const [compress, setCompress] = useState(false);
  const [extractOnServer, setExtractOnServer] = useState(true);
  const [conflict, setConflict] = useState<TransferConflict>("skip");
  const extract = compress && extractOnServer;
  const { collision, allowOverwrite } = uploadConflicts(items, existingEntries, compress, extract);
  const selection = items.length === 1 ? items[0].name : tr("{0} 项", items.length);
  useEscape(onCancel);

  return (
    <div className="overlay">
      <section className="modal prompt-modal" role="dialog" aria-modal="true" aria-label={tr("确认上传")}>
        <header className="modal-head">
          <h2>{tr("确认上传")}</h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onCancel}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="modal-body">
          <p className="credential-desc ft-upload-description">
            {tr("将「")}{selection}{tr("」上传到")} <span className="mono">{remoteDir}</span>
          </p>
          <div className="ft-upload-options">
            <UploadCompressionOptions directories={items.some((entry) => entry.kind === "dir")}
              compress={compress}
              extract={extractOnServer}
              onCompressChange={(value) => {
                setCompress(value);
                setConflict("skip");
              }}
              onExtractChange={(value) => {
                setExtractOnServer(value);
                setConflict("skip");
              }}
            />
          </div>
          {collision && <TransferConflictChoice value={conflict} onChange={setConflict} allowOverwrite={allowOverwrite} />}
        </div>
        <footer className="modal-foot">
          <span className="spacer" />
          <button type="button" className="btn ghost small" autoFocus onClick={onCancel}>{tr("取消")}</button>
          <button type="button" className="btn primary small"
            onClick={() => onConfirm(compress, extract, collision ? conflict : "reject")}>
            {tr("上传")}
          </button>
        </footer>
      </section>
    </div>
  );
}

export function UploadConflictDialog({
  items,
  remoteDir,
  allowOverwrite,
  onCancel,
  onConfirm,
}: {
  items: FsEntry[];
  remoteDir: string;
  allowOverwrite: boolean;
  onCancel: () => void;
  onConfirm: (conflict: TransferConflict) => void;
}) {
  const entry = items.length === 1 ? items[0] : null;
  const isDir = entry?.kind === "dir";
  const title = entry ? (isDir ? tr("上传文件夹") : tr("上传文件")) : tr("上传 {0} 项", items.length);
  const [conflict, setConflict] = useState<TransferConflict>("skip");
  useEscape(onCancel);

  return (
    <div className="overlay">
      <section
        className="modal prompt-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onCancel}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="modal-body">
          <p className="credential-desc">
            {tr("将")}{entry ? `「${entry.name}」` : tr(" {0} 个选中项目 ", items.length)}{tr("上传到")} <span className="mono">{remoteDir}</span>
          </p>
          <TransferConflictChoice value={conflict} onChange={setConflict} allowOverwrite={allowOverwrite} />
        </div>
        <footer className="modal-foot">
          <span className="spacer" />
          <button className="btn ghost small" type="button" autoFocus onClick={onCancel}>
            {tr("取消")}
          </button>
          <button
            className="btn primary small"
            type="button"
            onClick={() => onConfirm(conflict)}
          >
            {tr("上传")}
          </button>
        </footer>
      </section>
    </div>
  );
}
