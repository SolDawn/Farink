import {readPreference,writePreference} from "../lib/preferences";
import { tr, useLanguage } from "../lib/i18n.ts";
import { CommandBroadcast, type BroadcastTarget } from "./CommandBroadcast";
import { CredentialDialog } from "./CredentialDialog";
import { ContextMenu, type MenuAction } from "./ContextMenu";
import type { CredentialChallenge, WorkspaceAuth } from "../lib/workspaceAuth";
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { invoke, isHarmony, writeText } from "../lib/platform";
import { randomUuid } from "../lib/uuid";
import { TerminalLog } from "../lib/sessionTools";
import { SessionTools, TemplateDialog, type Recording } from "./SessionTools";
import type { Connection, FsEntry, PreparedSession, ToastLevel } from "../lib/types";
import type { ResolvedTheme } from "../lib/settings";
import type { TerminalColors } from "../lib/terminalColors";
import { readSnippets, type Snippet } from "../lib/snippets";
import { errorMessage } from "../lib/error";
import { ModalDialog } from "./ModalDialog";
import { usePointerDrag } from "../lib/pointerDrag";
import { workspaceStorageKey } from "../lib/workspaceStorage";
import { Icon } from "./Icon";
import { UnsavedFiles } from "./UnsavedFiles";
import { TerminalSession, type SessionStatus, type TerminalApi, type TerminalCommandControl } from "./TerminalTabs";
import type { RemoteFileDocumentHandle } from "./RemoteFileDocument";
import "../styles/documentTabs.css";

const RemoteFileDocument = lazy(() => import("./RemoteFileDocument").then(({ RemoteFileDocument }) => ({ default: RemoteFileDocument })));

type Zone = "left" | "right" | "top" | "bottom" | "center";
type Pane = 1 | 2;
type ActivePanes = Record<Pane, number | null>;

const tabColors = ["blue", "green", "orange", "violet"] as const;
const colorNames = () => [tr("蓝"), tr("绿"), tr("橙"), tr("紫")];

interface Tab {
  color?: typeof tabColors[number];
  id: number;
  title: string;
  autoNumber?: number;
  /** 1 = 左/上，2 = 右/下。 */
  pane: Pane;
  /** 启动恢复出来的标签，点开才拨号。 */
  dormant?: boolean;
  pinned?: boolean;
  initialDirectory?: string;
  tmuxName?: string;
  file?: FsEntry;
  initialEdit?: boolean;
}

function tabTitle(tab: Tab) {
  return tab.autoNumber ? tr("终端 {0}", tab.autoNumber) : tab.title;
}

interface SplitLayout {
  direction: "row" | "column";
  ratio: number;
}

interface StoredTabs {
  tabs: Tab[];
  active: number | null;
  activePanes?: ActivePanes;
  split?: SplitLayout | null;
}

const tabsKey = (connectionId: string) => `farink.tabs.${connectionId}`;

const otherPane = (pane: Pane): Pane => (pane === 1 ? 2 : 1);

function matchesFilePath(file: FsEntry, path: string) {
  return file.path === path || file.path.startsWith(path + "/");
}

function activeIn(tabs: Tab[], pane: Pane, preferred?: number | null) {
  return tabs.find((tab) => tab.pane === pane && tab.id === preferred) ??
    tabs.find((tab) => tab.pane === pane);
}

