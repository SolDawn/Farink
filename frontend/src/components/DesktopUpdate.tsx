import { tr } from "../lib/i18n.ts";
import { writePreference } from "../lib/preferences";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Channel, invoke, isTauri, isHarmony } from "../lib/platform";
import { errorMessage } from "../lib/error";
import { formatSize } from "../lib/fs";
import { UnsavedFiles } from "./UnsavedFiles";
import { Icon } from "./Icon";
import { GitHubMark } from "./GitHubMark";

interface Release {
  version: string;
  notes: string | null;
}

interface Progress {
  received: number;
  total: number | null;
}

export const UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000;

type UpdateDownload =
  | { status: "ready"; release: Release }
  | { status: "downloading"; release: Release; progress: Progress | null; rate?: number }
  | { status: "failed"; release: Release | null; error: string };

const PROJECT = import.meta.env.MODE === "harmonyos" ? "" : "https://github.com/SolDawn/Farink/releases";
export type UpdateController = ReturnType<typeof useDesktopUpdate>;

export function useDesktopUpdate() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [update, setUpdate] = useState<UpdateDownload | null>(null);
  const [checking, setChecking] = useState(false);
  const [lastCheck, setLastCheck] = useState(0);
  const alive = useRef(false);
  const busy = useRef(false);
  const ready = useRef(false);

  const check = useCallback(async () => {
    if (!alive.current || busy.current || ready.current) return;
    busy.current = true;
    setChecking(true);
    let release: Release | null = null;
    try {
      const configured = await invoke<boolean>("update_enabled");
      if (!alive.current) return;
      setEnabled(configured);
      if (!configured) { setUpdate(null); return; }
      release = await invoke<Release | null>("check_update");
      if (!alive.current) return;
      setLastCheck(Date.now());
      if (!release) { setUpdate(null); return; }
      setUpdate({ status: "downloading", release, progress: null });
      const started = performance.now();
      await invoke("download_update", {
        version: release.version,
        onProgress: new Channel<Progress>((progress) => {
          if (!alive.current) return;
          const elapsed = performance.now() - started;
          const rate = elapsed >= 500 ? progress.received * 1000 / elapsed : undefined;
          setUpdate((current) => current?.status === "downloading" && current.release === release
            ? { ...current, progress, rate } : current);
        }),
      });
      if (!alive.current) return;
      ready.current = true;
      setUpdate({ status: "ready", release });
    } catch (failure) {
      if (alive.current) {
        setUpdate({ status: "failed", release, error: errorMessage(failure) });
      }
    } finally {
      busy.current = false;
      if (alive.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!isTauri || isHarmony) { setEnabled(false); return; }
    alive.current = true;
    // Preferences from older releases must never suppress a required update.
    for (const name of ["skip", "check", "download"]) writePreference("farink.updates." + name, null);
    void check();
    const timer = window.setInterval(check, UPDATE_INTERVAL_MS);
    return () => { alive.current = false; window.clearInterval(timer); };
  }, [check]);

  return { update, checking, enabled, lastCheck, check };
}

