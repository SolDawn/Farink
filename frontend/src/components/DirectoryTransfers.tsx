import { tr, useLanguage } from "../lib/i18n.ts";
import { FolderSync, type SyncRequest } from "./FolderSync";
import { uploadExclusions } from "../lib/preferences";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { hasNativeHost, isHarmony, invoke } from "../lib/platform";
import type { CompressedArchive, Connection, DirListing, FsEntry, LocalRoot, ToastLevel } from "../lib/types";
import { Icon } from "./Icon";
import {
  DroppedUploadDialog, PromptDialog, TransferConflictChoice, UploadCompressionOptions, UploadConflictDialog,
  uploadConflicts, type TransferConflict,
} from "./FileDialogs";
import { FilePane } from "./TransferFilePane";
import { useRemotePicker } from "../lib/useRemotePicker";
import { joinPath } from "../lib/fs";
import { errorMessage } from "../lib/error";
import { useTransferQueue, type QueuedTransfer } from "../lib/useTransferQueue";
import type { TransferWorkspaces } from "../lib/transferWorkspaces";
import { workspaceStorageKey } from "../lib/workspaceStorage";

interface DirectoryTransfersProps {
  sessionId: string | null;
  connection: Connection;
  transferWorkspaces: TransferWorkspaces;
  directoryTransfer: DirectoryTransfer | null;
  onCloseDirectoryTransfer: () => void;
  onRemoteChanged: (path: string) => void;
  uploadDroppedFilesRef: RefObject<((path: string, files: string[]) => void) | null>;
  onNotify: (message: string, level?: ToastLevel) => void;
}

export type DirectoryTransfer = { direction: "up"; path: string } | { direction: "down"; items: FsEntry[] };

function localNameKey(name: string) {
  return isHarmony ? name : name.toLowerCase();
}

