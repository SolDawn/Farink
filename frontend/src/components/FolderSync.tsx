import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../lib/error";
import { compareFolders, syncFile, type FolderChange } from "../lib/folderSync";
import { formatSize } from "../lib/fs";
import { tr, useLanguage } from "../lib/i18n";
import { invoke, isHarmony } from "../lib/platform";
import { uploadExclusions } from "../lib/preferences";
import type { DirListing } from "../lib/types";
import type { QueuedTransfer } from "../lib/useTransferQueue";

export interface SyncRequest {
  sessionId: string;
  local: string;
  remote: string;
  direction: "up" | "down";
}

interface Props {
  request: SyncRequest;
  onBack: () => void;
  onQueue: (direction: "up" | "down", jobs: QueuedTransfer[]) => void;
}

export function FolderSync({ request, onBack, onQueue }: Props) {
  const en = useLanguage() === "en";
  const [direction, setDirection] = useState(request.direction);
  const [result, setResult] = useState<Awaited<ReturnType<typeof compareFolders>>>();
  const [selected, setSelected] = useState(new Set<string>());
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [exclusions] = useState(uploadExclusions);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const reset = () => {
    setSelected(new Set());
    setConfirmed(false);
    setError("");
    setResult(undefined);
  };
  const compare = async () => {
    if (running.current) return;
    reset();
    const controller = new AbortController();
    running.current = controller;
    setProgress(0);
    try {
      const next = await compareFolders({
        ...request, direction, exclusions, caseInsensitive: !isHarmony, signal: controller.signal,
        list: (remote, path) => remote
          ? invoke<DirListing>("list_remote_dir", { sessionId: request.sessionId, path })
          : invoke<DirListing>("list_local_dir", { path }),
        checksum: (remote, path) => remote
          ? invoke<string>("remote_checksum", { sessionId: request.sessionId, path })
          : invoke<string>("local_checksum", { path }),
        onProgress: setProgress,
      });
      if (!controller.signal.aborted) setResult(next);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof RangeError && reason.message === "folder-limit"
        ? en ? "More than 5,000 entries. Select a smaller folder." : "比较范围超过 5000 项，请选择更小的目录。"
        : errorMessage(reason));
    } finally {
      running.current = null;
      setProgress(null);
    }
  };
  const rows = result?.changes ?? [];
  const chosen = rows.filter((row) => row.status !== "blocked" && selected.has(row.relative));
  const replacements = chosen.filter((row) => row.target).length;
  const ready = chosen.length > 0 && (!replacements || confirmed);
  const queue = () => {
    if (!ready) return;
    onQueue(direction, chosen.map((row) => ({
      name: row.relative, total: row.source.size, file: syncFile(row, direction, exclusions),
    })));
  };
  const select = (row: FolderChange) => {
    const next = new Set(selected);
    if (!next.delete(row.relative)) next.add(row.relative);
    setSelected(next);
    setConfirmed(false);
  };
  const labels = en
    ? { add: "New", replace: "Different", blocked: "Skipped", unknown: "Unverified" }
    : { add: "新增", replace: "内容不同", blocked: "不可同步", unknown: "未校验" };
  return <div className="overlay">
    <section className="modal ft-picker folder-sync" role="dialog" aria-modal="true"
      aria-label={en ? "Sync folders" : "同步文件夹"} onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); onBack(); }
      }}>
      <header className="modal-head">
        <h2>{en ? "Sync folders" : "同步文件夹"}</h2>
        <select value={direction} disabled={progress !== null} aria-label={en ? "Direction" : "同步方向"}
          onChange={(e) => { setDirection(e.target.value === "up" ? "up" : "down"); reset(); }}>
          <option value="up">{tr("本机 → 远程")}</option>
          <option value="down">{tr("本机 ← 远程")}</option>
        </select>
      </header>
      <div className="ft-picker-target"><b>{en ? "Local" : "本机"}</b><span title={request.local}>{request.local}</span></div>
      <div className="ft-picker-target"><b>{en ? "Remote" : "远程"}</b><span title={request.remote}>{request.remote}</span></div>
      <div className="ft-picker-options">
        <button autoFocus type="button" className="btn small" disabled={progress !== null} onClick={() => void compare()}>
          {en ? "Compare folders" : "开始比较"}
        </button>
        {result && <>
          <button type="button" className="btn small" onClick={() => {
            setSelected(new Set(rows.filter((row) => row.status === "add").map((row) => row.relative)));
            setConfirmed(false);
          }}>{en ? "Select new only" : "仅选新增"}</button>
          <button type="button" className="btn ghost small" onClick={() => { setSelected(new Set()); setConfirmed(false); }}>
            {en ? "Clear" : "取消全选"}
          </button>
          <span>{en ? `Scanned ${result.scanned} · Identical ${result.identical} · Excluded ${result.skipped}` :
            `已比较 ${result.scanned} 项 · 相同 ${result.identical} 项 · 已排除 ${result.skipped} 项`}</span>
        </>}
      </div>
      <div className="sync-list">
        {error && <p role="alert">{error}</p>}
        {progress !== null && <p role="status">{en ? `Comparing… ${progress}` : `正在比较… ${progress} 项`}</p>}
        {!result && !error && progress === null && <p>{en
          ? "Compare the two folders and their common subfolders. Identically sized files up to 16 MB are read over SFTP for verification (256 MB total). No changes until you start sync."
          : "比较这两个目录及同名子目录。大小相同且不超过 16 MB 的文件会通过 SFTP 读取校验，累计最多 256 MB。比较期间不会修改文件。"}</p>}
        {result && !rows.length && <p>{en ? "No changes in this direction." : "此方向没有需要同步的项目。"}</p>}
        {rows.map((row) => <label className="sync-row" key={row.relative} data-status={row.status}>
          <input type="checkbox" checked={selected.has(row.relative)} disabled={row.status === "blocked"}
            onChange={() => select(row)} />
          <span className="sync-state">{labels[row.status]}</span>
          <span className="sync-path" title={row.relative}>{row.relative}</span>
          <span>{row.source.kind === "dir" ? en ? "Entire folder" : "整个目录"
            : row.source.kind === "link" ? en ? "Link" : "链接"
            : row.source.kind === "special" ? en ? "Special file" : "特殊文件"
            : row.target ? `${formatSize(row.target.size)} → ${formatSize(row.source.size)}` : formatSize(row.source.size)}</span>
        </label>)}
      </div>
      <div className="ft-picker-options">
        <span>{en ? "New folders transfer as a whole. Links, special files and conflicts in name or type are skipped. Destination-only files are kept."
          : "新增目录将整体传输。跳过链接、特殊文件和名称、类型冲突，不删除目标端多余文件。"}</span>
        {direction === "up" && exclusions.length > 0 && <span>{en ? "Excluded" : "排除规则"} · {exclusions.join(", ")}</span>}
      </div>
      {!!replacements && <label className="ft-picker-options sync-confirm">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
        {en ? `Overwrite ${replacements} selected destination files, including any unverified files`
          : `确认覆盖目标端选中的 ${replacements} 个同名文件（含选中的未校验项）`}
      </label>}
      <footer className="modal-foot">
        <span className="ft-picker-selection">{tr("已选")} {chosen.length} {tr("项")}</span>
        <span className="spacer" />
        <button type="button" className="btn small ghost" onClick={onBack}>{en ? "Back" : "返回"}</button>
        <button type="button" className="btn small primary" onClick={queue} disabled={!ready}>{en ? "Start sync" : "开始同步"}</button>
      </footer>
    </section>
  </div>;
}
