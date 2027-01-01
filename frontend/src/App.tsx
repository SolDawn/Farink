import { tr, useLanguage } from "./lib/i18n.ts";
import { preferencesUnavailable, readPreference, writePreference } from "./lib/preferences";
import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { hasNativeHost, isHarmony, isMac, Channel, invoke } from "./lib/platform";
import type {
  Connection,
  PreparedSession,
  SessionEvent,
  SshMigrationEntry,
  ToastLevel,
  WorkspaceLink,
} from "./lib/types";
import { describeError, errorMessage, logError, type ErrorInfo } from "./lib/error";
import { WorkspaceAuth, sameDestination, connectionAddress, updateCredential, reassignCredential } from "./lib/workspaceAuth";
import { formatSshEndpoint } from "./lib/sshAddress";
import { sameTunnelEndpoints } from "./lib/types";
import { readDirectoryFilter, writeDirectoryFilter, type DirectoryFilter } from "./lib/directoryFilter";
import { HostKeyDialog, type HostKeyAlert } from "./components/HostKeyDialog";
import { TitleBar } from "./components/TitleBar";
import { ModalDialog } from "./components/ModalDialog";
import { TransferQueueMenu } from "./components/TransferQueue";
import { createTransferWorkspaces } from "./lib/transferWorkspaces";
import { UnsavedFiles } from "./components/UnsavedFiles";
import { DesktopUpdateIndicator, UpdateInstallDialog, useDesktopUpdate } from "./components/DesktopUpdate";
import { ConnectionsPage } from "./pages/ConnectionsPage";
import { CredentialDialog } from "./components/CredentialDialog";
import { Icon } from "./components/Icon";
import { CommandBroadcast, type BroadcastTarget } from "./components/CommandBroadcast";
import { QuickSwitch, type QuickSwitchEntry, type WorkspaceSwitcher } from "./components/QuickSwitch";
import { useAppExit } from "./lib/useAppExit";
import { flushDraftBackups } from "./lib/draftRecovery";
import { workspaceStorageKey } from "./lib/workspaceStorage";
import { pendingUploadSources } from "./lib/transferRecovery";
import {
  readMonitorSettings,
  writeMonitorSettings,
  readTerminalSettings,
  writeTerminalSettings,
  readDirectoryView,
  writeDirectoryView,
  readTheme,
  writeTheme,
  readCloseToBackground,
  writeCloseToBackground,
  resolveTheme,
  systemTheme,
  type MonitorSettings,
  type TerminalSettings,
  type Theme,
  type ResolvedTheme,
} from "./lib/settings";

// 首屏只需要连接列表；工作区（终端 + 传输 + 监控）、设置页和编辑器按需加载，
// 空闲时预取，避免进入时出现等待。
const WorkspacePage = lazy(() =>
  import("./pages/WorkspacePage").then((module) => ({ default: module.WorkspacePage }))
);
const ConnectionEditor = lazy(() =>
  import("./pages/ConnectionEditor").then((module) => ({ default: module.ConnectionEditor }))
);
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((module) => ({ default: module.SettingsPage }))
);

type Route = "connections" | "workspace" | "settings";

function readRoute(): Route {
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (hash === "workspace") return "workspace";
  if (hash === "settings") return "settings";
  return "connections";
}

const LATENCY_HISTORY_LENGTH = 40;

interface ToastItem {
  id: number;
  message: string;
  level: ToastLevel;
}

interface ConnectingState {
  connection: Connection;
  stage: string;
}