function readStoredTabs(connectionId: string): StoredTabs | null {
  try {
    const raw = window.localStorage.getItem(tabsKey(connectionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredTabs>;
    const entries = Array.isArray(parsed.tabs)
      ? parsed.tabs
          .slice(0, 50)
          .map((tab) => ({
            id: tab?.id,
            autoNumber: typeof tab?.autoNumber === "number" && Number.isSafeInteger(tab.autoNumber) && tab.autoNumber > 0 ? tab.autoNumber : undefined,
            title: typeof tab?.title === "string" ? tab.title.trim().slice(0, 40) : "",
            pane: (tab?.pane === 2 ? 2 : 1) as Pane,
            pinned: tab?.pinned === true,
            color: tabColors.find((color) => tab?.color === color),
          }))
          .filter((tab) => tab.title)
      : [];
    if (entries.length === 0) return null;
    const ids = entries.map((tab) => tab.id);
    const hasIds = ids.every((id) => Number.isSafeInteger(id) && id > 0) &&
      new Set(ids).size === ids.length;
    const savedSplit = parsed.split;
    const split = savedSplit &&
      (savedSplit.direction === "row" || savedSplit.direction === "column") &&
      Number.isFinite(savedSplit.ratio) &&
      entries.some((tab) => tab.pane === 1) &&
      entries.some((tab) => tab.pane === 2)
        ? { direction: savedSplit.direction, ratio: Math.min(0.8, Math.max(0.2, savedSplit.ratio)) }
        : null;
    const tabs = entries.map((tab, index) => ({
      id: hasIds ? tab.id : index + 1,
      title: tab.title,
      autoNumber: tab.autoNumber,
      pane: split ? tab.pane : 1 as const,
      pinned: tab.pinned,
      color: tab.color,
    }));
    return {
      tabs,
      active: tabs.find((tab) => tab.id === parsed.active)?.id ?? tabs[0].id,
      activePanes: parsed.activePanes,
      split,
    };
  } catch {
    return null;
  }
}

function writeStoredTabs(
  connectionId: string,
  tabs: Tab[],
  active: number,
  activePanes: ActivePanes,
  split: SplitLayout | null
) {
  const terminals = tabs.filter((tab) => !tab.file)
    .sort((left, right) => Number(!!right.pinned) - Number(!!left.pinned));
  const terminalIn = (pane: Pane) => activeIn(terminals, pane, activePanes[pane])?.id ?? null;
  const first = terminalIn(1);
  const second = terminalIn(2);
  const savedSplit = first !== null && second !== null ? split : null;
  const activePane = tabs.find((tab) => tab.id === active)?.pane ?? 1;
  const selected = terminalIn(activePane) ?? first ?? second;
  try {
    window.localStorage.setItem(
      tabsKey(connectionId),
      JSON.stringify({
        tabs: terminals.map(({ id, title, autoNumber, pane, pinned, color }) => ({ id, title, autoNumber, pane: savedSplit ? pane : 1, pinned, color })),
        active: selected,
        activePanes: savedSplit ? { 1: first, 2: second } : { 1: selected, 2: null },
        split: savedSplit,
      })
    );
  } catch {
    // 存储满了只影响下次恢复，不打扰当前会话。
  }
}

/** 终端占的位置：固定避开顶部 42px 的标签栏；分屏时按比例切。 */
function hostBounds(pane: Pane, split: SplitLayout | null): CSSProperties {
  if (!split) {
    return { position: "absolute", top: 42, left: 0, right: 0, bottom: 0 };
  }
  if (split.direction === "row") {
    return pane === 1
      ? {
          position: "absolute",
          top: 42,
          left: 0,
          bottom: 0,
          width: "calc(var(--term-ratio) - 3px)",
        }
      : {
          position: "absolute",
          top: 42,
          right: 0,
          bottom: 0,
          width: "calc(100% - var(--term-ratio) - 3px)",
        };
  }
  return pane === 1
    ? {
        position: "absolute",
        top: 42,
        left: 0,
        right: 0,
        height: "calc(var(--term-ratio) - 45px)",
      }
    : {
        position: "absolute",
        top: "calc(var(--term-ratio) + 42px)",
        left: 0,
        right: 0,
        bottom: 0,
      };
}

interface TerminalPanelProps {
  waitingForConnection: boolean;
  connection: Connection;
  sessionId: string | null;
  visible?: boolean;
  workspace?: Promise<string>;
  auth: WorkspaceAuth;
  prepared?: PreparedSession;
  autoReconnect: boolean;
  resumeTabs: boolean;
  revealHomeOnNewTerminal: boolean;
  copyOnSelect: boolean;
  shellIntegration: boolean;
  colors: TerminalColors;
  theme: ResolvedTheme;
  apiRef?: { current: TerminalApi | null };
  onStatus: (status: SessionStatus) => void;
  onPathClick?: (path: string) => void;
  onFileSaved?: (path: string) => void;
  onNewTerminalHome?: () => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}

export function TerminalPanel({
  connection,
  sessionId,
  visible = true,
  workspace,
  auth,
  prepared,
  autoReconnect,
  resumeTabs,
  revealHomeOnNewTerminal,
  copyOnSelect,
  shellIntegration,
  colors,
  theme,
  apiRef,
  onStatus,
  waitingForConnection,
  onPathClick,
  onFileSaved,
  onNewTerminalHome,
  onNotify,
}: TerminalPanelProps) {
  useLanguage();
  const tabListId = useId();
  const [stored] = useState(() => resumeTabs ? readStoredTabs(connection.id) : null);
  const [initialActive] = useState(() => {
    if (!stored) return { focused: 1 as Pane, ids: { 1: 1, 2: null } as ActivePanes };
    const focused = stored.tabs.find((tab) => tab.id === stored.active)?.pane ?? 1;
    const ids: ActivePanes = {
      1: activeIn(stored.tabs, 1, focused === 1 ? stored.active : stored.activePanes?.[1])?.id ?? null,
      2: activeIn(stored.tabs, 2, focused === 2 ? stored.active : stored.activePanes?.[2])?.id ?? null,
    };
    return { focused, ids };
  });
  const [tabs, setTabs] = useState<Tab[]>(() =>
    stored
      ? stored.tabs.map((tab) => ({
          ...tab,
          dormant: tab.id !== initialActive.ids[tab.pane],
        }))
      : [{ id: 1, title: tr("终端 {0}", 1), autoNumber: 1, pane: 1 }]
  );
  const [split, setSplit] = useState<SplitLayout | null>(stored?.split ?? null);
  const [activePanes, setActivePanes] = useState(initialActive.ids);
  const [focused, setFocused] = useState(initialActive.focused);
  const [zoom, setZoom] = useState(false);
  const zoomed = !!split && zoom;
  useEffect(() => { if (!split) setZoom(false); }, [split]);
  const currentLayout = useRef({ tabs, split, activePanes, focused });
  useLayoutEffect(() => {
    currentLayout.current = { tabs, split, activePanes, focused };
  }, [tabs, split, activePanes, focused]);
  const startTabDrag = usePointerDrag();
  const ignoreTabClick = useRef(false);
  const [dropZone, setDropZone] = useState<Zone | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const tabStrips = useRef<Partial<Record<Pane, HTMLDivElement | null>>>({});
  const [overflowing, setOverflowing] = useState({ 1: false, 2: false });
  const [tabPicker, setTabPicker] = useState<{ pane: Pane; x: number; y: number } | null>(null);
  const resizeDrag = useRef<{ pointerId: number; ratio: number } | null>(null);
  const nextTabId = useRef(Math.max(...tabs.map((tab) => tab.id)) + 1);
  const revealHomeOnOpen = useRef(new Set<number>());
  const pendingClose = useRef<Promise<void> | undefined>(undefined);
  const closeHandlers = useRef(new Map<number, () => Promise<void>>());
  const commandControls = useRef(new Map<number, TerminalCommandControl>());
  const documents = useRef(new Map<number, RemoteFileDocumentHandle>());
  const fileTabsByPath = useRef(new Map<string, Tab>());
  const recentTabs = useRef<number[]>([]);
  const [dirtyIds, setDirtyIds] = useState<ReadonlySet<number>>(() => new Set());
  const dirtyRef = useRef(dirtyIds);
  const onFileDirty = useCallback((id: number, dirty: boolean) => {
    if (dirtyRef.current.has(id) === dirty) return;
    const next = new Set(dirtyRef.current);
    if (dirty) next.add(id);
    else next.delete(id);
    dirtyRef.current = next;
    setDirtyIds(next);
  }, []);

  const [commandRecordsOpen, setCommandRecordsOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [recording, setRecording] = useState<Recording | null>(null);
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const [snippetGroup, setSnippetGroup] = useState("");
  const [template, setTemplate] = useState<{ snippet: Snippet; id: number; session: string } | null>(null);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [snippets, setSnippets] = useState<Snippet[]>(readSnippets);
  const [previewedSnippetId, setPreviewedSnippetId] = useState<string | null>(null);
  const gridKey="farink.quad."+connection.id;
  const [grid,setGrid]=useState(()=>resumeTabs&&readPreference(gridKey)==="1");
  useEffect(()=>{if(resumeTabs)writePreference(gridKey,grid?"1":"0")},[grid,resumeTabs,gridKey]);
  const [signals,setSignals]=useState<Record<number,string>>({});
  const [statuses, setStatuses] = useState<Record<number, SessionStatus>>({});
  const [credential, setCredential] = useState<CredentialChallenge | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [manualRetries, setManualRetries] = useState<Record<number, number>>({});
  const [tabMenu, setTabMenu] = useState<{ id: number; x: number; y: number } | null>(null);
  const [closeRequest, setCloseRequest] = useState<{ pane: Pane; ids: number[]; keepId?: number } | null>(null);
  const [colorTarget, setColorTarget] = useState<number | null>(null);
  const [broadcast, setBroadcast] = useState<BroadcastTarget[] | null>(null);
  useEffect(() => { if (!visible) { setToolsOpen(false); setTemplate(null); setBroadcast(null); setColorTarget(null); } }, [visible]);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const renameRef = useRef<HTMLInputElement | null>(null);
  const renameCancelled = useRef(false);

  useEffect(() => {
    if (renamingId !== null) renameRef.current?.select();
  }, [renamingId]);

  useEffect(() => {
    if (!shellIntegration) setCommandRecordsOpen(false);
  }, [shellIntegration]);

  useEffect(() => {
    if (visible) return;
    setTabMenu(null);
    setTabPicker(null);
    setCloseRequest(null);
  }, [visible]);

  useLayoutEffect(() => {
    if (!visible) return;
    const measure = () => {
      const overflows = (pane: Pane) => {
        const strip = tabStrips.current[pane];
        const list = strip?.querySelector(".term-tabs-list");
        if (!list?.clientWidth) return false;
        const buttonWidth = strip?.querySelector<HTMLElement>(".term-tabs-overflow")?.offsetWidth ?? 0;
        return list.scrollWidth > list.clientWidth + buttonWidth + 1;
      };
      const first = overflows(1);
      const second = overflows(2);
      setOverflowing((current) => current[1] === first && current[2] === second ? current : { 1: first, 2: second });
      setTabPicker((current) => current && (current.pane === 1 ? first : second) ? current : null);
    };
    const observer = new ResizeObserver(measure);
    for (const strip of Object.values(tabStrips.current)) {
      if (!strip) continue;
      observer.observe(strip);
      strip.querySelectorAll(".term-tabs-list, .term-tab").forEach((element) => observer.observe(element));
    }
    measure();
    return () => observer.disconnect();
  }, [tabs, split, shellIntegration, visible]);

  const activeOf = (pane: Pane) => activePanes[pane];

  const activate = (tab: Tab) => {
    setFocused(tab.pane);
    setActivePanes((current) => ({ ...current, [tab.pane]: tab.id }));
    setTabs((current) =>
      current.map((item) =>
        item.id === tab.id && item.dormant ? { ...item, dormant: false } : item
      )
    );
  };

  useEffect(() => {
    if (!resumeTabs) return;
    writeStoredTabs(
      connection.id,
      tabs,
      activeOf(focused) ?? tabs[0]?.id ?? 1,
      activePanes,
      split
    );
  }, [resumeTabs, connection.id, tabs, split, activePanes, focused]);

  const commitRename = (tab: Tab) => {
    if (renameCancelled.current) {
      renameCancelled.current = false;
      return;
    }
    const title = draft.trim();
    if (title) {
      setTabs((current) =>
        current.map((item) => (item.id === tab.id ? { ...item, title, autoNumber: undefined } : item))
      );
    }
    setRenamingId(null);
  };

  const cancelRename = () => {
    renameCancelled.current = true;
    setRenamingId(null);
  };

  const startRename = (tab: Tab) => {
    renameCancelled.current = false;
    setDraft(tabTitle(tab));
    setRenamingId(tab.id);
  };

  const focusTab = (id: number) =>
    stageRef.current?.querySelector<HTMLElement>(`[data-pane-tab="${id}"] [role="tab"]`)?.focus({ preventScroll: true });

  const focusedActive = activeOf(focused);
  const liveTabs=tabs.filter(t=>!t.file&&!t.dormant);
  const cells=liveTabs.slice(0,4);
  const chosen=liveTabs.find(t=>t.id===focusedActive);
  if(chosen&&!cells.includes(chosen))cells[3]=chosen;
  const quad=grid&&!split&&chosen&&cells.length>1;
  const cellBounds=(index:number):CSSProperties=>({
    position:"absolute",left:index%2?"50%":0,width:"50%",top:index<2?42:"calc(50% + 21px)",
    bottom:index<2&&cells.length>2?"calc(50% - 21px)":0
  });
  useEffect(()=>{
    if(!quad||!visible)return;
    const switchPane=(e:KeyboardEvent)=>{
      if(!e.altKey||e.ctrlKey||e.metaKey||!cells[+e.key-1]||document.querySelector('[role="dialog"]'))return;
      e.preventDefault();activate(cells[+e.key-1]);
    };
    stageRef.current?.addEventListener("keydown",switchPane);
    const root=stageRef.current;
    return ()=>root?.removeEventListener("keydown",switchPane);
  },[quad,visible,cells]);
  const currentTab = tabs.find((tab) => tab.id === focusedActive);
  const fileFocused = !!currentTab?.file;
  const statusTab = fileFocused
    ? recentTabs.current.find((id) => tabs.some((tab) => tab.id === id && !tab.file))
      ?? tabs.find((tab) => !tab.file && !tab.dormant)?.id
    : focusedActive;
  const activeStatus = tabs.some((tab) => !tab.file && statuses[tab.id] === "reconnecting")
    ? "reconnecting" : statusTab != null ? statuses[statusTab] ?? "connecting" : "closed";
  useLayoutEffect(() => {
    if (focusedActive === null) return;
    recentTabs.current = [focusedActive, ...recentTabs.current.filter((id) => id !== focusedActive)];
    const tab = stageRef.current?.querySelector<HTMLElement>(`[data-pane-tab="${focusedActive}"]`);
    const strip = tab?.parentElement;
    if (!tab || !strip || !strip.clientWidth) return;
    const bounds = tab.getBoundingClientRect();
    const viewport = strip.getBoundingClientRect();
    if (bounds.left < viewport.left) strip.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) strip.scrollLeft += bounds.right - viewport.right;
  }, [focusedActive, focused, split, visible, overflowing]);
  useEffect(() => {
    if (fileFocused) {
      setSnippetsOpen(false);
      setCommandRecordsOpen(false);
    }
  }, [fileFocused]);
  useEffect(() => {
    onStatus(activeStatus);
  }, [activeStatus, onStatus]);

  useLayoutEffect(() => {
    if (!apiRef) return;
    fileTabsByPath.current = new Map(tabs.flatMap((tab) => tab.file ? [[tab.file.path, tab] as const] : []));
    apiRef.current = {
      targets: visibleOnly => tabs.flatMap(tab => {
        if (visibleOnly && (!visible || (quad ? !cells.includes(tab) :
            (zoomed && tab.pane !== focused) || activeOf(tab.pane) !== tab.id))) return [];
        const control = commandControls.current.get(tab.id);
        const session = control?.promptSession();
        return !tab.file && control && session ? [{ id: tab.id, title: tabTitle(tab), session, control }] : [];
      }),
      tabs: () => tabs.map((tab) => ({ id: tab.id, title: tabTitle(tab), kind: tab.file ? "file" : "terminal", path: tab.file?.path })),
      unsavedLog: () => !!recordingRef.current,
      dirtyFiles: () => tabs.flatMap((tab) => tab.file && dirtyRef.current.has(tab.id) ? [tab.file.path] : []),
      renameFiles: (oldPath, newPath) => {
        const previous = currentLayout.current;
        if (!previous.tabs.some((tab) => tab.file && matchesFilePath(tab.file, oldPath))) return;
        const renamed = previous.tabs.map((tab) => {
          if (!tab.file || !matchesFilePath(tab.file, oldPath)) return tab;
          const path = newPath + tab.file.path.slice(oldPath.length);
          const name = path.slice(path.lastIndexOf("/") + 1);
          return { ...tab, title: name, file: { ...tab.file, path, name } };
        });
        currentLayout.current = { ...previous, tabs: renamed };
        setTabs(renamed);
      },
      removeFiles: (path) => {
        const previous = currentLayout.current;
        const next = previous.tabs.filter((tab) => !tab.file || !matchesFilePath(tab.file, path) || dirtyRef.current.has(tab.id));
        if (next.length === previous.tabs.length) return;
        const kept = new Set(next.map((tab) => tab.id));
        recentTabs.current = recentTabs.current.filter((id) => kept.has(id));
        const preferred = { ...previous.activePanes };
        for (const pane of [1, 2] as const) {
          const selected = preferred[pane];
          if (selected !== null && !kept.has(selected)) {
            preferred[pane] = recentTabs.current.find((id) => next.some((tab) => tab.id === id && tab.pane === pane)) ?? null;
          }
        }
        updateLayout(next, previous.split, previous.focused, preferred);
      },
      openFile: (entry, edit = false) => {
        const existing = fileTabsByPath.current.get(entry.path);
        if (existing) {
          activate(existing);
          if (edit) {
            const document = documents.current.get(existing.id);
            if (document) document.edit();
            else setTabs((current) => current.map((tab) => tab.id === existing.id ? { ...tab, initialEdit: true } : tab));
          }
          return;
        }
        const tab: Tab = { id: nextTabId.current++, title: entry.name, pane: focused, file: entry, initialEdit: edit };
        fileTabsByPath.current.set(entry.path, tab);
        setTabs((current) => [...current, tab]);
        setActivePanes((current) => ({ ...current, [focused]: tab.id }));
      },
      activateTab: (id: number) => {
        const tab = tabs.find((item) => item.id === id);
        if (tab) activate(tab);
      },
      reconnect: () => {
        const target = tabs.find((tab) => tab.id === statusTab && !tab.file) ?? tabs.find((tab) => !tab.file);
        if (!target) {
          addTab(focused);
          return;
        }
        if (target.dormant) setTabs((items) => items.map((tab) => tab.id === target.id ? { ...tab, dormant: false } : tab));
        setStatuses((current) => ({ ...current, [target.id]: "reconnecting" }));
        setManualRetries((current) => ({ ...current, [target.id]: (current[target.id] ?? 0) + 1 }));
      },
      openAt: (path: string) => {
        if (!workspace) return false;
        addTab(focused, path);
        return true;
      },
      atPrompt: () => focusedActive !== null && !!commandControls.current.get(focusedActive)?.atPrompt(),
      cd: (path) => focusedActive === null ? null
        : commandControls.current.get(focusedActive)?.run(`cd ${shellQuote(path)}`) ?? null,
    };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, focusedActive, focused, statusTab, tabs, workspace, revealHomeOnNewTerminal, visible, quad, zoomed, activePanes]);

  const newTab = (pane: Pane, existingTabs = tabs, revealHome = true): Tab => {
    const titles = new Set(existingTabs.filter((tab) => !tab.file).map(tabTitle));
    let number = 1;
    while (titles.has(tr("终端 {0}", number))) number++;
    const id = nextTabId.current++;
    if (revealHomeOnNewTerminal && revealHome) revealHomeOnOpen.current.add(id);
    return { id, title: tr("终端 {0}", number), autoNumber: number, pane };
  };

  const addTab = (pane: Pane, initialDirectory?: string, tmuxName?: string) => {
    const tab = { ...newTab(pane, tabs, initialDirectory === undefined), initialDirectory, tmuxName };
    setTabs((current) => [...current, tab]);
    setActivePanes((current) => ({ ...current, [pane]: tab.id }));
    setFocused(pane);
  };

  const updateLayout = (
    next: Tab[],
    layout: SplitLayout | null,
    focus: Pane,
    preferred: ActivePanes
  ) => {
    const first = activeIn(next, 1, preferred[1]);
    const second = activeIn(next, 2, preferred[2]);
    if (layout && first && second) {
      const nextTabs = next.map((tab) =>
        tab.id === first.id || tab.id === second.id ? { ...tab, dormant: false } : tab
      );
      const nextActive = { 1: first.id, 2: second.id };
      currentLayout.current = { tabs: nextTabs, split: layout, focused: focus, activePanes: nextActive };
      setTabs(nextTabs);
      setActivePanes(nextActive);
      setFocused(focus);
      setSplit(layout);
      return;
    }

    resizeDrag.current = null;
    const active = (focus === 1 ? first ?? second : second ?? first)?.id ?? null;
    const nextTabs = next.map((tab) => ({
      ...tab, pane: 1 as const, dormant: tab.id === active ? false : tab.dormant,
    }));
    const nextActive = { 1: active, 2: null };
    currentLayout.current = { tabs: nextTabs, split: null, focused: 1, activePanes: nextActive };
    setTabs(nextTabs);
    setActivePanes(nextActive);
    setFocused(1);
    setSplit(null);
  };

  const closeTabs = (ids: number[], keepId?: number) => {
    // Two "save and close" replies can arrive in the same React batch.
    const layout = currentLayout.current;
    const requested = new Set(ids);
    if (recordingRef.current && requested.has(recordingRef.current.tabId)) {
      setToolsOpen(true);
      return;
    }
    const targets = layout.tabs.filter((tab) => requested.has(tab.id));
    if (!targets.length) return;
    const closes: Promise<void>[] = [];
    for (const { id } of targets) {
      revealHomeOnOpen.current.delete(id);
      onFileDirty(id, false);
      const close = closeHandlers.current.get(id);
      if (close) closes.push(close());
    }
    if (closes.length) {
      pendingClose.current = Promise.allSettled([pendingClose.current, ...closes]).then(() => undefined);
    }
    setStatuses((current) => {
      const next = { ...current };
      for (const { id } of targets) delete next[id];
      return next;
    });
    const next = layout.tabs.filter((tab) => !requested.has(tab.id));
    recentTabs.current = recentTabs.current.filter((id) => !requested.has(id));
    const preferred = { ...layout.activePanes };
    for (const pane of [1, 2] as const) {
      const active = preferred[pane];
      if (active === null || !requested.has(active)) continue;
      const remaining = next.filter((tab) => tab.pane === pane);
      preferred[pane] = remaining.find(({ id }) => id === keepId)?.id
        ?? recentTabs.current.find((id) => remaining.some((tab) => tab.id === id))
        ?? remaining.at(-1)?.id ?? null;
    }
    const terminal = targets.find((tab) => !tab.file);
    if (terminal && !next.some((tab) => !tab.file)) {
      const fresh = newTab(terminal.pane, next, false);
      next.push(fresh);
      const active = layout.activePanes[terminal.pane];
      if (active !== null && requested.has(active)) preferred[terminal.pane] = fresh.id;
    }
    updateLayout(next, layout.split, layout.focused, preferred);
  };
  const closeTab = (id: number) => closeTabs([id]);
  // Saving and closing can finish after the user changes panes or opens other files.
  const closeLatest = useRef(closeTab);
  useLayoutEffect(() => { closeLatest.current = closeTab; });
  const closeDocument = useCallback((id: number) => closeLatest.current(id), []);
  const requestCloseTab = (tab: Tab) => {
    const document = documents.current.get(tab.id);
    if (!document) {
      closeTab(tab.id);
      return;
    }
    if (document.needsCloseReview()) activate(tab);
    document.requestClose();
  };
  const needsCloseReview = (tab: Tab) =>
    dirtyRef.current.has(tab.id) || documents.current.get(tab.id)?.needsCloseReview() === true;
  const requestBulkClose = (targets: Tab[], anchor: Tab, scope: "all" | "partial") => {
    const ids = targets.map(({ id }) => id);
    if (scope === "all" || targets.some(needsCloseReview)) {
      setCloseRequest({ pane: anchor.pane, ids, keepId: scope === "partial" ? anchor.id : undefined });
    } else {
      closeTabs(ids, anchor.id);
    }
  };
  const zoneAt = (event: globalThis.PointerEvent): Zone | null => {
    const stage = stageRef.current;
    if (!stage?.contains(document.elementFromPoint(event.clientX, event.clientY))) return null;
    const rect = stage.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    const edge = 0.22;
    if (x < edge) return "left";
    if (x > 1 - edge) return "right";
    if (y < edge) return "top";
    if (y > 1 - edge) return "bottom";
    return "center";
  };

  const splitTab = (tab: Tab, direction: SplitLayout["direction"], target: Pane, swap = false) => {
    if (!split) {
      const opposite = otherPane(target);
      const next = tabs.map((item) => ({
        ...item,
        pane: item.id === tab.id ? target : opposite,
      }));
      if (next.length === 1) next.push(newTab(opposite));
      updateLayout(next, { direction, ratio: 0.5 }, target, {
        1: target === 1 ? tab.id : null,
        2: target === 2 ? tab.id : null,
      });
      return;
    }

    const preferred = { ...activePanes, [target]: tab.id };
    const swapId = tab.pane !== target &&
      (swap || !tabs.some((item) => item.pane === tab.pane && item.id !== tab.id))
      ? activeOf(target)
      : null;
    if (swapId !== null) preferred[tab.pane] = swapId;
    const next = tabs.map((item) => {
      if (item.id === tab.id) return { ...item, pane: target };
      if (item.id === swapId) return { ...item, pane: tab.pane };
      return item;
    });
    updateLayout(next, { ...split, direction }, target, preferred);
  };

  const [sortTarget, setSortTarget] = useState<number | null>(null);
  const dragTab = (event: PointerEvent<HTMLDivElement>, tab: Tab) => {
    ignoreTabClick.current = false;
    if (event.target instanceof Element && event.target.closest(".tab-close, .tab-rename")) return;
    const overTab = (pointer: globalThis.PointerEvent) => {
      const element = document.elementFromPoint(pointer.clientX, pointer.clientY)?.closest<HTMLElement>("[data-pane-tab]");
      return tabs.find((item) => item.id === Number(element?.dataset.paneTab) && item.pane === tab.pane);
    };
    startTabDrag(event, (move) => {
      ignoreTabClick.current = true;
      const target = overTab(move);
      setSortTarget(target && target.id !== tab.id && !!target.pinned === !!tab.pinned ? target.id : null);
      const zone = target ? null : zoneAt(move);
      setDropZone(zone === "center" && !split ? null : zone);
    }, (end) => {
      setDropZone(null);
      setSortTarget(null);
      const target = end && overTab(end);
      if (target) {
        if (target.id !== tab.id && !!target.pinned === !!tab.pinned) {
          setTabs((current) => {
            const from = current.findIndex((item) => item.id === tab.id);
            const to = current.findIndex((item) => item.id === target.id);
            if (from < 0 || to < 0) return current;
            const next = current.slice();
            next.splice(to, 0, ...next.splice(from, 1));
            return next;
          });
        }
        return;
      }
      const zone = end && zoneAt(end);
      if (!zone) return;
      if (zone === "center") {
        if (split) splitTab(tab, split.direction, otherPane(tab.pane), true);
        return;
      }
      const direction = zone === "left" || zone === "right" ? "row" : "column";
      splitTab(tab, direction, zone === "left" || zone === "top" ? 1 : 2);
    });
  };

  const startSplitDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!split || event.button !== 0 || resizeDrag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeDrag.current = { pointerId: event.pointerId, ratio: split.ratio };
  };

  const moveSplitter = (event: PointerEvent<HTMLDivElement>) => {
    const drag = resizeDrag.current;
    const stage = stageRef.current;
    if (!stage || !split || drag?.pointerId !== event.pointerId) return;
    const rect = stage.getBoundingClientRect();
    const ratio = split.direction === "row"
      ? (event.clientX - rect.left) / rect.width
      : (event.clientY - rect.top) / rect.height;
    drag.ratio = Math.min(0.8, Math.max(0.2, ratio));
    stage.style.setProperty("--term-ratio", `${drag.ratio * 100}%`);
  };

  const finishSplitDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = resizeDrag.current;
    if (drag?.pointerId !== event.pointerId) return;
    resizeDrag.current = null;
    setSplit((current) => current && { ...current, ratio: drag.ratio });
  };

  const stopSplit = () => {
    updateLayout(tabs, null, focused, activePanes);
  };

  const toggleSplit = (direction: SplitLayout["direction"]) => {
    if (split?.direction === direction) {
      stopSplit();
    } else if (split) {
      setSplit({ ...split, direction });
    } else {
      const tab = activeIn(tabs, 1, focusedActive);
      if (tab) splitTab(tab, direction, 1);
    }
  };

  const snippetGroups = [...new Set(snippets.map((item) => item.group).filter((group): group is string => !!group))];
  const filtered = snippetGroup ? snippets.filter((item) => item.group === snippetGroup) : snippets;
  const previewedSnippet = filtered.find((snippet) => snippet.id === previewedSnippetId) ?? filtered[0];

  const runSnippet = async (snippet: Snippet, expanded?: string) => {
    try {
      if (snippet.template) {
        const session = focusedActive !== null && commandControls.current.get(focusedActive)?.promptSession();
        if (!session || focusedActive === null || (expanded && (template?.id !== focusedActive || session !== template.session))) {
          onNotify(tr("请在空闲的 Shell 提示符处运行模板。"), "warn");
          return;
        }
        if (!expanded) {
          setTemplate({ snippet, id: focusedActive, session });
          return;
        }
      }
      const control = focusedActive !== null ? commandControls.current.get(focusedActive) : undefined;
      const pending = expanded
        ? control?.run(expanded, true, "template")
        : control?.run(snippet.command);
      if (!pending) {
        if (expanded) return onNotify(tr("请在空闲的 Shell 提示符处运行模板。"), "warn");
        await writeText(snippet.command);
        onNotify(tr("已复制命令。可在终端提示符处粘贴后运行。"));
        return;
      }
      await pending;
      onNotify(tr("已发送「{0}」", snippet.name));
    } catch (error) {
      onNotify(tr("运行「{0}」失败：{1}", snippet.name, errorMessage(error)), "error");
    }
  };

  const orderedTabs = [...tabs].sort((a, b) =>
    a.pane - b.pane || Number(!!b.pinned) - Number(!!a.pinned));
  const menuTab = tabMenu && orderedTabs.find((tab) => tab.id === tabMenu.id);
  const pickerActions: MenuAction[] = tabPicker ? orderedTabs.filter((tab) => tab.pane === tabPicker.pane).map((tab) => ({
    id: tab.id,
    label: tabTitle(tab),
    title: tab.file?.path,
    icon: tab.file ? "file" : tab.pinned ? "pin" : "terminal",
    current: activeOf(tab.pane) === tab.id,
    status: dirtyIds.has(tab.id) ? tr("未保存") : tab.pinned ? tr("已固定") : undefined,
    onSelect: () => {
      if (activeOf(tab.pane) === tab.id && focused === tab.pane) focusTab(tab.id);
      else activate(tab);
    },
  })) : [];
  const tabMenuActions: MenuAction[] = [];
  if (menuTab) {
    const inPane = orderedTabs.filter((tab) => tab.pane === menuTab.pane);
    const closable = inPane.filter((tab) => !tab.pinned);
    const others = closable.filter((tab) => tab.id !== menuTab.id);
    const right = inPane.slice(inPane.indexOf(menuTab) + 1).filter((tab) => !tab.pinned);
    if (!menuTab.file) {
      tabMenuActions.push({ label: tr("重命名终端"), icon: "edit", onSelect: () => startRename(menuTab) });
      tabMenuActions.push({ label: tr("复制会话"), icon: "copy", onSelect: () => addTab(menuTab.pane, menuTab.initialDirectory) });
      if (tabs.filter((tab) => !tab.file && !tab.dormant).length >= 2) {
        tabMenuActions.push({ label: tr("批量发送命令…"), icon: "terminal", onSelect: () => {
          const targets = orderedTabs.flatMap((tab) => {
            const id = tab.id;
            const control = commandControls.current.get(id);
            const session = control?.promptSession();
            return control && session ? [{ id, title: tabTitle(tab), session, control }] : [];
          });
          if (targets.length < 2) onNotify(tr("需要至少两个处于 Shell 提示符的终端"));
          else setBroadcast(targets);
        } });
      }
    }
    tabMenuActions.push(
      { label: tr("标签颜色…"), icon: "palette", onSelect: () => setColorTarget(menuTab.id) },
      {
        label: menuTab.pinned ? tr("取消固定") : tr("固定标签"),
        icon: "pin",
        onSelect: () => setTabs((current) => current.map((tab) =>
          tab.id === menuTab.id ? { ...tab, pinned: !tab.pinned } : tab)),
      },
      { label: "", separator: true, onSelect: () => {} },
      { label: tr("关闭标签"), icon: "close", onSelect: () => requestCloseTab(menuTab) },
      { label: tr("关闭其他标签"), icon: "list", disabled: !others.length, onSelect: () => requestBulkClose(others, menuTab, "partial") },
      { label: tr("关闭右侧标签"), icon: "arrowRight", disabled: !right.length, onSelect: () => requestBulkClose(right, menuTab, "partial") },
      { label: "", separator: true, onSelect: () => {} },
      {
        label: split ? tr("关闭此窗格的全部标签") : tr("关闭全部标签"),
        icon: "close",
        danger: true,
        disabled: !closable.length,
        onSelect: () => requestBulkClose(closable, menuTab, "all"),
      },
    );
  }
  const requestedTabs = closeRequest ? tabs.filter((tab) =>
    !tab.pinned && tab.pane === closeRequest.pane && closeRequest.ids.includes(tab.id)
  ) : [];
  const confirmedTabs = requestedTabs.filter((tab) => !needsCloseReview(tab));
  const unsavedPaths = requestedTabs.flatMap((tab) => tab.file && needsCloseReview(tab) ? [tab.file.path] : []);
  const snapLabel =
    dropZone === "left"
      ? tr("左半屏")
      : dropZone === "right"
        ? tr("右半屏")
        : dropZone === "top"
          ? tr("上半屏")
          : dropZone === "bottom"
            ? tr("下半屏")
            : tr("交换窗格");

  const stripStyle = (pane: Pane): CSSProperties => {
    if (zoomed) return pane === focused ? { left: 0, right: 0, top: 0, width: "100%" } : { display: "none" };
    if (!split) return pane === 1 ? {} : { display: "none" };
    if (split.direction === "row") {
      return pane === 1
        ? { right: "auto", width: "calc(var(--term-ratio) - 3px)" }
        : { left: "auto", width: "calc(100% - var(--term-ratio) - 3px)" };
    }
    return pane === 1
      ? { bottom: "auto" }
      : { top: "var(--term-ratio)" };
  };

  const renderStrip = (pane: Pane, withTools: boolean) => (
    <>
      <div
        className="term-tabs-list"
        onDoubleClick={event => {
          if (split && event.target === event.currentTarget) { setFocused(pane); setZoom(!zoomed); }
        }}
        role="tablist"
        aria-label={split ? tr("窗格 {0} 的标签页", pane) : tr("工作区标签页")}
        onWheel={(event) => {
          if (event.deltaY === 0) return;
          event.currentTarget.scrollLeft += event.deltaY;
        }}
      >
        {orderedTabs
          .filter((tab) => tab.pane === pane)
          .map((tab) => (
            <div
              key={tab.id}
              data-pane-tab={tab.id}
              data-sort-target={sortTarget === tab.id || undefined}
              className={`term-tab ${tab.id === activeOf(tab.pane) ? "is-active" : ""}${tab.file ? " is-file" : ""}`}
              role="presentation"
              onPointerDown={(event) => dragTab(event, tab)}
              onClick={(event) => {
                if (event.detail && ignoreTabClick.current) return;
                activate(tab);
              }}
              onKeyDown={(event) => {
                if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab" || event.nativeEvent.isComposing) return;
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setTabPicker(null);
                  setTabMenu({ id: tab.id, x: rect.left, y: rect.bottom });
                } else if (event.key === "Delete") {
                  event.preventDefault();
                  requestCloseTab(tab);
                  const strip = event.currentTarget.parentElement;
                  requestAnimationFrame(() => {
                    if (document.activeElement === document.body) strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
                  });
                } else if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  activate(tab);
                  event.target.blur();
                  if (tab.file) documents.current.get(tab.id)?.focus();
                  else stageRef.current?.querySelector<HTMLElement>(`[data-terminal-id="${tab.id}"] .xterm-helper-textarea`)
                    ?.focus({ preventScroll: true });
                } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                  event.preventDefault();
                  const samePane = orderedTabs.filter((item) => item.pane === pane);
                  const index = samePane.indexOf(tab);
                  const next = event.key === "Home" ? 0 : event.key === "End" ? samePane.length - 1
                    : (index + (event.key === "ArrowLeft" ? -1 : 1) + samePane.length) % samePane.length;
                  focusTab(samePane[next].id);
                  activate(samePane[next]);
                }
              }}
              onContextMenu={(event) => {
                if (event.target instanceof HTMLInputElement) return;
                event.preventDefault();
                setTabPicker(null);
                setTabMenu({ id: tab.id, x: event.clientX, y: event.clientY });
              }}
              title={tab.file?.path ?? tr("右键操作，拖到边缘分屏")}
            >
              {renamingId === tab.id ? (
                <input
                  ref={renameRef}
                  className="tab-rename"
                  aria-label={tr("重命名 {0}", tabTitle(tab))}
                  autoFocus
                  value={draft}
                  maxLength={40}
                  onChange={(event) => setDraft(event.target.value)}
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter" || event.key === "Escape") {
                      event.preventDefault();
                      if (event.key === "Escape") cancelRename();
                      event.currentTarget.blur();
                      requestAnimationFrame(() => focusTab(tab.id));
                    }
                  }}
                  onBlur={() => commitRename(tab)}
                />
              ) : (
                <div className="term-tab-target" id={`${tabListId}-tab-${tab.id}`} role="tab" aria-selected={tab.id === activeOf(pane)}
                  aria-controls={`${tabListId}-panel-${tab.id}`}
                  onDoubleClick={() => { if (!tab.file) startRename(tab); }}
                  tabIndex={tab.id === activeOf(pane) ? 0 : -1} aria-haspopup="menu"
                  aria-label={[tabTitle(tab), tab.pinned && tr("已固定"), dirtyIds.has(tab.id) && tr("未保存")].filter(Boolean).join("，")}
                  onMouseDown={(event) => { if (event.button === 0) event.preventDefault(); }}>
                  {tab.color && <i className="tab-color" title={colorNames()[tabColors.indexOf(tab.color)] + tr("色标签")} style={{ background: `var(--${tab.color})` }} />}
                  {tab.file && <Icon name="file" size={13} />}
                  {tab.pinned && <Icon name="pin" size={12} />}
                  {recording?.tabId === tab.id && <span className="session-log-dot" title={tr("本地终端日志")}>●</span>}
                  {!tab.file&&<span className="tab-signal" data-state={signals[tab.id]?.[0]}>{statuses[tab.id]==="closed"?"○":statuses[tab.id]==="reconnecting"?"↻":statuses[tab.id]==="connecting"?"…":signals[tab.id]}</span>}
                  <span className="tab-title" title={tab.tmuxName}>{tab.tmuxName && "tmux · "}{tabTitle(tab)}</span>
                  {dirtyIds.has(tab.id) && <span className="file-dirty" aria-hidden="true" />}
                </div>
              )}
              <button
                className="tab-close"
                type="button"
                tabIndex={-1}
                aria-label={tr("关闭 {0}", tabTitle(tab))}
                onClick={(event) => {
                  event.stopPropagation();
                  requestCloseTab(tab);
                }}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}
      </div>
      <button
        className="tab-add"
        type="button"
        aria-label={tr("新建终端")}
        onClick={() => addTab(pane)}
      >
        <Icon name="plus" size={15} />
      </button>
      {overflowing[pane] && <button type="button" className="term-tabs-overflow icon-btn small"
        aria-label={tr("查看此窗格所有标签")} title={tr("查看此窗格所有标签")} aria-haspopup="menu"
        aria-expanded={tabPicker?.pane === pane} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => {
          const anchor = event.currentTarget.getBoundingClientRect();
          setTabMenu(null);
          setTabPicker((current) => current?.pane === pane ? null : { pane, x: anchor.right, y: anchor.bottom + 4 });
        }}>
        <Icon name="chevronDown" size={14} />
      </button>}

      {split && <button className="icon-btn small" type="button" aria-pressed={zoomed}
        title={zoomed ? tr("恢复分屏") : tr("放大窗格")} aria-label={zoomed ? tr("恢复分屏") : tr("放大窗格")}
        onClick={() => { setFocused(pane); setZoom(!zoomed); }}>
        <Icon name="maximize" size={13} />
      </button>}
      {withTools && !zoomed && (
        <div className="term-tools">
          <button
            className={`icon-btn small ${split?.direction === "row" ? "is-on" : ""}`}
            type="button"
            title={tr("左右分屏")}
            aria-label={tr("左右分屏")}
            aria-pressed={split?.direction === "row"}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggleSplit("row")}
          >
            <Icon name="split" size={13} />
          </button>
          <button
            className={`icon-btn small ${split?.direction === "column" ? "is-on" : ""}`}
            type="button"
            title={tr("上下分屏")}
            aria-label={tr("上下分屏")}
            aria-pressed={split?.direction === "column"}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggleSplit("column")}
          >
            <Icon name="splitVertical" size={13} />
          </button>
          <button
            className={`icon-btn small ${snippetsOpen ? "is-on" : ""}`}
            type="button"
            title={tr("常用命令")}
            disabled={fileFocused}
            aria-label={tr("常用命令")}
            aria-expanded={snippetsOpen}
            onClick={() => {
              setSnippetGroup("");
              setSnippets(readSnippets());
              setPreviewedSnippetId(null);
              setSnippetsOpen((value) => !value);
              setCommandRecordsOpen(false);
            }}
          >
            <Icon name="command" size={14} />
          </button>
          {shellIntegration && !currentTab?.tmuxName && (
            <button
              className={`icon-btn small ${commandRecordsOpen ? "is-on" : ""}`}
              type="button"
              title={tr("本次会话的命令记录")}
              disabled={fileFocused}
              aria-label={tr("命令记录")}
              aria-expanded={commandRecordsOpen}
              onClick={() => {
                setCommandRecordsOpen((value) => !value);
                setSnippetsOpen(false);
              }}
            >
              <Icon name="list" size={14} />
            </button>
          )}
          {!split&&liveTabs.length>1&&<button className={"icon-btn small"+(quad?" is-on":"")} title="▦ 2×2 · Alt + 1–4" onClick={()=>setGrid(!grid)}>▦</button>}
          <button className={recording ? "icon-btn small is-on" : "icon-btn small"} type="button"
            title={tr("终端工具 · tmux 与本地日志")} aria-label={tr("终端工具")} onClick={() => setToolsOpen(true)}>
            <Icon name="more" size={14} />
          </button>
        </div>
      )}
    </>
  );

  return (
    <>
      <section
        ref={stageRef}
        className="term-panel"
        style={{ "--term-ratio": `${(split?.ratio ?? 0.5) * 100}%` } as CSSProperties}
      >
        <div className={`term-tabs${split && focused === 1 ? " is-input-pane" : ""}`}
          ref={(element) => { tabStrips.current[1] = element; }} style={stripStyle(1)}>
          {renderStrip(1, true)}
        </div>
        {split && (
          <div className={`term-tabs${focused === 2 ? " is-input-pane" : ""}`}
            ref={(element) => { tabStrips.current[2] = element; }} style={stripStyle(2)}>
            {renderStrip(2, false)}
          </div>
        )}

        {tabs.filter((tab) => !tab.file && !tab.dormant).map((tab) => (
          <TerminalSession
            key={tab.id}
            tabId={tab.id}
            tabListId={tabListId}
            connection={connection}
            workspace={workspace}
            afterClose={pendingClose.current}
            registerClose={(close) => {
              if (close) closeHandlers.current.set(tab.id, close);
              else closeHandlers.current.delete(tab.id);
            }}
            registerCommand={(control) => {
              if (control) commandControls.current.set(tab.id, control);
              else commandControls.current.delete(tab.id);
            }}
            visible={visible}
            onActivity={s=>setSignals(old=>old[tab.id]===s?old:{...old,[tab.id]:s})}
            quad={!!quad}
            active={quad?cells.includes(tab):(!zoomed || tab.pane === focused) && activeOf(tab.pane) === tab.id}
            focused={quad?tab.id===focusedActive:tab.pane === focused}
            auth={auth}
            prepared={tab.id === initialActive.ids[initialActive.focused] ? prepared : undefined}
            initialDirectory={tab.initialDirectory}
            tmuxName={tab.tmuxName}
            recordOutput={recording?.tabId === tab.id && !recording.stopped
              ? (data) => recording.log.append(data) : undefined}
            autoReconnect={autoReconnect}
            copyOnSelect={copyOnSelect}
            onPathClick={onPathClick}
            shellIntegration={shellIntegration}
            colors={visible ? colors : undefined}
            commandRecordsOpen={shellIntegration && !tab.tmuxName && commandRecordsOpen && tab.id === focusedActive}
            onCommandRecordsClose={() => setCommandRecordsOpen(false)}
            onNotify={onNotify}
            theme={theme}
            retryKey={retryKey}
            manualRetry={manualRetries[tab.id] ?? 0}
            bounds={quad?cellBounds(cells.indexOf(tab)):hostBounds(tab.pane, zoomed ? null : split)}
            onFocusPane={()=>{if(quad){if(tab.id!==focusedActive)activate(tab)}else setFocused(tab.pane)}}
            onStatus={(status) =>
              setStatuses((current) => ({ ...current, [tab.id]: status }))
            }
            onSecretRequired={setCredential}
            onSessionChange={(sessionId) => {
              if (sessionId && revealHomeOnOpen.current.delete(tab.id)) onNewTerminalHome?.();
            }}
          />
        ))}

        {tabs.map((tab) => tab.file && (
          <div
            key={tab.id}
            className="file-document-pane"
            data-document-id={tab.id}
            id={`${tabListId}-panel-${tab.id}`}
            role="tabpanel"
            aria-labelledby={`${tabListId}-tab-${tab.id}`}
            style={hostBounds(tab.pane, zoomed ? null : split)}
            hidden={(zoomed && tab.pane !== focused) || activeOf(tab.pane) !== tab.id}
            onFocusCapture={() => setFocused(tab.pane)}
            onPointerDownCapture={() => setFocused(tab.pane)}
          >
            <Suspense fallback={<div className="file-document-loading" role="status">{tr("正在打开文件…")}</div>}>
              <DocumentHost
                id={tab.id}
                workspaceKey={workspaceStorageKey(connection)}
                entry={tab.file}
                initialEdit={tab.initialEdit}
                sessionId={sessionId}
                waitingForConnection={waitingForConnection}
                active={visible && tab.id === focusedActive}
                visible={visible && (!zoomed || tab.pane === focused) && activeOf(tab.pane) === tab.id}
                documents={documents.current}
                onClose={closeDocument}
                onSaved={onFileSaved}
                onDirty={onFileDirty}
                onNotify={onNotify}
              />
            </Suspense>
          </div>
        ))}

        {split && !zoomed && (
          <div
            className={`term-splitter ${split.direction}`}
            role="separator"
            aria-orientation={split.direction === "row" ? "vertical" : "horizontal"}
            aria-label={tr("调整分屏比例")}
            onPointerDown={startSplitDrag}
            onPointerMove={moveSplitter}
            onPointerUp={finishSplitDrag}
            onPointerCancel={finishSplitDrag}
            onLostPointerCapture={finishSplitDrag}
            onDoubleClick={stopSplit}
            title={tr("拖动调整比例，双击取消分屏")}
          />
        )}
        {dropZone && (
          <div className={`term-snap ${dropZone}`} aria-hidden="true">
            <span>{snapLabel}</span>
          </div>
        )}

        {snippetsOpen && (
          <section className="term-snippets" aria-label={tr("常用命令")}>
            <header className="term-blocks-head">
              <h2>{tr("常用命令")}</h2>
              {!!snippetGroups.length && <select className="input session-group" value={snippetGroup}
                aria-label={tr("命令分组")} onChange={(event) => setSnippetGroup(event.target.value)}>
                <option value="">{tr("全部分组")}</option>
                {snippetGroups.map((group) => <option key={group} value={group}>{group}</option>)}
              </select>}
              <button
                className="icon-btn small"
                type="button"
                aria-label={tr("关闭常用命令")}
                onClick={() => setSnippetsOpen(false)}
              >
                <Icon name="close" size={13} />
              </button>
            </header>
            {!previewedSnippet ? (
              <p className="term-blocks-empty">{tr("在「设置 → 终端 → 常用命令」中添加。")}</p>
            ) : (
              <>
                <ul className="term-snippet-list">
                  {filtered.map((snippet) => (
                    <li
                      key={snippet.id}
                      className={`term-snippet-row ${previewedSnippet.id === snippet.id ? "is-active" : ""}`}
                      onMouseEnter={() => setPreviewedSnippetId(snippet.id)}
                      onFocusCapture={() => setPreviewedSnippetId(snippet.id)}
                    >
                      <div className="term-snippet-info" tabIndex={0}>
                        <span className="term-snippet-name">{snippet.group && snippet.group + " / "}{snippet.name}</span>
                        <code className="term-snippet-command">{snippet.command}</code>
                      </div>
                      <div className="term-snippet-actions">
                        <button
                          className="btn small"
                          type="button"
                          aria-label={tr("在当前窗格运行 {0}", snippet.name)}
                          title={tr("在空闲提示符运行命令")}
                          onClick={() => void runSnippet(snippet)}
                        >
                          {snippet.template ? tr("填写参数") : tr("当前终端运行")}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
                <div className="term-snippet-preview">
                  <span>{tr("完整命令")}</span>
                  <pre aria-label={tr("完整命令预览")} tabIndex={0}>{previewedSnippet.command}</pre>
                </div>
              </>
            )}
          </section>
        )}
      </section>

      {visible && template && <TemplateDialog snippet={template.snippet} onCancel={() => setTemplate(null)}
        onRun={(command) => { void runSnippet(template.snippet, command); setTemplate(null); }} />}
      {visible && toolsOpen && <SessionTools
        current={currentTab && !currentTab.file ? tabTitle(currentTab) : ""}
        recording={recording}
        recordingTitle={tabs.find((tab) => tab.id === recording?.tabId)?.title}
        onStart={() => {
          if (!currentTab || currentTab.file) return;
          setRecording({ tabId: currentTab.id, log: new TerminalLog(), stopped: false });
          setToolsOpen(false);
        }}
        onStop={() => recording && setRecording({ ...recording, stopped: true })}
        onDiscard={() => { setRecording(null); setToolsOpen(false); }}
        onSave={async () => {
          if (!recording?.stopped) return;
          try {
            const path = await invoke<string | null>("save_terminal_log", { text: recording.log.text() });
            if (!path) return;
            setRecording(null);
            setToolsOpen(false);
            onNotify(isHarmony ? tr("终端日志已保存") : tr("终端日志已保存到 {0}", path), "success");
          } catch { onNotify(tr("保存日志失败，请检查文件权限和可用空间。"), "error"); }
        }}
        onTmux={() => {
          addTab(focused, undefined, "farink-" + randomUuid().replaceAll("-", ""));
          setToolsOpen(false);
        }}
        onCancel={() => setToolsOpen(false)} />}
      {visible && tabMenu && menuTab && (
        <ContextMenu key={menuTab.id} x={tabMenu.x} y={tabMenu.y} actions={tabMenuActions}
          onClose={() => setTabMenu(null)} focusOnOpen onReturnFocus={() => focusTab(menuTab.id)} />
      )}
      {visible && tabPicker && pickerActions.length > 0 && (
        <ContextMenu key={tabPicker.pane} x={tabPicker.x} y={tabPicker.y} actions={pickerActions}
          alignEnd label={tr("此窗格的标签")} className="term-tabs-picker" focusOnOpen onClose={() => setTabPicker(null)}
          onReturnFocus={() => tabStrips.current[tabPicker.pane]?.querySelector<HTMLElement>(".term-tabs-overflow")?.focus({ preventScroll: true })} />
      )}
      {visible && colorTarget !== null && <ModalDialog className="tab-palette" label={tr("标签颜色")} onCancel={() => setColorTarget(null)}>
        <header className="modal-head"><h2>{tr("标签颜色")}</h2><span className="spacer" />
          <button className="btn small ghost" onClick={() => setColorTarget(null)}>{tr("取消")}</button></header>
        <div className="modal-body">
          {[...tabColors, undefined].map((color, i) => <button type="button" className="btn small ghost" key={color ?? "clear"}
            aria-pressed={tabs.find((item) => item.id === colorTarget)?.color === color}
            onClick={() => {
              setTabs((current) => current.map((tab) => tab.id === colorTarget ? { ...tab, color } : tab));
              setColorTarget(null);
            }}>
            {color && <i className="tab-color" style={{ background: "var(--" + color + ")" }} />}
            {color ? colorNames()[i] + tr("色") : tr("无色")}
          </button>)}
        </div>
      </ModalDialog>}
      {visible && broadcast && <CommandBroadcast host={connection.name} targets={broadcast}
        onClose={() => setBroadcast(null)} onNotify={onNotify} />}
      {visible && requestedTabs.length > 0 && (
        <CloseTabsDialog count={confirmedTabs.length} scoped={!!split} unsavedPaths={unsavedPaths}
          hasTerminals={confirmedTabs.some((tab) => !tab.file)}
          preservesPinned={tabs.some((tab) => tab.pinned && tab.pane === closeRequest?.pane)}
          onCancel={() => setCloseRequest(null)}
          onConfirm={() => {
            setCloseRequest(null);
            closeTabs(confirmedTabs.filter((tab) => !needsCloseReview(tab)).map((tab) => tab.id), closeRequest?.keepId);
          }} />
      )}
      {visible && credential && (
        <CredentialDialog key={credential.target + ":" + credential.kind} {...credential}
          onCancel={() => setCredential(null)}
          onSubmit={(value, remember) => {
            auth.answer(credential, value, remember);
            setCredential(null);
            setRetryKey((key) => key + 1);
          }}
        />
      )}
    </>
  );
}

function CloseTabsDialog({ count, scoped, unsavedPaths, hasTerminals, preservesPinned, onCancel, onConfirm }: {
  count: number;
  scoped: boolean;
  unsavedPaths: string[];
  hasTerminals: boolean;
  preservesPinned: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);

  const title = count ? tr("关闭{0} {1} 个标签？", scoped ? tr("此窗格的") : "", count) : tr("文件尚未保存");
  return (
    <dialog ref={dialog} className="modal prompt-modal" aria-label={title}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}>
      <header className="modal-head"><h2>{title}</h2></header>
      {(hasTerminals || preservesPinned || unsavedPaths.length > 0) && <div className="modal-body">
        {hasTerminals && <p className="credential-desc">{tr("关闭终端会中断其中正在运行的命令。")}</p>}
        {preservesPinned && <p className="credential-desc">{tr("已固定的标签会保留。")}</p>}
        {unsavedPaths.length > 0 && <>
          <p className="credential-desc">{tr("请保存或单独关闭以下文件。")}</p>
          <UnsavedFiles paths={unsavedPaths} />
        </>}
      </div>}
      <footer className="modal-foot">
        <span className="spacer" />
        <button ref={cancel} className="btn ghost small" type="button" onClick={onCancel}>{tr("取消")}</button>
        {count > 0 && <button className="btn danger small" type="button" onClick={onConfirm}>
          {unsavedPaths.length > 0 ? tr("关闭其余标签") : tr("确认关闭")}
        </button>}
      </footer>
    </dialog>
  );
}

function DocumentHost({ id, documents, onDirty, onClose, ...props }: {
  id: number;
  workspaceKey: string;
  entry: FsEntry;
  sessionId: string | null;
  waitingForConnection: boolean;
  active: boolean;
  visible: boolean;
  initialEdit?: boolean;
  documents: Map<number, RemoteFileDocumentHandle>;
  onDirty: (id: number, dirty: boolean) => void;
  onClose: (id: number) => void;
  onSaved?: (path: string) => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}) {
  const register = useCallback((handle: RemoteFileDocumentHandle | null) => {
    if (handle) documents.set(id, handle);
    else documents.delete(id);
  }, [documents, id]);
  const dirtyChanged = useCallback((dirty: boolean) => onDirty(id, dirty), [onDirty, id]);
  const close = useCallback(() => onClose(id), [onClose, id]);
  return <RemoteFileDocument {...props} ref={register} onDirtyChange={dirtyChanged} onClose={close} />;
}

/** POSIX single-quote escaping so paths with spaces/quotes are safe. */
function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
