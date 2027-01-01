import { tr, useLanguage } from "../lib/i18n.ts";
import { readPreference, writePreference } from "../lib/preferences.ts";
import type { WorkspaceAuth } from "../lib/workspaceAuth";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { writeText } from "../lib/platform";
import type { Connection, FsEntry, PreparedSession, ToastLevel, WorkspaceLink } from "../lib/types";
import type { DirectoryView, MonitorSettings, ResolvedTheme, TerminalSettings } from "../lib/settings";
import {TerminalLatency} from "../components/TerminalLatency";
import { MonitorPanel, latencyLevel } from "../components/MonitorPanel";
import { formatSshEndpoint } from "../lib/sshAddress";
import type { DirectoryFilter } from "../lib/directoryFilter";
import { Icon, type IconName } from "../components/Icon";
import { TerminalPanel } from "../components/TerminalPanel";
import type { SessionStatus, TerminalApi } from "../components/TerminalTabs";
import type { TransferWorkspaces } from "../lib/transferWorkspaces";
import type { WorkspaceSwitcher } from "../components/QuickSwitch";
import { RemoteDirectory } from "../components/RemoteDirectory";
import { Operations } from "../components/Operations";
import { TunnelPanel } from "../components/TunnelPanel";
import { TransferQueueMenu } from "../components/TransferQueue";
import { DirectoryTransfers, type DirectoryTransfer } from "../components/DirectoryTransfers";

type WorkspaceView = "terminal" | "tunnel" | "operations";

const VIEWS: { id: WorkspaceView; label: string; icon: IconName }[] = [
  { id: "terminal", get label() { return tr("终端"); }, icon: "terminal" },
  { id: "operations", get label() { return tr("运维"); }, icon: "activity" },
  { id: "tunnel", get label() { return tr("隧道"); }, icon: "globe" },
];

interface WorkspacePageProps {
  transferWorkspaces: TransferWorkspaces;
  connection: Connection;
  tile?:boolean;
  toggleTile?:()=>void;
  syncHosts?:()=>void;
  visible: boolean;
  registerSwitcher: (id: string, switcher: WorkspaceSwitcher | null) => void;
  workspace?: Promise<string>;
  /** Null signals transport loss. Undefined means the first connection is pending. */
  link?: WorkspaceLink | null;
  auth: WorkspaceAuth;
  prepared?: PreparedSession;
  monitorSettings: MonitorSettings;
  terminalSettings: TerminalSettings;
  directoryFilter: DirectoryFilter;
  directoryView: DirectoryView;
  onDirectoryFilterChange: (filter: DirectoryFilter) => void;
  theme: ResolvedTheme;
  onBack: () => void;
  disconnecting: boolean;
  onDisconnect: (connectionId: string) => void;
  onNotify: (message: string, level?: ToastLevel) => void;
  /** 右下角常驻提醒（长文本，手动关闭）。 */
  onAlert: (title: string, body: string) => void;
}

const CachedTerminal = memo(TerminalPanel);
const CachedDirectory = memo(RemoteDirectory);