export default function App() {
  useLanguage();
  const [windowVisible, setWindowVisible] = useState(() => !document.hidden);
  useEffect(() => {
    if (!isHarmony) return;
    const sources = pendingUploadSources();
    if (sources) void invoke("prune_drop_copies", { retainedSources: [...sources] }).catch(() => undefined);
  }, []);
  useEffect(() => {
    const updateVisibility = () => setWindowVisible(!document.hidden);
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [route, setRoute] = useState<Route>(readRoute);
  const [restoreGroup, setRestoreGroup] = useState<Connection[]>([]);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [broadcast, setBroadcast] = useState<BroadcastTarget[] | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [migration, setMigration] = useState<SshMigrationEntry[] | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [sshReadError, setSshReadError] = useState("");
  const switchers = useRef(new Map<string, WorkspaceSwitcher>());
  const [transferWorkspaces] = useState(createTransferWorkspaces);
  const updates = useDesktopUpdate();
  const { update } = updates;
  const [installVersion, setInstallVersion] = useState<string | null>(null);
  const resolvingUpdateBlockers = useRef(false);
  const getUpdateBlockers = useCallback(() => {
    const workspaces = [...switchers.current.values()];
    return {
      drafts: [...new Set(workspaces.flatMap((workspace) => workspace.unsavedFiles()))],
      transfers: workspaces.reduce((count, workspace) => count + workspace.pendingTransfers(), 0),
    };
  }, []);
  const registerSwitcher = useCallback((id: string, switcher: WorkspaceSwitcher | null) => {
    if (switcher) switchers.current.set(id, switcher);
    else switchers.current.delete(id);
  }, []);
  const [activeId, setActiveId] = useState("");
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const [editor, setEditor] = useState<{ open: boolean; target: Connection | null; template?: Connection }>({
    open: false,
    target: null,
  });
  const [monitorSettings, setMonitorSettings] = useState<MonitorSettings>(() =>
    readMonitorSettings()
  );
  const [terminalSettings, setTerminalSettings] =
    useState<TerminalSettings>(readTerminalSettings);
  const [directoryFilter, setDirectoryFilter] = useState(readDirectoryFilter);
  const [directoryView, setDirectoryView] = useState(readDirectoryView);
  const changeDirectoryFilter = useCallback((next: DirectoryFilter) => {
    setDirectoryFilter(next);
    writeDirectoryFilter(next);
  }, []);
  const [disconnectDraft, setDisconnectDraft] = useState<{ id: string; paths: string[]; error?: string } | null>(null);
  const [closeToBackground, setCloseToBackground] = useState(readCloseToBackground);
  const { closeAsk, closeError, discardExit, exiting, backgroundPending, openCloseDialog,
    dismissClose, hideInBackground, requestClose, exitApp } = useAppExit(closeToBackground);
  const preparedRef = useRef<Record<string, PreparedSession>>({});
  const workspaceAuths = useRef<Partial<Record<string, WorkspaceAuth>>>({});
  const [switchTarget, setSwitchTarget] = useState<{ current: Connection; next: Connection; secret?: string; error?: string } | null>(null);
  const closingWorkspaces = useRef(new Set<string>());
  const [closingIds, setClosingIds] = useState<ReadonlySet<string>>(() => new Set());
  const switching = !!switchTarget && closingIds.has(switchTarget.current.id);
  const workspaceIds = useRef<Record<string, Promise<string>>>({});
  const [workspaceLinks, setWorkspaceLinks] = useState<
    Partial<Record<string, WorkspaceLink | null>>
  >({});

  const getWorkspace = useCallback((connection: Connection) => {
    const connectionId = connection.id;
    const existing = workspaceIds.current[connectionId];
    if (existing) return existing;

    const onTransport = new Channel<Omit<WorkspaceLink, "latencyHistory"> | null>();
    const workspace = invoke<string>("create_terminal_workspace", {
      connectionId, expectedConnection: connection,
      onTransport,
    });
    workspaceIds.current[connectionId] = workspace;
    onTransport.onmessage = (link) => {
      if (workspaceIds.current[connectionId] !== workspace) return;
      setWorkspaceLinks((current) => {
        if (!link) return { ...current, [connectionId]: null };
        const previous = current[connectionId];
        const history = previous?.id === link.id ? previous.latencyHistory : [];
        const latencyHistory = link.latencyMs === null
          ? history
          : [...history, link.latencyMs].slice(-LATENCY_HISTORY_LENGTH);
        return { ...current, [connectionId]: { ...link, latencyHistory } };
      });
    };
    return workspace;
  }, []);

  const dropWorkspace = useCallback((connectionId: string, alreadyClosed = false) => {
    const workspace = workspaceIds.current[connectionId];
    delete workspaceIds.current[connectionId];
    delete preparedRef.current[connectionId];
    delete workspaceAuths.current[connectionId];
    setWorkspaceLinks((current) => {
      if (!(connectionId in current)) return current;
      const next = { ...current };
      delete next[connectionId];
      return next;
    });
    if (alreadyClosed) return;
    return workspace
      ?.then((workspaceId) => invoke("close_terminal_workspace", { workspaceId }))
      .catch(() => undefined);
  }, []);

  const reloadConnections = useCallback(() => {
    if (!hasNativeHost) return Promise.resolve();
    return invoke<Connection[]>("list_connections")
      .then((stored) => {
        setSshReadError("");
        setConnections((current) => {
          const previousById = new Map(current.map((item) => [item.id, item]));
          return stored.map((item) => {
            const previous = previousById.get(item.id);
            return previous?.status === "online" ? { ...item, status: previous.status, lastUsed: previous.lastUsed } : item;
          });
        });
        setActiveId((current) =>
          workspaceAuths.current[current] || stored.some((item) => item.id === current) ? current : stored[0]?.id ?? ""
        );
      });
  }, []);
  const preferenceWarned = useRef(false);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(readTheme())
  );

  useEffect(() => {
    const apply = () => {
      const resolved = theme === "system" ? systemTheme() : theme;
      setResolvedTheme(resolved);
      document.documentElement.dataset.theme = resolved;
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", resolved === "light" ? "#eceef0" : "#08090a");
    };
    apply();
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastId = useRef(0);
  const [alertHistory, setAlertHistory] = useState<{ id: number; title: string; body: string; at: number }[]>([]);
  const [alerts, setAlerts] = useState<{ id: number; title: string; body: string }[]>([]);
  const alertId = useRef(0);
  const [connecting, setConnecting] = useState<ConnectingState | null>(null);
  const [connectionFailures, setConnectionFailures] = useState<Partial<Record<string, ErrorInfo>>>({});
  const [credential, setCredential] = useState<{
    address: string;
    kind: string;
    hop: boolean;
    rejected: boolean;
    submit: (secret: string, remember: boolean) => void;
  } | null>(null);
  const connectAttempt = useRef(0);
  const [hostKey, setHostKey] = useState<HostKeyAlert | null>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const connectingRef = useRef<string | null>(null);
  const pendingPrompt = useRef<string | null>(null);

  useEffect(() => {
    if (!hasNativeHost) return;
    void invoke<Connection[]>("list_connections")
      .then((stored) => {
        setSshReadError("");
        if (stored.length > 0) {
          setConnections(stored);
          setActiveId((current) =>
            stored.some((item) => item.id === current) ? current : stored[0].id
          );
        }
      })
      .catch((error) => {
        const info = describeError(error);
        setSshReadError(info.message);
        logError(info);
      });
  }, []);

  useEffect(() => {
    const idle = window.requestIdleCallback;
    const preload = () => {
      void import("./pages/WorkspacePage");
      void import("./pages/ConnectionEditor");
      void import("./pages/SettingsPage");
    };
    if (idle) {
      const handle = idle(preload, { timeout: 3000 });
      return () => window.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(preload, 1500);
    return () => window.clearTimeout(timer);
  }, []);

  const notify = useCallback((message: string, level: ToastLevel = "info") => {
    const id = ++toastId.current;
    setToasts((current) => [...current.slice(-2), { id, message, level }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 2600);
  }, []);

  useEffect(() => {
    const warn = () => {
      if (preferenceWarned.current) return;
      preferenceWarned.current = true;
      notify(tr("本地存储不可用，部分偏好可能无法保存。"), "warn");
    };
    if (preferencesUnavailable()) warn();
    window.addEventListener("farink-preference-error", warn);
    return () => window.removeEventListener("farink-preference-error", warn);
  }, [notify]);

  const refreshSsh = useCallback(async () => {
    try {
      await reloadConnections();
    } catch (error) {
      const message = errorMessage(error);
      setSshReadError(message);
      notify(isHarmony ? tr("读取本机连接失败：") + message : tr("读取 OpenSSH 配置失败：{0}", message), "error");
    }
  }, [reloadConnections, notify]);

  const showMigration = useCallback(async () => {
    try {
      const entries = await invoke<SshMigrationEntry[]>("preview_ssh_migration");
      setMigration(entries.length ? entries : null);
      if (!entries.length) await refreshSsh();
    } catch (error) {
      notify(tr("检查旧连接失败：{0}", errorMessage(error)), "error");
    }
  }, [notify, refreshSsh]);

  const migrateConnections = async () => {
    if (!migration || migrating) return;
    setMigrating(true);
    try {
      const count = await invoke<number>("migrate_ssh_connections", {
        choices: Object.fromEntries(migration.map((entry) => [entry.id, entry.alias])),
      });
      setMigration(null);
      await refreshSsh();
      notify(tr("已迁移 {0} 个连接到 OpenSSH", count), "success");
    } catch (error) {
      notify(tr("迁移失败：{0}", errorMessage(error)), "error");
    } finally {
      setMigrating(false);
    }
  };

  // 右下角常驻提醒：长文本、不自动消失，由用户关掉。
  const notifyAlert = useCallback((title: string, body: string) => {
    const id = ++alertId.current;
    const at = Date.now();
    setAlertHistory((current) => [{ id, title, body, at }, ...current.slice(0, 99)]);
    setAlerts((current) => [...current.slice(-3), { id, title, body }]);
  }, []);

  const navigate = useCallback((next: Route) => {
    window.location.hash = `#/${next}`;
    setRoute(next);
  }, []);
  const [panelRequest, setPanelRequest] = useState<"transfers" | "overview" | null>(null);
  useEffect(() => {
    if (!isHarmony) return;
    const openPage = () => {
      const page = window.farinkPage;
      delete window.farinkPage;
      setPanelRequest(page === "transfers" || page === "overview" ? page : null);
      if (page === "settings") navigate("settings");
      else if (page === "connections" || page === "transfers" || page === "overview") navigate("connections");
    };
    window.addEventListener("farink-open-page", openPage);
    openPage();
    return () => window.removeEventListener("farink-open-page", openPage);
  }, [navigate]);

  const showConnections = useCallback(() => navigate("connections"), [navigate]);

  useEffect(() => {
    const onHashChange = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const canOpenSwitcher = !broadcast && !connecting && !credential && !hostKey && !closeAsk && !installVersion && !disconnectDraft && !editor.open && !migration && !switchTarget;
  const readyVersion = update?.status === "ready" ? update.release.version : null;
  useEffect(() => {
    if (!readyVersion || !windowVisible || !canOpenSwitcher || switcherOpen) return;
    const showPrompt = () => {
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return false;
      if (resolvingUpdateBlockers.current) {
        const { drafts, transfers } = getUpdateBlockers();
        if (drafts.length || transfers) return false;
        resolvingUpdateBlockers.current = false;
      }
      setInstallVersion(readyVersion);
      return true;
    };
    // Leave other dialogs in front, including ones managed inside a workspace.
    if (showPrompt()) return;
    const timer = window.setInterval(() => {
      if (showPrompt()) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [canOpenSwitcher, getUpdateBlockers, readyVersion, switcherOpen, windowVisible]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcutModifier = isMac ? event.metaKey && !event.ctrlKey : event.metaKey || event.ctrlKey;
      if (shortcutModifier && event.key.toLowerCase() === "k") {
        if (!canOpenSwitcher || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) setSwitcherOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [canOpenSwitcher]);

  const active = workspaceAuths.current[activeId]?.connection;
  const effectiveRoute: Route =
    route === "settings"
      ? "settings"
      : route === "workspace" && active
        ? "workspace"
        : "connections";

  const clearConnectionFailure = (id: string) => {
    setConnectionFailures((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const [recent, setRecent] = useState<string[]>(() => {
    try {
      const value = JSON.parse(readPreference("farink.recent") ?? "[]");
      return Array.isArray(value) ? value.filter((id) => typeof id === "string").slice(0, 200) : [];
    } catch { return []; }
  });
  const [visits, setVisits] = useState<Record<string, number>>(() => {
    try {
      const value = JSON.parse(readPreference("farink.visits") ?? "{}");
      return Object.fromEntries(recent.filter((id) => Number.isSafeInteger(value[id])).map((id) => [id, value[id]]));
    } catch { return {}; }
  });
  const recordVisit = (id: string) => {
    const order = [id, ...recent.filter((previous) => previous !== id)].slice(0, 200);
    const times = Object.fromEntries(order.map((key) => [key, key === id ? Date.now() : visits[key]]));
    setVisits(times);
    writePreference("farink.visits", JSON.stringify(times));
    setRecent(order);
    writePreference("farink.recent", JSON.stringify(order));
  };

  const enterWorkspace = (connection: Connection) => {
    recordVisit(connection.id);
    clearConnectionFailure(connection.id);
    setOpenIds((current) =>
      current.includes(connection.id) ? current : [...current, connection.id]
    );
    setActiveId(connection.id);
    setConnections((current) =>
      current.map((item) =>
        item.id === connection.id ? { ...item, status: "online", lastUsed: tr("刚刚") } : item
      )
    );
    setEditor({ open: false, target: null });
    navigate("workspace");
  };

  const credentialSaveError = (error: unknown) => notify(tr("无法保存凭据：") + errorMessage(error), "error");

  const cancelConnect = () => {
    setRestoreGroup([]);
    connectAttempt.current += 1;
    const connectionId = connectingRef.current ?? pendingPrompt.current;
    pendingPrompt.current = null;
    connectingRef.current = null;
    if (connectionId) dropWorkspace(connectionId);
    setConnecting(null);
    setCredential(null);
  };

  // Connects, authenticates and opens the PTY before leaving the home page, so
  // the workspace first paint already contains terminal output and telemetry.
  const connect = async (
    connection: Connection,
    auth = new WorkspaceAuth(connection),
  ) => {
    if (connectingRef.current || closingWorkspaces.current.has(connection.id)) return;
    const live = workspaceAuths.current[connection.id];
    if (live) {
      if (sameDestination(live.connection, connection)) enterWorkspace(live.connection);
      else setSwitchTarget({ current: live.connection, next: connection });
      return;
    }
    pendingPrompt.current = null;
    connectingRef.current = connection.id;
    const attempt = ++connectAttempt.current;
    let workspace: Promise<string> | undefined;
    let opened = false;
    setConnecting({ connection, stage: tr("正在创建工作区") });

    try {
      if (!hasNativeHost) {
        workspaceAuths.current[connection.id] = auth;
        setConnecting(null);
        enterWorkspace(connection);
        return;
      }
      const eventChannel = new Channel<SessionEvent>();
      const prepared: PreparedSession = {
        connectionId: connection.id,
        sessionId: "",
        transportId: "",
        output: [],
        eventChannel,
        attached: false,
        closed: false,
      };

      // Buffer everything until the xterm view mounts and takes over.
      eventChannel.onmessage = (event) => {
        if (event.type === "data" && event.data) prepared.output.push(event.data);
        else if (event.type === "closed") prepared.closed = true;
      };

      workspace = getWorkspace(connection);
      const workspaceId = await workspace;
      if (attempt !== connectAttempt.current) return;
      setConnecting({ connection, stage: connection.proxyJump ? tr("正在通过跳板机建立终端会话") : tr("正在建立终端会话") });
      const response = await auth.open({
        workspaceId, cols: 120, rows: 32, onEvent: eventChannel,
      }, credentialSaveError, () => attempt === connectAttempt.current);

      if (attempt !== connectAttempt.current) return;
      if (response.challenge) {
        const challenge = response.challenge;
        pendingPrompt.current = connection.id;
        setConnecting(null);
        setCredential({
          ...challenge,
          submit: (value, remember) => {
            setCredential(null);
            auth.answer(challenge, value, remember);
            void connect(connection, auth);
          },
        });
        return;
      }
      const { id: sessionId, transportId } = response.session;
      prepared.sessionId = sessionId;
      prepared.transportId = transportId;
      workspaceAuths.current[connection.id] = auth;
      preparedRef.current[connection.id] = prepared;
      setConnecting(null);
      enterWorkspace(connection);
      opened = true;

      // Best-effort host identity probe; caches onto the connection so the home
      // card and workspace header can show it without reconnecting.
      void invoke<Connection>("refresh_system", { sessionId: transportId })
        .then((updated) => {
          if (workspaceIds.current[connection.id] !== workspace) return;
          auth.connection = { ...auth.connection, system: updated.system };
          setConnections((current) =>
            current.map((item) =>
              item.id === updated.id && sameDestination(item, connection) ? { ...item, system: updated.system } : item
            )
          );
        })
        .catch(() => undefined);
    } catch (error) {
      // Auth rejections arrive as `secretRequired`, not as thrown errors; a
      // network failure must not wipe the stored credential.
      if (attempt === connectAttempt.current) {
        setConnecting(null);
        const info = describeError(error);
        if (
          (info.code === "hostKeyChanged" || info.code === "hostKeyUnknown") &&
          info.host &&
          typeof info.port === "number" &&
          info.actual
        ) {
          pendingPrompt.current = connection.id;
          retryRef.current = () => void connect(connection, auth);
          setHostKey({
            host: info.host,
            port: info.port,
            expected: typeof info.expected === "string" ? info.expected : undefined,
            actual: info.actual,
            name: info.host === connection.host && info.port === connection.port
              ? connection.name
              : tr("跳板机 {0}", info.host),
          });
        } else {
          setRestoreGroup([]);
          logError(info);
          setConnectionFailures((current) => ({ ...current, [connection.id]: info }));
          if (effectiveRoute !== "connections") notify(tr("连接失败：{0}", info.message), "error");
        }
      }
    } finally {
      if (!opened && pendingPrompt.current !== connection.id && workspace && workspaceIds.current[connection.id] === workspace) {
        dropWorkspace(connection.id);
      }
      if (attempt === connectAttempt.current) connectingRef.current = null;
    }
  };

  useEffect(() => {
    if (!restoreGroup.length || connectingRef.current || connecting || credential || hostKey || switchTarget) return;
    const next = restoreGroup.find(item => !openIds.includes(item.id));
    if (!next) { setRestoreGroup([]); return; }
    const current = connections.find(item => item.id === next.id);
    if (!current || !sameDestination(current, next) || closingWorkspaces.current.has(next.id)) {
      setRestoreGroup([]);
      return;
    }
    void connect(current);
  }, [restoreGroup, openIds, connecting, credential, hostKey, switchTarget]);

  const closeActiveWorkspace = useCallback(async (id: string, discard: boolean, onBackupError: (message: string) => void) => {
    const auth = workspaceAuths.current[id];
    if (!auth || closingWorkspaces.current.has(id)) return false;
    const workspace = workspaceIds.current[id];
    closingWorkspaces.current.add(id);
    setClosingIds(new Set(closingWorkspaces.current));
    try {
      if (!discard) {
        try {
          await flushDraftBackups(workspaceStorageKey(auth.connection));
        } catch (error) {
          onBackupError(tr("本地草稿未能保存：") + errorMessage(error));
          return false;
        }
      }
      if (workspace) await invoke("close_terminal_workspace", { workspaceId: await workspace });
      if (workspaceIds.current[id] !== workspace || workspaceAuths.current[id] !== auth) return false;
      dropWorkspace(id, true);
      setOpenIds((ids) => ids.filter((openId) => openId !== id));
      setConnections((current) =>
        current.map((item) => item.id === id ? { ...item, status: "idle" } : item)
      );
      return true;
    } catch (error) {
      notify(tr("断开「{0}」失败，可重试：{1}", auth.connection.name, errorMessage(error)), "error");
      return false;
    } finally {
      closingWorkspaces.current.delete(id);
      setClosingIds(new Set(closingWorkspaces.current));
    }
  }, [dropWorkspace, notify]);

  const confirmSwitchTarget = async (discard = false) => {
    if (!switchTarget) return;
    const { next, secret } = switchTarget;
    if (!await closeActiveWorkspace(next.id, discard, (error) =>
      setSwitchTarget((current) => current === switchTarget ? { ...current, error } : current))) return;
    setSwitchTarget(null);
    showConnections();
    void connect(next, new WorkspaceAuth(next, secret));
  };

  const trustHostKey = async () => {
    const alert = hostKey;
    if (!alert) return;
    try {
      await invoke("trust_host_key", {
        host: alert.host,
        port: alert.port,
        fingerprint: alert.actual,
      });
      const retry = retryRef.current;
      retryRef.current = null;
      setHostKey(null);
      notify(tr("已记录「{0}」的新主机密钥", alert.host), "success");
      retry?.();
    } catch (error) {
      notify(tr("记录主机密钥失败：{0}", errorMessage(error)), "error");
    }
  };

  const dismissHostKey = () => {
    cancelConnect();
    retryRef.current = null;
    setHostKey(null);
  };

  const toggleFavorite = (connection: Connection) => {
    // HarmonyOS keeps keys and config inside the app sandbox, so there is no
    // OpenSSH configuration to migrate from.
    if (!connection.sshAlias && hasNativeHost && !isHarmony) {
      void showMigration();
      return;
    }
    const favorite = !connection.favorite;
    const apply = () => setConnections((current) => current.map((item) =>
      item.id === connection.id ? { ...item, favorite } : item
    ));
    if (!hasNativeHost) { apply(); return; }
    void invoke("set_connection_favorite", { id: connection.id, favorite }).then(apply)
      .catch((error) => notify(tr("保存失败：{0}", errorMessage(error)), "error"));
  };

  const disconnect = useCallback(async (id: string, discard = false) => {
    const connection = workspaceAuths.current[id]?.connection;
    if (!connection || !await closeActiveWorkspace(id, discard, (error) =>
      setDisconnectDraft({ id, paths: switchers.current.get(id)?.unsavedFiles() ?? [], error }))) return;
    setDisconnectDraft((draft) => draft?.id === id ? null : draft);
    if (activeIdRef.current === id) {
      setActiveId((current) => current === id ? Object.keys(workspaceAuths.current)[0] ?? "" : current);
      if (readRoute() === "workspace") showConnections();
    }
    notify(tr("已断开「{0}」", connection.name), "success");
  }, [closeActiveWorkspace, showConnections, notify]);

  const requestDisconnect = useCallback((id: string) => {
    if (closingWorkspaces.current.has(id)) return;
    const workspace = switchers.current.get(id);
    const paths = workspace?.unsavedFiles() ?? [];
    if (paths.length || workspace?.pendingTransfers() || workspaceAuths.current[id]?.connection.tunnels.length) setDisconnectDraft({ id, paths });
    else void disconnect(id);
  }, [disconnect]);

  const saveConnection = async (next: Connection, secret?: string, connectAfter = false) => {
    try {
      const changingTarget = editor.target && !sameDestination(editor.target, next);
      const persist = () => invoke<Connection>("save_connection", { connection: next, original: editor.target });
      const saved = hasNativeHost
        ? await (changingTarget ? reassignCredential(next.id, persist) : persist()) : next;
      clearConnectionFailure(next.id);
      setConnections((current) => current.some((item) => item.id === saved.id)
        ? current.map((item) => item.id === saved.id ? { ...saved, status: item.status } : item)
        : [...current, saved]);
      const liveAuth = workspaceAuths.current[saved.id];
      const live = liveAuth?.connection;
      if (liveAuth && live && sameDestination(live, saved)) {
        if (saved.tunnels.some((next) => live.tunnels.some((old) =>
          old.id === next.id && !sameTunnelEndpoints(old, next)))) {
          notify(tr("转发配置已保存。正在运行的隧道可在隧道面板重启并应用更改。"), "info");
        }
        liveAuth.connection = { ...live, name: saved.name, group: saved.group, color: saved.color, favorite: saved.favorite, tunnels: saved.tunnels };
      }
      if (secret === "" || saved.auth === "agent") {
        if (hasNativeHost && !changingTarget) {
          try {
            await updateCredential(saved.id, null);
          } catch (error) {
            setEditor({ open: false, target: null });
            notify(tr("连接配置已保存，清除凭据失败：{0}", errorMessage(error)), "error");
            return;
          }
        }
      } else if (secret) {
        if (hasNativeHost) await updateCredential(saved.id, secret).catch(credentialSaveError);
      }
      setEditor({ open: false, target: null });
      if (live && !sameDestination(live, saved)) {
        if (connectAfter) setSwitchTarget({ current: live, next: saved, secret: secret || undefined });
        else notify(tr("已保存新目标；当前会话继续使用原连接"), "success");
      } else if (connectAfter) {
        void connect(saved, new WorkspaceAuth(saved, secret || undefined));
      } else {
        notify(tr("已保存「{0}」", saved.name), "success");
      }
    } catch (error) {
      notify(tr("保存失败：{0}", errorMessage(error)), "error");
    }
  };

  const removeFromList = async (original: Connection) => {
    const outcome = hasNativeHost
      ? await invoke<"removed" | "hidden" | "jumpHost">("delete_connection", { original })
      : "removed";
    setConnections((current) => current.filter((entry) => entry.id !== original.id));
    clearConnectionFailure(original.id);
    writePreference(`farink.tabs.${original.id}`, null);
    if (hasNativeHost && outcome !== "jumpHost") {
      await updateCredential(original.id, null).catch((error) =>
        notify(tr("未能清除「{0}」的已记住凭据：{1}", original.name, errorMessage(error)), "error"));
    }
    return outcome;
  };

  const deleteConnection = async (connection: Connection) => {
    let outcome;
    try {
      outcome = await removeFromList(connection);
    } catch (error) {
      notify(tr("移除失败：{0}", errorMessage(error)), "error");
      return;
    }
    const remaining = openIds.filter((id) => id !== connection.id);
    dropWorkspace(connection.id);
    setOpenIds(remaining);
    if (activeId === connection.id) setActiveId(remaining[0] ?? "");
    setEditor({ open: false, target: null });
    const label = outcome === "removed" ? tr("已删除") : outcome === "jumpHost" ? tr("已隐藏仍被引用的跳板机") : tr("已隐藏外部连接");
    notify(tr("{0}「{1}」", label, connection.name), "success");
  };

  const sessionConnections = openIds.flatMap((id) => {
    const live = workspaceAuths.current[id]?.connection;
    return live ? [live] : [];
  });

  const quickSwitchEntries: QuickSwitchEntry[] = switcherOpen
    ? [...sessionConnections, ...connections.filter((c) => !workspaceAuths.current[c.id])].sort((a, b) =>
        Number(openIds.includes(b.id)) - Number(openIds.includes(a.id)) ||
        Number(Boolean(b.favorite)) - Number(Boolean(a.favorite))
      ).flatMap((connection): QuickSwitchEntry[] => {
        const address = `${connection.username}@${formatSshEndpoint(connection.host, connection.port)}`;
        const detail = connection.group ? address + " · " + connection.group : address;
        const live = openIds.includes(connection.id);
        const entry: QuickSwitchEntry = {
          id: connection.id, connectionId: connection.id, title: connection.name || connection.host,
          detail, kind: live ? "session" : "host",
        };
        const tabs = live ? switchers.current.get(connection.id)?.tabs() ?? [] : [];
        return [entry, ...tabs.map((tab): QuickSwitchEntry => ({
          id: connection.id + ":" + tab.id, connectionId: connection.id,
          tabId: tab.id, title: tab.title, detail: entry.title + " · " + (tab.path ?? detail), kind: tab.kind ?? "terminal",
        }))];
      })
    : [];

  const [tileIds,setTileIds]=useState<string[]>([]);
  const tiled=effectiveRoute==="workspace"&&tileIds.includes(activeId)&&tileIds.filter(id=>openIds.includes(id)).length>1;
  const shown=tileIds.filter(id=>openIds.includes(id));
  const openBroadcast=(onlyVisible=false) => {
            let number = 0;
            const targets = sessionConnections.filter(host=>!onlyVisible||shown.includes(host.id)).flatMap(host =>
              (switchers.current.get(host.id)?.targets?.(onlyVisible) ?? []).map(target => ({
                ...target, id: ++number, title: host.name + " · " + host.host + " / " + target.title,
              })));
            if (targets.length < 2) notify(tr("需要至少两个处于 Shell 提示符的终端"));
            else setBroadcast(targets);
          };
  return (
    <div className="app">
      <TitleBar
        updateIndicator={update && <DesktopUpdateIndicator update={update} controller={updates} onInstall={setInstallVersion} />}
        transferIndicator={effectiveRoute !== "workspace" && <TransferQueueMenu workspaces={transferWorkspaces} preferredId={activeId} openRequest={panelRequest === "transfers"} onOpened={() => setPanelRequest(null)} titleBar />}
        onNotify={notify}
        onQuickSwitch={canOpenSwitcher ? () => setSwitcherOpen(true) : undefined}
        onOpenSettings={() => navigate("settings")}
        onRequestClose={requestClose}
      />

      {effectiveRoute === "connections" && (
        <ConnectionsPage
          onResumeGroup={setRestoreGroup}
          onBroadcast={()=>openBroadcast()}
          panelRequest={panelRequest}
          onPanelOpened={() => setPanelRequest(null)}
          connections={connections}
          sessions={sessionConnections}
          links={workspaceLinks}
          connectingId={connecting?.connection.id ?? null}
          closingIds={closingIds}
          failures={connectionFailures}
          onConnect={(connection) => void connect(connection)}
          onOpen={(connection) => {
            recordVisit(connection.id);
            setActiveId(connection.id);
            navigate("workspace");
          }}
          onDisconnect={requestDisconnect}
          onEdit={(connection) => setEditor({ open: true, target: connection })}
          onNew={() => setEditor({ open: true, target: null })}
          recent={recent} visits={visits}
          onDuplicate={(template) => setEditor({ open: true, target: null, template })}
          onBatch={async (item, group) => {
            if (workspaceAuths.current[item.id] || connectingRef.current === item.id) throw new Error(tr("请先断开连接"));
            if (group !== null) {
              const changed = await invoke<Connection>("save_connection", { connection: { ...item, group }, original: item });
              setConnections((current) => current.map((entry) => entry.id === item.id ? changed : entry));
            } else {
              return removeFromList(item);
            }
          }}
          onToggleFavorite={toggleFavorite}
          onRestore={hasNativeHost ? reloadConnections : undefined}
          onRefresh={hasNativeHost ? refreshSsh : undefined}
          sshReadError={sshReadError}
          onMigrate={hasNativeHost && connections.some((item) => !item.sshAlias) ? showMigration : undefined}
          onNotify={notify}
        />
      )}

      {sessionConnections.map((connection) => {
        const id = connection.id;
        const index=shown.indexOf(id);
        const here=effectiveRoute==="workspace"&&(tiled?index>=0:activeId===id);
        const height="calc((100vh - var(--titlebar-height)) / "+(shown.length>2?2:1)+")";
        return (
          <div
            className={tiled?"session-host tile":"session-host"}
            style={tiled?{width:"50%",left:index%2?"50%":0,height,top:index<2?"var(--titlebar-height)":"calc(var(--titlebar-height) + "+height+")"}:undefined}
            onMouseDownCapture={()=>{if(tiled)setActiveId(id)}}
            key={preparedRef.current[id]?.sessionId ?? id}
            hidden={!here}
          >
            <Suspense fallback={null}>
              <WorkspacePage
                connection={connection}
                registerSwitcher={registerSwitcher}
                transferWorkspaces={transferWorkspaces}
                visible={windowVisible && here}
                tile={tiled}
                syncHosts={()=>openBroadcast(true)}
                toggleTile={sessionConnections.length<2?undefined:()=>{
                  setActiveId(id);
                  if(tiled){setTileIds([]);return}
                  let previous:string[]=[];
                  try{
                    const saved=JSON.parse(readPreference("farink.tiles")||"[]");
                    if(Array.isArray(saved))previous=saved.filter(v=>openIds.includes(v));
                  }catch{/* Ignore invalid saved layouts. */}
                  const ids=[...new Set([...previous,...openIds])].slice(0,4);
                  if(!ids.includes(id))ids[3]=id;
                  setTileIds(ids);
                  writePreference("farink.tiles",JSON.stringify(ids));
                }}
                workspace={workspaceIds.current[id]}
                link={workspaceLinks[id]}
                auth={workspaceAuths.current[id]!}
                prepared={preparedRef.current[connection.id]}
                monitorSettings={monitorSettings}
                terminalSettings={terminalSettings}
                directoryFilter={directoryFilter}
                directoryView={directoryView}
                onDirectoryFilterChange={changeDirectoryFilter}
                theme={resolvedTheme}
                onBack={showConnections}
                disconnecting={closingIds.has(id)}
                onDisconnect={requestDisconnect}
                onNotify={notify}
                onAlert={notifyAlert}
              />
            </Suspense>
          </div>
        );
      })}

      {editor.open && (
        <Suspense fallback={null}>
          <ConnectionEditor
            key={editor.target?.id ?? "new"}
            connection={editor.target}
            template={editor.template}
            transfers={editor.target ? transferWorkspaces.pendingCount(editor.target.id) : 0}
            unsavedFiles={editor.target ? switchers.current.get(editor.target.id)?.unsavedFiles() : undefined}
            connections={connections}
            groups={Array.from(new Set(connections.map((item) => item.group)))}
            onClose={() => setEditor({ open: false, target: null })}
            onSave={saveConnection}
            onSaveAndConnect={(connection, secret) => saveConnection(connection, secret, true)}
            onDelete={deleteConnection}
            onNotify={notify}
          />
        </Suspense>
      )}

      {effectiveRoute === "settings" && (
        <Suspense fallback={null}>
          <SettingsPage
            alertHistory={alertHistory} onClearAlerts={() => setAlertHistory([])}
            updates={updates} onInstall={setInstallVersion}
            settings={monitorSettings}
            onChange={(next) => {
              setMonitorSettings(next);
              writeMonitorSettings(next);
            }}
            theme={theme}
            resolvedTheme={resolvedTheme}
            onThemeChange={(next) => {
              setTheme(next);
              writeTheme(next);
            }}
            closeToBackground={closeToBackground}
            onCloseToBackgroundChange={(enabled) => {
              setCloseToBackground(enabled);
              writeCloseToBackground(enabled);
            }}
            onRequestExit={openCloseDialog}
            terminalSettings={terminalSettings}
            directoryView={directoryView}
            onDirectoryViewChange={(next) => {
              setDirectoryView(next);
              writeDirectoryView(next);
            }}
            onTerminalChange={(next) => {
              setTerminalSettings(next);
              writeTerminalSettings(next);
            }}
            connections={connections}
            onConnectionsReload={() => void refreshSsh()}
            onPreferencesRestored={() => {
              setTheme(readTheme());
              setMonitorSettings(readMonitorSettings());
              setTerminalSettings(readTerminalSettings());
              setDirectoryView(readDirectoryView());
              setDirectoryFilter(readDirectoryFilter());
            }}
            onBack={() => navigate(active ? "workspace" : "connections")}
            onNotify={notify}
          />
        </Suspense>
      )}

      {migration && (
        <div className="overlay">
          <section className="modal" role="dialog" aria-modal="true" aria-label={tr("迁移旧连接")}>
            <header className="modal-head"><h2>{tr("迁移到 OpenSSH")}</h2></header>
            <div className="modal-body ssh-migration-list">
              <p>{tr("同名主机会保留，旧连接使用下方的新别名。")}</p>
              {migration.map((entry) => (
                <div className="ssh-migration-row" key={entry.id}>
                  <span>{entry.name}</span>
                  <input className="input mono" value={entry.alias} disabled={migrating}
                    aria-label={tr("{0}的 OpenSSH 别名", entry.name)}
                    onChange={(event) => setMigration((current) => current?.map((item) =>
                      item.id === entry.id ? { ...item, alias: event.target.value } : item) ?? null)} />
                  {entry.conflict && <small>{entry.conflict} {tr("已存在")}</small>}
                </div>
              ))}
            </div>
            <footer className="modal-foot">
              <button className="btn ghost small" type="button" disabled={migrating}
                onClick={() => setMigration(null)}>{tr("稍后")}</button>
              <button className="btn primary small" type="button" disabled={migrating}
                onClick={() => void migrateConnections()}>{tr("确认迁移")}</button>
            </footer>
          </section>
        </div>
      )}

      {broadcast && <CommandBroadcast multiple host={tr("同步输入")} targets={broadcast}
        onClose={() => setBroadcast(null)} onNotify={notify} />}
      {switcherOpen && (
        <QuickSwitch entries={quickSwitchEntries} onClose={() => setSwitcherOpen(false)}
          onSelect={(entry) => {
            const connection = workspaceAuths.current[entry.connectionId]?.connection ?? connections.find((item) => item.id === entry.connectionId);
            setSwitcherOpen(false);
            if (!connection) return;
            if (openIds.includes(connection.id)) {
              setActiveId(connection.id);
              navigate("workspace");
              if (entry.tabId !== undefined) switchers.current.get(connection.id)?.activateTab(entry.tabId);
            } else {
              void connect(connection);
            }
          }}
        />
      )}

      {switchTarget && (
        <ModalDialog className="switch-target-modal" labelledBy="switch-target-title"
          onCancel={() => { if (!switching) setSwitchTarget(null); }}>
            <header className="modal-head"><h2 id="switch-target-title">{tr("切换连接目标？")}</h2></header>
            <div className="modal-body">
              <p>{tr("当前会话：")}{connectionAddress(switchTarget.current)}{switchTarget.current.proxyJump && tr("（经 {0}）", switchTarget.current.proxyJump)}</p>
              <p>{tr("新目标：")}{connectionAddress(switchTarget.next)}{switchTarget.next.proxyJump && tr("（经 {0}）", switchTarget.next.proxyJump)}</p>
              <p>{tr("新配置已保存。切换将关闭当前会话的终端、中断传输并断开隧道。")}</p>
              {switchTarget.error && <p className="close-error" role="alert">{switchTarget.error}</p>}
              <UnsavedFiles paths={switchers.current.get(switchTarget.current.id)?.unsavedFiles() ?? []} />
            </div>
            <footer className="modal-foot">
              <button className="btn ghost small" type="button" data-initial-focus="" disabled={switching}
                onClick={() => setSwitchTarget(null)}>{tr("保留当前会话")}</button>
              <button className="btn danger small" type="button" disabled={switching}
                onClick={() => void confirmSwitchTarget()}>{switching ? tr("正在关闭原会话…") : tr("断开并连接新目标")}</button>
              {switchTarget.error && <button className="btn danger small" type="button" disabled={switching}
                onClick={() => void confirmSwitchTarget(true)}>{tr("放弃草稿并切换")}</button>}
            </footer>
        </ModalDialog>
      )}

      {connecting && (
        <div className="overlay connect-overlay">
          <section className="connect-card" role="status" aria-live="polite">
            <div className="connect-orbit" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <h2>{tr("正在连接「")}{connecting.connection.name}{tr("」")}</h2>
            <p className="connect-addr">
              {connecting.connection.username}@{formatSshEndpoint(connecting.connection.host, connecting.connection.port)}
            </p>
            <p className="connect-stage">{connecting.stage}</p>
            <button className="btn ghost small" type="button" onClick={cancelConnect}>
              {tr("取消")}
            </button>
          </section>
        </div>
      )}

      {credential && (
        <CredentialDialog
          address={credential.address}
          kind={credential.kind}
          hop={credential.hop}
          rejected={credential.rejected}
          onCancel={cancelConnect}
          onSubmit={credential.submit}
        />
      )}

      {hostKey && (
        <HostKeyDialog alert={hostKey} onCancel={dismissHostKey} onTrust={trustHostKey} />
      )}

      <div className="toast-stack">
        {toasts.map((toast) => (
          <div className={`toast ${toast.level}`} key={toast.id}>
            {toast.message}
          </div>
        ))}
      </div>

      {disconnectDraft && (
        <ModalDialog className="close-modal" label={tr("断开连接")}
          onCancel={() => { if (!closingIds.has(disconnectDraft.id)) setDisconnectDraft(null); }}>
            <header className="modal-head"><h2>{tr("断开连接？")}</h2></header>
            <div className="modal-body">
              <TransferWarning workspaces={transferWorkspaces} id={disconnectDraft.id} />
              {!!workspaceAuths.current[disconnectDraft.id]?.connection.tunnels.length &&
                <p>{tr("断开连接会同时停止这个工作区正在运行的 SSH 隧道。")}</p>}
              {disconnectDraft.error
              ? <p className="close-error" role="alert">{disconnectDraft.error}</p>
              : disconnectDraft.paths.length > 0 && <p>{tr("重新打开这些文件时，可以恢复本地草稿。")}</p>}<UnsavedFiles paths={disconnectDraft.paths} /></div>
            <footer className="modal-foot">
              <button className="btn ghost small" data-initial-focus="" type="button" disabled={closingIds.has(disconnectDraft.id)}
                onClick={() => setDisconnectDraft(null)}>{tr("取消")}</button>
              <button className="btn danger small" type="button" disabled={closingIds.has(disconnectDraft.id)}
                onClick={() => void disconnect(disconnectDraft.id)}>
                {closingIds.has(disconnectDraft.id) ? tr("正在断开…") : disconnectDraft.error ? tr("重试保存并断开") : tr("断开连接")}
              </button>
              {disconnectDraft.error && <button className="btn danger small" type="button" disabled={closingIds.has(disconnectDraft.id)}
                onClick={() => void disconnect(disconnectDraft.id, true)}>{tr("放弃草稿并断开")}</button>}
            </footer>
        </ModalDialog>
      )}

      {installVersion && <UpdateInstallDialog version={installVersion} notes={update?.release?.notes} getBlockers={getUpdateBlockers}
        onExit={openCloseDialog}
        onResolve={() => {
          resolvingUpdateBlockers.current = true;
          setInstallVersion(null);
        }} />}

      {closeAsk && (
        <ModalDialog className="close-modal" label={tr("关闭 Farink")}
          onCancel={dismissClose}>
            <header className="modal-head">
              <h2>{tr("关闭 Farink")}</h2>
              <button
                className="icon-btn"
                type="button"
                aria-label={tr("关闭")}
                disabled={exiting || backgroundPending}
                onClick={dismissClose}
              >
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body">
              <p className="credential-desc">
                {isHarmony
                  ? tr("窗口收起后可从程序坞恢复。系统可能暂停后台会话，传输时会申请后台运行。")
                  : tr("在后台运行时保留当前连接、传输和隧道。")}
                {tr("退出会关闭连接，可续传的单文件任务会留在队列中。")}
              </p>
              {closeError && <p className="close-error" role="alert">{closeError}</p>}
              {Array.from(switchers.current.entries()).map(([id, workspace]) => {
                const paths = workspace.unsavedFiles();
                return paths.length ? <div key={id}>{tr("「")}{workspaceAuths.current[id]?.connection.name ?? id}{tr("」有未保存的修改。")}<UnsavedFiles paths={paths} /></div> : null;
              })}
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn ghost small" type="button" data-initial-focus="" disabled={exiting || backgroundPending} onClick={dismissClose}>
                {tr("取消")}
              </button>
              <button
                className="btn ghost small"
                type="button"
                disabled={exiting || backgroundPending}
                onClick={() => void hideInBackground()}
              >
                {tr("在后台运行")}
              </button>
              <button
                className="btn danger small"
                type="button"
                disabled={exiting || backgroundPending}
                onClick={() => void exitApp()}
              >
                {exiting ? tr("正在退出…") : discardExit ? tr("重试保存并退出") : tr("退出")}
              </button>
              {discardExit && <button className="btn danger small" type="button" disabled={exiting || backgroundPending}
                onClick={() => void exitApp(true)}>{tr("放弃草稿并退出")}</button>}
            </footer>
        </ModalDialog>
      )}

      <div className="alert-stack">
        {alerts.map((alert) => (
          <section className="alert-card" key={alert.id} role="alert">
            <header className="alert-card-head">
              <Icon name="activity" size={14} />
              <b>{alert.title}</b>
              <button
                className="icon-btn small"
                type="button"
                aria-label={tr("关闭提醒")}
                onClick={() =>
                  setAlerts((current) => current.filter((item) => item.id !== alert.id))
                }
              >
                <Icon name="close" size={13} />
              </button>
            </header>
            <p>{alert.body}</p>
          </section>
        ))}
      </div>
    </div>
  );
}

function TransferWarning({ workspaces, id }: { workspaces: ReturnType<typeof createTransferWorkspaces>; id: string }) {
  const count = useSyncExternalStore(workspaces.subscribe, () => workspaces.pendingCount(id));
  return count > 0 ? <p role="alert" className="close-error">{tr("还有 {0} 个传输任务。断开会中断传输，合并覆盖目录和压缩任务需要重新开始。", count)}</p> : null;
}