export function DirectoryTransfers({
  sessionId, connection, transferWorkspaces, directoryTransfer, onCloseDirectoryTransfer, onRemoteChanged, uploadDroppedFilesRef, onNotify,
}: DirectoryTransfersProps) {
  const transfers = useTransferQueue(workspaceStorageKey(connection), sessionId, onNotify, onRemoteChanged);
  const { enqueueTasks } = transfers;
  useLayoutEffect(() => {
    transferWorkspaces.set(connection.id, { id: connection.id, name: connection.name || connection.host,
      connected: !!sessionId, queue: () => transfers });
  }, [transferWorkspaces, connection.id, connection.name, connection.host, sessionId, transfers.tasks, transfers.queuePaused]);
  useLayoutEffect(() => () => transferWorkspaces.set(connection.id, null), [transferWorkspaces, connection.id]);

  const remote = useRemotePicker(directoryTransfer, sessionId);
  const en = useLanguage() === "en";
  const [sync, setSync] = useState<SyncRequest | null>(null);
  useEffect(() => { setSync(null); }, [directoryTransfer, sessionId]);
  const [local, setLocal] = useState<DirListing | null>(null);
  const [localLoading, setLocalLoading] = useState(true);
  const [localError, setLocalError] = useState("");
  const [localSelected, setLocalSelected] = useState<FsEntry[]>([]);
  const [uploadPrompt, setUploadPrompt] = useState<{
    items: FsEntry[]; destination: DirListing; compress: boolean; extract: boolean; allowOverwrite: boolean;
    transport: string;
  } | null>(null);
  const [droppedUpload, setDroppedUpload] = useState<{ items: FsEntry[]; destination: DirListing; transport: string } | null>(null);
  const [downloadPrompt, setDownloadPrompt] = useState<{
    items: FsEntry[]; localDir: string; targets: Map<string, FsEntry>; allowOverwrite: boolean;
  } | null>(null);
  const [downloadConflict, setDownloadConflict] = useState<TransferConflict>("skip");
  const [roots, setRoots] = useState<LocalRoot[] | null>(null);
  const [authorizingRoots, setAuthorizingRoots] = useState(false);
  const [preparing, setPreparing] = useState<DirectoryTransfer | null>(null);
  const [compress, setCompress] = useState(false);
  const [extractOnServer, setExtractOnServer] = useState(true);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);

  const sessionRef = useRef(sessionId);
  const localPathRef = useRef<string | undefined>(undefined);
  const localRequest = useRef(0);
  const dropInProgress = useRef<symbol | null>(null);
  const directoryTransferRef = useRef(directoryTransfer);
  directoryTransferRef.current = directoryTransfer;
  sessionRef.current = sessionId;
  const closeDirectoryPicker = () => {
    directoryTransferRef.current = null;
    onCloseDirectoryTransfer();
  };

  const loadLocal = (path: string | null) => {
    const request = ++localRequest.current;
    localPathRef.current = path ?? undefined;
    setLocalLoading(true);
    setLocalError("");
    setLocalSelected([]);
    void invoke<DirListing>("list_local_dir", { path })
      .then((listing) => {
        if (request !== localRequest.current) return;
        localPathRef.current = listing.path;
        setLocal(listing);
      })
      .catch((error) => {
        if (request !== localRequest.current) return;
        const message = errorMessage(error);
        setLocalError(message);
        onNotify(tr("读取本地目录失败：{0}", message), "error");
      })
      .finally(() => { if (request === localRequest.current) setLocalLoading(false); });
  };

  const jumpTo = async (raw: string) => {
    let candidate = raw.trim();
    if (!candidate) return;
    if (/^[A-Za-z]:$/.test(candidate)) candidate += "\\";

    const request = ++localRequest.current;
    const absolute = /^([A-Za-z]:[\\/]|[\\/])/.test(candidate);
    let fellBack = false;
    setLocalLoading(true);

    for (;;) {
      try {
        const listing = await invoke<DirListing>("list_local_dir", { path: candidate });
        if (request !== localRequest.current) return;
        localPathRef.current = listing.path;
        setLocalLoading(false);
        setLocal(listing);
        setLocalSelected([]);
        setLocalError("");
        if (fellBack) onNotify(tr("目录不存在，已跳转到最近的一级：{0}", listing.path), "warn");
        return;
      } catch {
        if (request !== localRequest.current) return;
        if (!absolute) break;
        const parent = parentOf(candidate);
        if (!parent || parent === candidate) break;
        candidate = parent;
        fellBack = true;
      }
    }
    setLocalLoading(false);
    onNotify(tr("没有该目录"), "warn");
  };

  useEffect(() => {
    if (!directoryTransfer) return;
    setCompress(false);
    setExtractOnServer(true);
    loadLocal(localPathRef.current ?? null);
    return () => { localRequest.current++; };
  }, [directoryTransfer]);

  const createFolder = async (value: string) => {
    const parent = newFolder;
    const request = directoryTransfer;
    if (!parent || !request || creatingFolder) return;
    const name = value.trim();
    if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
      onNotify(tr("请输入有效的文件夹名称"), "warn");
      return;
    }
    const path = joinPath(parent, name);
    setNewFolder(null);
    setCreatingFolder(true);
    try {
      await invoke("create_local_dir", { path });
      if (directoryTransferRef.current === request) loadLocal(path);
    } catch (error) {
      onNotify(tr("创建文件夹失败：{0}", errorMessage(error)), "error");
    } finally {
      setCreatingFolder(false);
    }
  };

  const pickerOpen = directoryTransfer !== null;
  useEffect(() => {
    if (!pickerOpen || !hasNativeHost || roots !== null) return;
    void invoke<LocalRoot[]>("list_local_roots")
      .then((locations) => setRoots((current) => current ?? locations))
      .catch(() => undefined);
  }, [pickerOpen, roots]);

  const authorizeRoots = async () => {
    const request = directoryTransferRef.current;
    setAuthorizingRoots(true);
    try {
      const locations = await invoke<LocalRoot[]>("authorize_local_roots");
      setRoots(locations);
      if (directoryTransferRef.current !== request) return;
      const granted = locations.find((location) => !roots?.some((root) => root.path === location.path));
      if (granted) loadLocal(granted.path);
      else if (locations.length === 1) onNotify(tr("尚未获得本机公共目录权限"), "warn");
    } catch (error) {
      onNotify(tr("无法访问本机目录：{0}", errorMessage(error)), "error");
    } finally {
      setAuthorizingRoots(false);
    }
  };

  // Highlight the most specific root containing the current local path.
  const activeRoot = useMemo(() => {
    const path = local?.path.toLowerCase();
    if (!path || !roots) return null;
    let match: LocalRoot | null = null;
    for (const root of roots) {
      if (path.startsWith(root.path.toLowerCase())) {
        if (!match || root.path.length > match.path.length) match = root;
      }
    }
    return match?.path ?? null;
  }, [roots, local?.path]);

  const queueUploads = (
    items: FsEntry[], destination: DirListing, compress: boolean, extract: boolean, conflict: TransferConflict,
  ) => {
    const exclusions = uploadExclusions();
    const remoteDir = destination.path;
    const targets = new Map(destination.entries.map((entry) => [entry.name, entry]));
    const batch: QueuedTransfer[] = [];
    for (const item of items) {
      const displayName = compress ? item.name + ".zip" : item.name;
      const expectedTarget = targets.get(displayName);
      const expectedExtracted = targets.get(item.name);
      const archiveConflict = expectedTarget ? conflict : "reject";
      const extractConflict = expectedExtracted ? conflict : "reject";
      if (archiveConflict === "skip" || extract && extractConflict === "skip") continue;
      if (!compress) {
        batch.push({ name: displayName, total: item.size, file: {
          ...(item.kind === "dir" ? { folder: true, exclusions } : {}),
          direction: "up", source: { ...item, modified: item.kind === "file" ? item.modified : null },
          directory: remoteDir, conflict: archiveConflict, expectedTarget,
        } });
        continue;
      }
      let uploadedArchive: string | null = null;
      const run: QueuedTransfer["run"] = async ({ taskToken, resume, progressFor, setPhase, trackPartial }) => {
        const transport = sessionRef.current;
        if (!transport) throw new Error(tr("请连接服务器后再试"));
        let archivePath: string | null = null;
        try {
          if (!uploadedArchive) {
            setPhase("compressing", item.kind === "file" ? item.size : 0);
            const archive = await invoke<CompressedArchive>("compress_path", {
              path: item.path, exclusions, taskToken, onProgress: progressFor("compressing"),
            });
            archivePath = archive.path;
            setPhase("preparing", archive.size);
            trackPartial(remoteDir);
            uploadedArchive = await invoke<string>("upload_file", {
              sessionId: transport, localPath: archive.path, remoteDir, resume, conflict: archiveConflict,
              taskToken, onProgress: progressFor("transferring"), expectedTarget,
            });
          }
          if (extract && uploadedArchive) {
            setPhase("extracting");
            const removed = await invoke<boolean>("extract_remote", {
              sessionId: transport, archivePath: uploadedArchive, targetDir: remoteDir,
              entryName: item.name, directory: item.kind === "dir", conflict: extractConflict,
              expectedTarget: expectedExtracted, retrying: resume, taskToken,
            });
            if (!removed) onNotify(tr("已解压，远程压缩包已保留。"), "warn");
          }
        } finally {
          if (archivePath) void invoke("delete_local", { path: parentOf(archivePath) ?? archivePath }).catch(() => undefined);
          onRemoteChanged(remoteDir);
        }
      };
      batch.push({ name: displayName, total: 0, run });
    }
    enqueueTasks("up", "remote:" + remoteDir, batch);
    return batch.length;
  };

  const queueDownloads = (items: FsEntry[], localDir: string, targets: Map<string, FsEntry>, policy: TransferConflict) => {
    const batch: QueuedTransfer[] = [];
    for (const item of items) {
      const expectedTarget = targets.get(localNameKey(item.name));
      const conflict = expectedTarget ? policy : "reject";
      if (conflict === "skip") continue;
      batch.push({ name: item.name, total: item.size, file: {
        ...(item.kind === "dir" ? { folder: true } : {}),
        direction: "down", source: { ...item, modified: item.kind === "file" ? item.modified : null },
        directory: localDir, conflict, expectedTarget,
      } });
    }
    enqueueTasks("down", "local:" + localNameKey(localDir), batch);
  };

  const download = (items: FsEntry[]) => {
    if (!local || localLoading || localError || !sessionRef.current || !items.length) return;
    const targets = new Map(local.entries.map((entry) => [localNameKey(entry.name), entry]));
    if (items.some((item) => targets.has(localNameKey(item.name)))) {
      setDownloadConflict("skip");
      const allowOverwrite = items.every((item) => {
        const existing = targets.get(localNameKey(item.name));
        return !existing || item.kind !== "dir" && existing.kind === "file";
      });
      setDownloadPrompt({ items, localDir: local.path, targets, allowOverwrite });
    } else {
      queueDownloads(items, local.path, targets, "reject");
    }
  };

  const submitUpload = (
    items: FsEntry[], destination: DirListing, transport: string, compress: boolean, extract: boolean,
  ) => {
    if (sessionRef.current !== transport) throw new Error(tr("SSH 连接已变化，请重新上传"));
    const { collision, allowOverwrite } = uploadConflicts(items, destination.entries, compress, extract);
    if (collision) {
      setUploadPrompt({ items, destination, compress, extract, allowOverwrite, transport });
    } else {
      queueUploads(items, destination, compress, extract, "reject");
    }
  };

  const uploadDrop = async (path: string, files: string[]) => {
    const transport = sessionRef.current;
    if (!transport) return;
    if (dropInProgress.current || directoryTransferRef.current || uploadPrompt || downloadPrompt || droppedUpload) {
      onNotify(tr("请先完成当前的传输操作，再拖入文件"), "warn");
      return;
    }
    const request = Symbol();
    dropInProgress.current = request;
    try {
      const paths = [...new Set(files)];
      const [items, destination] = await Promise.all([
        invoke<FsEntry[]>("inspect_local_drop", { paths }),
        invoke<DirListing>("list_remote_dir", { sessionId: transport, path }),
      ]);
      if (dropInProgress.current !== request) return;
      if (directoryTransferRef.current) {
        onNotify(tr("请关闭文件选择窗口后重新拖入文件"), "warn");
        return;
      }
      if (!items.length) {
        onNotify(tr("拖入的项目无法读取，或不是普通文件和目录"), "warn");
        return;
      }
      if (items.length < paths.length) onNotify(tr("已跳过 {0} 个无法上传的项目", paths.length - items.length), "warn");
      if (sessionRef.current !== transport) throw new Error(tr("SSH 连接已变化，请重新上传"));
      setDroppedUpload({ items, destination, transport });
    } catch (error) {
      if (dropInProgress.current === request) onNotify(tr("无法准备上传：{0}", errorMessage(error)), "error");
    } finally {
      if (dropInProgress.current === request) dropInProgress.current = null;
    }
  };

  useLayoutEffect(() => {
    uploadDroppedFilesRef.current = (path, files) => void uploadDrop(path, files);
    return () => { uploadDroppedFilesRef.current = null; };
  });
  useEffect(() => () => { dropInProgress.current = null; }, []);

  const confirmDirectoryTransfer = async () => {
    const request = directoryTransfer;
    const transport = sessionRef.current;
    if (!request || !transport || !local || localLoading || localError || preparing === request) return;
    if (!remote.listing || remote.error || remote.loading) return;
    if (request.direction === "down") {
      if (!remote.selected.length) return;
      download(remote.selected);
      closeDirectoryPicker();
      return;
    }
    if (!localSelected.length) return;
    const items = localSelected;
    const extract = compress && extractOnServer;
    setPreparing(request);
    try {
      const destination = await invoke<DirListing>("list_remote_dir", { sessionId: transport, path: remote.listing.path });
      if (directoryTransferRef.current !== request) return;
      if (sessionRef.current !== transport) throw new Error(tr("连接已变化，请重新选择目录"));
      submitUpload(items, destination, transport, compress, extract);
      closeDirectoryPicker();
    } catch (error) {
      if (directoryTransferRef.current === request) onNotify(tr("无法准备上传：{0}", errorMessage(error)), "error");
    } finally {
      setPreparing((current) => current === request ? null : current);
    }
  };

  return (
    <>
      {directoryTransfer && sync && sync.sessionId === sessionId && <FolderSync request={sync}
        onBack={() => setSync(null)} onQueue={(direction, jobs) => {
          enqueueTasks(direction, direction === "up" ? "remote:" + sync.remote : "local:" + localNameKey(sync.local), jobs);
          closeDirectoryPicker();
        }} />}
      {directoryTransfer && !newFolder && !sync && (
        <div className="overlay">
          <section
            className="modal ft-picker"
            role="dialog"
            aria-modal="true"
            aria-label={directoryTransfer.direction === "up" ? tr("选择上传文件") : tr("选择下载位置")}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeDirectoryPicker();
              }
            }}
          >
            <header className="modal-head">
              <h2>{directoryTransfer.direction === "up" ? tr("选择上传文件") : tr("选择下载位置")}</h2>
              <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={closeDirectoryPicker}>
                <Icon name="close" size={16} />
              </button>
            </header>
            <p className="ft-picker-target">
              {directoryTransfer.direction === "up" ? tr("本机 → 远程") : tr("本机 ← 远程")}
              <span>{directoryTransfer.direction === "up" ? remote.listing?.path : local?.path}</span>
            </p>
            <div className="ft-picker-browser" inert={preparing === directoryTransfer}>
              <FilePane
                listing={local}
                loading={localLoading}
                error={localError}
                selected={directoryTransfer.direction === "up" ? localSelected : []}
                directoriesOnly={directoryTransfer.direction === "down"}
                onSelect={setLocalSelected}
                onOpen={(path) => loadLocal(path)}
                onUp={() => loadLocal(local?.parent ?? null)}
                onRefresh={() => loadLocal(local?.path ?? null)}
                roots={roots ?? []}
                activeRoot={activeRoot}
                onOpenRoot={(path) => loadLocal(path)}
                onAuthorizeRoots={isHarmony && (roots?.length ?? 0) < 4 ? authorizeRoots : undefined}
                authorizingRoots={authorizingRoots}
                onJump={(path) => void jumpTo(path)}
                onCreateFolder={directoryTransfer.direction === "down" && local && !localLoading && !localError && !creatingFolder
                  ? () => setNewFolder(local.path) : undefined}
              />
              <FilePane remote selectionOnly={remote.selectionOnly} roots={[]} listing={remote.listing}
                loading={remote.loading} error={remote.error} selected={remote.selected}
                directoriesOnly={directoryTransfer.direction === "up"} onSelect={remote.setSelected}
                onOpen={remote.browse} onJump={remote.browse}
                onRefresh={() => void remote.browse(remote.listing?.path ?? "/")}
                onUp={() => void remote.browse(remote.listing?.parent ?? "/")} />
            </div>
            {directoryTransfer.direction === "up" && (
              <div className="ft-picker-options" inert={preparing === directoryTransfer}>
                <UploadCompressionOptions directories={localSelected.some((entry) => entry.kind === "dir")}
                  compress={compress}
                  extract={extractOnServer}
                  onCompressChange={setCompress}
                  onExtractChange={setExtractOnServer}
                />
              </div>
            )}
            <footer className="modal-foot">
              <span className="ft-picker-selection">{tr("已选")} {directoryTransfer.direction === "up" ? localSelected.length : remote.selected.length} {tr("项")}</span>
              <button type="button" className="btn small"
                disabled={!sessionId || !local || localLoading || !!localError || creatingFolder || preparing === directoryTransfer ||
                  !remote.listing || remote.loading || !!remote.error}
                onClick={() => {
                  if (!sessionId || !remote.listing || !local) return;
                  const folder = (selected: FsEntry[], path: string) =>
                    selected.length === 1 && selected[0].kind === "dir" ? selected[0].path : path;
                  setSync({ sessionId, direction: directoryTransfer.direction,
                    local: folder(localSelected, local.path), remote: folder(remote.selected, remote.listing.path) });
                }}>{en ? "Sync folders" : "同步文件夹"}</button>
              <span className="spacer" />
              <button className="btn ghost small" type="button" autoFocus onClick={closeDirectoryPicker}>{tr("取消")}</button>
              <button
                className="btn primary small"
                type="button"
                disabled={!sessionId || !local || localLoading || !!localError || creatingFolder || preparing === directoryTransfer ||
                  !remote.listing || remote.loading || !!remote.error ||
                  (directoryTransfer.direction === "up" ? !localSelected.length : !remote.selected.length)}
                onClick={() => void confirmDirectoryTransfer()}
              >
                {directoryTransfer.direction === "up"
                  ? preparing === directoryTransfer ? tr("检查目标中…") : tr("上传")
                  : tr("下载到此处")}
              </button>
            </footer>
          </section>
        </div>
      )}

      {newFolder && (
        <PromptDialog
          state={{ mode: "mkdir", target: newFolder, title: tr("新建本机文件夹"), label: tr("文件夹名称"), value: "" }}
          onCancel={() => setNewFolder(null)}
          onSubmit={(name) => void createFolder(name)}
        />
      )}
      {droppedUpload && (
        <DroppedUploadDialog
          items={droppedUpload.items}
          remoteDir={droppedUpload.destination.path}
          existingEntries={droppedUpload.destination.entries}
          onCancel={() => setDroppedUpload(null)}
          onConfirm={(compress, extract, conflict) => {
            setDroppedUpload(null);
            if (sessionRef.current !== droppedUpload.transport) {
              onNotify(tr("SSH 连接已变化，请重新上传"), "warn");
              return;
            }
            const queued = queueUploads(droppedUpload.items, droppedUpload.destination, compress, extract, conflict);
            if (queued) onNotify(tr("已将 {0} 项加入上传队列", queued), "success");
          }}
        />
      )}
      {uploadPrompt && (
        <UploadConflictDialog
          items={uploadPrompt.items}
          remoteDir={uploadPrompt.destination.path}
          allowOverwrite={uploadPrompt.allowOverwrite}
          onCancel={() => setUploadPrompt(null)}
          onConfirm={(conflict) => {
            if (sessionRef.current === uploadPrompt.transport) {
              queueUploads(uploadPrompt.items, uploadPrompt.destination, uploadPrompt.compress, uploadPrompt.extract, conflict);
            } else {
              onNotify(tr("SSH 连接已变化，请重新上传"), "warn");
            }
            setUploadPrompt(null);
          }}
        />
      )}
      {downloadPrompt && (
        <div className="overlay">
          <section className="modal prompt-modal" role="dialog" aria-modal="true" aria-label={tr("下载冲突")}
            onKeyDown={(event) => { if (event.key === "Escape") setDownloadPrompt(null); }}>
            <header className="modal-head">
              <h2>{downloadPrompt.items.length === 1 ? tr("下载「{0}」", downloadPrompt.items[0].name) : tr("下载 {0} 项", downloadPrompt.items.length)}</h2>
            </header>
            <div className="modal-body">
              <TransferConflictChoice value={downloadConflict} onChange={setDownloadConflict}
                allowOverwrite={downloadPrompt.allowOverwrite}
              />
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn ghost small" type="button" autoFocus onClick={() => setDownloadPrompt(null)}>{tr("取消")}</button>
              <button className="btn primary small" type="button" onClick={() => {
                queueDownloads(downloadPrompt.items, downloadPrompt.localDir, downloadPrompt.targets, downloadConflict);
                setDownloadPrompt(null);
              }}>{tr("确定")}</button>
            </footer>
          </section>
        </div>
      )}
    </>
  );
}

/** Parent of an absolute POSIX or Windows path, or null at the root. */
function parentOf(path: string): string | null {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return null;
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (index < 0) return null;
  const parent = trimmed.slice(0, index);
  if (!parent) return trimmed.startsWith("\\") ? "\\" : "/";
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}