function readStoredNumber(key: string, fallback: number) {
  const raw = readPreference(key);
  const parsed = raw === null ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readStoredFlag(key: string, fallback: boolean) {
  const raw = readPreference(key);
  return raw === null ? fallback : raw === "1";
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export const WorkspacePage = memo(function WorkspacePage({
  connection,
  visible,
  registerSwitcher,
  transferWorkspaces,
  workspace,
  link,
  auth,
  prepared,
  monitorSettings,
  terminalSettings,
  directoryFilter,
  directoryView,
  onDirectoryFilterChange,
  theme,
  onBack,tile,toggleTile,syncHosts,
  disconnecting,
  onDisconnect,
  onNotify,
  onAlert,
}: WorkspacePageProps) {
  useLanguage();
  const [terminalStatus, setTerminalStatus] = useState<SessionStatus>(
    "connecting"
  );
  const sessionId = link?.id ?? null;
  const latencyMs = link?.latencyMs ?? null;
  const connectionStatus = link
    ? "connected"
    : terminalStatus === "reconnecting" || (link === null && terminalStatus === "connecting") ? "reconnecting"
      : terminalStatus === "connecting" ? "connecting" : "closed";
  const waitingForConnection = connectionStatus === "connecting" || connectionStatus === "reconnecting";
  const latencyHint = link
    ? latencyMs === null ? tr("SSH 延迟暂无数据") : tr("SSH 延迟 {0} ms", latencyMs)
    : undefined;
  const [view, setView] = useState<WorkspaceView>("terminal");
  useEffect(()=>{if(tile)setView("terminal")},[tile]);
  const [directoryTransfer, setDirectoryTransfer] = useState<DirectoryTransfer | null>(null);
  const refreshRemoteDirectory = useRef<((path: string) => void) | null>(null);
  const onFileSaved = useCallback((path: string) => {
    refreshRemoteDirectory.current?.(path.slice(0, path.lastIndexOf("/")) || "/");
  }, []);
  const uploadDroppedFiles = useRef<((path: string, files: string[]) => void) | null>(null);
  const [tunnelMounted, setTunnelMounted] = useState(false);
  const activateView = (next: WorkspaceView) => {
    if (next === "tunnel") setTunnelMounted(true);
    setView(next);
  };
  const [leftWidth, setLeftWidth] = useState(() => Math.max(180, readStoredNumber("farink.ws.left", 240)));
  const [rightWidth, setRightWidth] = useState(() => clamp(readStoredNumber("farink.ws.right", 340), 260, 560));
  const [leftOpen, setLeftOpen] = useState(() => readStoredFlag("farink.ws.left.open", true));
  const [rightOpen, setRightOpen] = useState(() => readStoredFlag("farink.ws.right.open", true));
  const bodyRef = useRef<HTMLDivElement>(null);
  const resizeCleanup = useRef<(() => void) | null>(null);
  const terminalApi = useRef<TerminalApi | null>(null);
  useEffect(() => {
    registerSwitcher(connection.id, {
      targets: visibleOnly => terminalApi.current?.targets?.(visibleOnly) ?? [],
      unsavedFiles: () => [
        ...(terminalApi.current?.dirtyFiles() ?? []),
        ...(terminalApi.current?.unsavedLog?.() ? [tr("本地终端日志")] : []),
      ],
      pendingTransfers: () => transferWorkspaces.pendingCount(connection.id),
      tabs: () => terminalApi.current?.tabs() ?? [],
      activateTab: (id) => {
        setView("terminal");
        terminalApi.current?.activateTab(id);
      },
    });
    return () => registerSwitcher(connection.id, null);
  }, [connection.id, registerSwitcher, transferWorkspaces]);
  const [revealTarget, setRevealTarget] = useState<{ path: string | null; nonce: number } | null>(
    null
  );
  // 终端里点了一个路径：展开左侧文件面板并跳过去（文件则落到它所在的目录）。
  const revealPath = useCallback((path: string) => {
    setLeftOpen(true);
    setRevealTarget((current) => ({ path, nonce: (current?.nonce ?? 0) + 1 }));
  }, []);
  const revealHome = useCallback(() => {
    setRevealTarget((current) => ({ path: null, nonce: (current?.nonce ?? 0) + 1 }));
  }, []);
  const directoryActions = useMemo(() => ({
    atTerminalPrompt: () => terminalApi.current?.atPrompt() ?? false,
    onOpenInTerminal: (path: string) => terminalApi.current?.cd(path) ?? null,
    onOpenInNewTerminal: (path: string) => terminalApi.current?.openAt(path) ?? false,
    onUploadTo: (path: string) => setDirectoryTransfer({ direction: "up", path }),
    onDropFiles: visible && view === "terminal"
      ? (path: string, files: string[]) => uploadDroppedFiles.current?.(path, files) : undefined,
    onDownload: (item: FsEntry) => setDirectoryTransfer({ direction: "down", items: [item] }),
  }), [visible, view]);

  // Panel widths live in CSS variables. Dragging writes them straight to the
  // DOM, so resizing never re-renders the workspace tree.
  useLayoutEffect(() => {
    const style = bodyRef.current?.style;
    if (!style) return;
    style.setProperty("--left-panel-width", `${leftWidth}px`);
    style.setProperty("--right-panel-width", `${rightWidth}px`);
  }, [leftWidth, rightWidth]);

  useEffect(() => {
    writePreference("farink.ws.left", String(leftWidth));
  }, [leftWidth]);

  useEffect(() => {
    writePreference("farink.ws.right", String(rightWidth));
  }, [rightWidth]);

  useEffect(() => {
    writePreference("farink.ws.left.open", leftOpen ? "1" : "0");
  }, [leftOpen]);

  useEffect(() => {
    writePreference("farink.ws.right.open", rightOpen ? "1" : "0");
  }, [rightOpen]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const directory = body?.querySelector<HTMLElement>(".ws-directory");
    if (!body || !directory) return;
    const panels = body.querySelectorAll<HTMLElement>(":scope > .term-panel, :scope > .monitor");
    const updateCoverage = () => {
      if (!body.clientWidth) return;
      for (const panel of panels) {
        panel.inert = directory.offsetWidth >= panel.offsetLeft + panel.offsetWidth;
      }
    };
    const observer = new ResizeObserver(updateCoverage);
    observer.observe(directory);
    for (const panel of panels) observer.observe(panel);
    updateCoverage();
    return () => {
      observer.disconnect();
      for (const panel of panels) panel.inert = false;
    };
  }, [leftOpen, rightOpen]);

  useLayoutEffect(() => () => resizeCleanup.current?.(), [visible, view, leftOpen, rightOpen]);

  const directoryWidthLimit = (divider: HTMLElement) => {
    const max = Math.max(0, (bodyRef.current?.clientWidth ?? 0) - divider.offsetWidth);
    return { min: Math.min(180, max), max };
  };

  const startResize = (panel: "left" | "right") => (event: ReactPointerEvent<HTMLDivElement>) => {
    const body = bodyRef.current;
    if (!body || event.button !== 0 || !event.isPrimary) return;
    resizeCleanup.current?.();
    event.preventDefault();
    const divider = event.currentTarget;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.matches(".ws-splitter")) focused.blur();
    divider.setPointerCapture(event.pointerId);
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = panel === "left"
      ? (divider.parentElement?.clientWidth ?? leftWidth) - divider.offsetWidth
      : rightWidth;
    const property = panel === "left" ? "--left-panel-width" : "--right-panel-width";
    const originalWidth = body.style.getPropertyValue(property);
    let latest = startWidth;
    let frame = 0;
    let moved = false;

    const apply = () => {
      frame = 0;
      body.style.setProperty(property, `${latest}px`);
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const delta = panel === "left" ? moveEvent.clientX - startX : startX - moveEvent.clientX;
      if (!moved && delta === 0) return;
      moved = true;
      const { min, max } = panel === "left" ? directoryWidthLimit(divider) : { min: 260, max: 560 };
      latest = clamp(startWidth + delta, min, max);
      // At most one DOM write per frame; no React state updates while dragging.
      if (!frame) frame = window.requestAnimationFrame(apply);
    };
    const cleanup = () => {
      if (frame) window.cancelAnimationFrame(frame);
      document.body.classList.remove("is-resizing");
      divider.classList.remove("is-dragging");
      body.style.setProperty(property, originalWidth);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      divider.removeEventListener("lostpointercapture", onEnd);
      window.removeEventListener("blur", finish);
      if (divider.hasPointerCapture(pointerId)) divider.releasePointerCapture(pointerId);
      resizeCleanup.current = null;
    };
    const finish = () => {
      cleanup();
      if (!moved) return;
      apply();
      if (panel === "left") setLeftWidth(latest);
      else setRightWidth(latest);
    };
    const onEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId === pointerId) finish();
    };

    resizeCleanup.current = cleanup;
    document.body.classList.add("is-resizing");
    divider.classList.add("is-dragging");
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
    divider.addEventListener("lostpointercapture", onEnd);
    window.addEventListener("blur", finish);
  };

  const system = connection.system;
  const endpoint = formatSshEndpoint(connection.host, connection.port);
  const name = connection.name.trim().toLowerCase();
  const showsHost = name === connection.host.toLowerCase() || name === `[${connection.host.toLowerCase()}]`;
  const showsEndpoint = name === endpoint.toLowerCase();
  const systemDetail = [system?.os, system?.kernel, system?.arch, system?.hostname]
    .filter(Boolean)
    .join(" · ");
  const copyHostInfo = () => {
    const lines = [tr("用户：{0}", connection.username), tr("IP：{0}", endpoint)];
    if (system?.os) lines.push(tr("系统：{0}", system.os));
    if (system?.kernel) lines.push(tr("内核：{0}", system.kernel));
    if (system?.arch) lines.push(tr("架构：{0}", system.arch));
    if (system?.hostname) lines.push(tr("主机名：{0}", system.hostname));
    const text = lines.join("\n");
    void writeText(text)
      .then(() => onNotify(tr("已复制主机信息"), "success"))
      .catch(() => onNotify(text));
  };

  return (
    <div className="ws">
      <header className="ws-head">
        <button
          className="back-btn"
          type="button"
          aria-label={tr("返回首页")}
          title={tr("返回首页（保持会话）")}
          onClick={onBack}
        >
          <Icon name="home" size={16} />
        </button>

        <div className="ws-title">
          <h1 title={endpoint}>
            {connection.color && <i className={`env-dot ${connection.color}`} />}
            {connection.name}
          </h1>
          <div className="ws-meta">
            <span className="ws-meta-item">
              <i>{tr("用户")}</i>
              {connection.username}
            </span>
            {!showsEndpoint && (!showsHost || connection.port !== 22) && (
              <span className="ws-meta-item">
                <i>{showsHost ? tr("端口") : "IP"}</i>
                {showsHost ? connection.port : endpoint}
              </span>
            )}
            {system?.os && (
              <span className="ws-meta-item ws-meta-system" title={systemDetail}>
                <i>{tr("系统")}</i>
                <span className="ws-meta-os">{system.os}</span>
              </span>
            )}
            <button
              className="ws-copy"
              type="button"
              title={tr("复制主机信息")}
              aria-label={tr("复制主机信息")}
              onClick={copyHostInfo}
            >
              <Icon name="copy" size={13} />
            </button>
          </div>
        </div>

        <div className="ws-head-right">
          {toggleTile&&<button className="btn ghost small" onClick={toggleTile}>{tile?"↗":"▦"} {connection.host && (tile? "1×1":"2×2")}</button>}
          {tile&&<button className="btn ghost small" onClick={syncHosts}>{tr("同步输入")}</button>}
          <div className="ws-panel-toggles">
            <button
              className={`icon-btn small ${leftOpen ? "is-on" : ""}`}
              type="button"
              hidden={view !== "terminal"}
              title={leftOpen ? tr("收起目录") : tr("展开目录")}
              aria-label={leftOpen ? tr("收起目录") : tr("展开目录")}
              onClick={() => setLeftOpen((value) => !value)}
            >
              <Icon name="folderOpen" size={14} />
            </button>
            <button
              className={`icon-btn small ${rightOpen ? "is-on" : ""}`}
              type="button"
              hidden={view !== "terminal"}
              title={rightOpen ? tr("收起监控") : tr("展开监控")}
              aria-label={rightOpen ? tr("收起监控") : tr("展开监控")}
              onClick={() => setRightOpen((value) => !value)}
            >
              <Icon name="activity" size={14} />
            </button>
            {visible && <TransferQueueMenu workspaces={transferWorkspaces} preferredId={connection.id} />}
          </div>
          <span className="ws-live" data-state={connectionStatus} title={latencyHint}>
            <span
              className={`dot ${connectionStatus === "closed" ? "offline" : "idle"}`}
              data-latency={latencyMs === null ? undefined : latencyLevel(latencyMs)}
              role={latencyHint ? "img" : undefined}
              aria-label={latencyHint}
              aria-hidden={latencyHint ? undefined : true}
            />
            <span role="status">
              {connectionStatus === "connected"
                ? terminalStatus === "closed" && view === "terminal" ? tr("Shell 已结束") : tr("已连接")
                : connectionStatus === "reconnecting" ? tr("正在重连")
                  : connectionStatus === "connecting" ? tr("连接中") : tr("已断开")}
            </span>
          </span>
          {view === "terminal" && terminalStatus === "closed" && workspace && <button className="btn ghost small ws-retry" type="button"
            disabled={disconnecting} onClick={() => terminalApi.current?.reconnect()}>
            <Icon name="refresh" size={13} />{link ? tr("重新打开终端") : tr("立即重连")}
          </button>}
          <div className="ws-views" role="tablist" aria-label={tr("工作区视图")}>
            {VIEWS.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={view === item.id}
                  tabIndex={view === item.id ? 0 : -1}
                  className={view === item.id ? "is-active" : ""}
                  title={item.label}
                  onClick={() => activateView(item.id)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    const next = (index + (event.key === "ArrowLeft" ? -1 : 1) + VIEWS.length) % VIEWS.length;
                    activateView(VIEWS[next].id);
                    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
                  }}
                >
                  <Icon name={item.icon} size={13} />
                  {item.label}
                </button>
            ))}
          </div>
          <button className="btn danger small" type="button" disabled={disconnecting}
            onClick={() => onDisconnect(connection.id)}>
            {disconnecting ? tr("正在断开…") : tr("断开")}
          </button>
        </div>
      </header>

      <div className={`ws-body${rightOpen&&!tile ? " has-monitor" : ""}`} ref={bodyRef} hidden={view !== "terminal"}>
        {leftOpen && <div className="ws-directory-slot" aria-hidden="true" />}

        <TerminalLatency.Provider value={latencyMs}>
        <CachedTerminal
          sessionId={sessionId}
          visible={visible && view === "terminal"}
          connection={connection}
          workspace={workspace}
          auth={auth}
          waitingForConnection={waitingForConnection}
          prepared={prepared}
          autoReconnect={terminalSettings.autoReconnect}
          resumeTabs={terminalSettings.resumeSession}
          revealHomeOnNewTerminal={terminalSettings.startInHome}
          copyOnSelect={terminalSettings.copyOnSelect}
          shellIntegration={terminalSettings.shellIntegration}
          colors={terminalSettings.colors}
          onPathClick={revealPath}
          onFileSaved={onFileSaved}
          onNewTerminalHome={revealHome}
          theme={theme}
          apiRef={terminalApi}
          onStatus={setTerminalStatus}
          onNotify={onNotify}
        />
        </TerminalLatency.Provider>

        {rightOpen && !tile && (
          <div
            className="ws-splitter"
            role="separator"
            aria-orientation="vertical"
            aria-label={tr("调整监控宽度")}
            tabIndex={0}
            onPointerDown={startResize("right")}
            onKeyDown={(event) => {
              const step = event.shiftKey ? 80 : 24;
              const next = { ArrowLeft: rightWidth + step, ArrowRight: rightWidth - step, Home: 260, End: 560 };
              if (!(event.key in next)) return;
              event.preventDefault();
              setRightWidth(clamp(next[event.key as keyof typeof next], 260, 560));
            }}
          />
        )}
        <MonitorPanel hostId={connection.id} name={connection.name} open={rightOpen&&!tile} visible={visible && view === "terminal"}
          link={link} connectionStatus={connectionStatus} monitorSettings={monitorSettings}
          onAlert={onAlert} onNotify={onNotify} />

        {leftOpen && !tile && (
          <div className="ws-directory">
            <CachedDirectory
              key={connection.id}
              connectionId={connection.id}
              sessionId={sessionId}
              filter={directoryFilter}
              view={directoryView}
              onFilterChange={onDirectoryFilterChange}
              documents={terminalApi}
              onNotify={onNotify}
              {...directoryActions}
              refreshDirectoryRef={refreshRemoteDirectory}
              navigateTo={revealTarget}
            />
            <div
              className="ws-splitter"
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={tr("调整目录宽度")}
              onPointerDown={startResize("left")}
              onKeyDown={(event) => {
                const divider = event.currentTarget;
                const { min, max } = directoryWidthLimit(divider);
                const width = (divider.parentElement?.clientWidth ?? leftWidth) - divider.offsetWidth;
                const step = event.shiftKey ? 80 : 24;
                const next = { ArrowLeft: width - step, ArrowRight: width + step, Home: min, End: max };
                if (!(event.key in next)) return;
                event.preventDefault();
                setLeftWidth(clamp(next[event.key as keyof typeof next], min, max));
              }}
            />
          </div>
        )}
      </div>

      <DirectoryTransfers
        sessionId={sessionId}
        connection={connection}
        transferWorkspaces={transferWorkspaces}
        directoryTransfer={directoryTransfer}
        onCloseDirectoryTransfer={() => setDirectoryTransfer(null)}
        onRemoteChanged={(path) => refreshRemoteDirectory.current?.(path)}
        uploadDroppedFilesRef={uploadDroppedFiles}
        onNotify={onNotify}
      />

      {visible && view === "operations" && (sessionId
        ? <Operations key={sessionId} host={connection.name} sessionId={sessionId} />
        : <p className="tree-empty">{tr("等待连接")}</p>)}

      {tunnelMounted && (
        <div className="tunnel-host" hidden={view !== "tunnel"}>
          <TunnelPanel
            key={link?.id ?? "disconnected"}
            connected={Boolean(link)}
            workspace={workspace}
            connectionId={connection.id}
            tunnels={connection.tunnels}
            agentForward={connection.agentForward}
            active={visible && view === "tunnel"}
            onNotify={onNotify}
          />
        </div>
      )}

    </div>
  );
});