export function UpdateActions({ controller, onInstall, onClose }: {
  controller: UpdateController; onInstall: (version: string) => void; onClose?: () => void;
}) {
  const { update, checking, check } = controller;
  const [error, setError] = useState("");
  const open = (url: string) => {
    setError("");
    void invoke("open_external", { url }).catch((failure) => setError(errorMessage(failure)));
  };
  return <div className="settings-inline-actions update-actions">
    {update?.status === "ready" ?
      <button className="btn primary small" type="button" onClick={() => { onClose?.(); onInstall(update.release.version); }}>{tr("重启更新")}</button>
      : controller.enabled !== false && update?.status !== "downloading" &&
        <button className={onClose ? "btn ghost small" : "btn"} type="button" disabled={checking} onClick={() => void check()}>{!onClose && <Icon name="refresh" size={14} />}{checking ? tr("正在检查…") : update?.status === "failed" ? tr("立即重试") : tr("检查更新")}</button>}
    {!onClose && PROJECT && !isHarmony && (
      <button className="btn" type="button" onClick={() => open(PROJECT)}>
        <GitHubMark />{tr("GitHub 发布页")}
      </button>
    )}
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function UpdateSummary({ controller }: { controller: UpdateController }) {
  const { update, checking, enabled, lastCheck } = controller;
  if (enabled === false) return null;
  if (update?.status === "failed") return <span role="alert">{update.error}</span>;
  if (update?.status === "downloading") {
    const p = update.progress;
    return <div className="tb-update-progress" role="status">
      <progress aria-label={tr("更新下载进度")} max={p?.total || undefined} value={p?.total ? Math.min(p.received, p.total) : undefined} />
      <span>{p ? formatSize(p.received) + (p.total ? " / " + formatSize(p.total) + " · " + Math.min(100, Math.floor(100 * p.received / p.total)) + "%" : "") : tr("正在连接…")}
        {update.rate ? " · " + formatSize(update.rate) + "/s" : ""}</span>
    </div>;
  }
  if (update) return <div>{tr("更新已就绪 v")}{update.release.version}
    {update.release.notes && <details className="update-notes"><summary>{tr("更新内容")}</summary><p>{update.release.notes}</p></details>}</div>;
  return <>{checking ? tr("正在检查…") : lastCheck ? tr("当前已是最新版本") : tr("尚未检查")}</>;
}

export function DesktopUpdateIndicator({ update, controller, onInstall }: {
  update: UpdateDownload;
  controller: UpdateController;
  onInstall: (version: string) => void;
}) {
  const { status, release } = update;
  const [open, setOpen] = useState(false);
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const label = status === "downloading" ? tr("正在下载更新") : status === "ready" ? tr("更新已就绪") : release ? tr("更新下载失败") : tr("检查更新失败");
  useLayoutEffect(() => {
    if (open) panel.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !control.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [open]);

  return (
    <div className="tb-update" ref={control}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}>
      <button ref={trigger} className={`tb-btn tb-update-trigger is-${status}`} type="button" title={label}
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen((current) => !current)}>
        <Icon name={status === "ready" ? "check" : "download"} size={15} />
      </button>
      {open && <div id={id} ref={panel} className="tb-update-popover" role="dialog" aria-label={tr("软件更新")} tabIndex={-1}>
        <header><strong>{label}</strong>{release && <span className="mono">v{release.version}</span>}</header>
        {(status === "failed" || status === "downloading") && <UpdateSummary controller={controller} />}
        <UpdateActions controller={controller} onInstall={onInstall} onClose={() => setOpen(false)} />
      </div>}
    </div>
  );
}

interface Blockers {
  drafts: string[];
  transfers: number;
}

export function UpdateInstallDialog({ version, notes, getBlockers, onResolve, onExit }: {
  version: string;
  notes?: string | null;
  getBlockers: () => Blockers;
  onResolve: () => void;
  onExit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const starting = useRef(false);
  const [blockers, setBlockers] = useState(getBlockers);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    // A keystroke intended for a terminal must not immediately restart the app.
    heading.current?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);

  const blocked = blockers.drafts.length > 0 || blockers.transfers > 0;
  useEffect(() => {
    if (!blocked) return;
    const timer = window.setInterval(() => setBlockers(getBlockers()), 1000);
    return () => window.clearInterval(timer);
  }, [blocked, getBlockers]);

  const install = async () => {
    if (starting.current) return;
    const latest = getBlockers();
    setBlockers(latest);
    setError("");
    if (latest.drafts.length || latest.transfers) return;
    starting.current = true;
    setBusy(true);
    try {
      await invoke("install_update", { version });
    } catch (failure) {
      setError(errorMessage(failure));
      setBusy(false);
      starting.current = false;
    }
  };

  return (
    <dialog ref={dialog} className="modal close-modal update-install-dialog" aria-label={tr("安装 Farink 更新")}
      onCancel={(event) => event.preventDefault()}>
      <header className="modal-head"><h2 ref={heading} tabIndex={-1}>{tr("需要更新至 Farink")} {version}</h2></header>
      <div className="modal-body">
        <p>{tr("更新已下载并通过校验。请重启更新后继续使用。安装时会断开 SSH 连接和隧道。")}</p>
        {notes && <details className="update-notes"><summary>{tr("更新内容")}</summary><p>{notes}</p></details>}
        {blocked && (
          <div role="alert">
            {blockers.transfers > 0 && <p>{tr("还有 {0} 个传输任务，请完成或取消后再安装。", blockers.transfers)}</p>}
            {blockers.drafts.length > 0 && <p>{tr("请先保存文件草稿。")}</p>}
            <UnsavedFiles paths={blockers.drafts} />
          </div>
        )}
        {error && <p className="close-error" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot">
        <span className="spacer" />
        <button className="btn ghost small" type="button" disabled={busy} onClick={onExit}>{tr("退出应用")}</button>
        {blocked
          ? <button className="btn primary small" type="button" onClick={onResolve}>{tr("返回处理")}</button>
          : <button className="btn primary small" type="button" disabled={busy} onClick={() => void install()}>
              {busy ? tr("正在安装…") : error ? tr("重试安装") : tr("重启更新")}
            </button>}
      </footer>
    </dialog>
  );
}
