import { tr, useLanguage } from "../lib/i18n.ts";
import { useDirectoryWindow } from "../lib/useDirectoryWindow";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke, isHarmony, isMac, isTauri, writeText } from "../lib/platform";
import type {
  DirListing,
  FsEntry,
  RemoteProperties,
  SearchHit,
  ToastLevel,
} from "../lib/types";
import { Icon } from "./Icon";
import { ContextMenu, type MenuAction } from "./ContextMenu";
import type { TerminalApi } from "./TerminalTabs";
import {
  DeleteRemoteDialog,
  PromptDialog,
  PropertiesDialog,
  type PromptState,
  type PropertiesState,
  type RemoteDeleteTarget,
} from "./FileDialogs";
import { ChmodDialog, DirectoryFilterDialog } from "./FileOpsDialogs";
import { FileComparison } from "./FileComparison";
import { DirectorySearchDialog } from "./DirectorySearchDialog";
import { DirectoryPlacesControl } from "./DirectoryPlacesControl";
import { formatSize } from "../lib/fs";
import { describeError, errorMessage } from "../lib/error";
import { directoryNameVisible, type DirectoryFilter } from "../lib/directoryFilter";
import type { DirectoryView } from "../lib/settings";
import {
  moveDirectoryPlace, readDirectoryPlaces, rememberDirectory, writeDirectoryPlaces, type DirectoryPlaces,
} from "../lib/directoryPlaces";

interface RemoteDirectoryProps {
  connectionId: string;
  sessionId: string | null;
  filter: DirectoryFilter;
  view: DirectoryView;
  onFilterChange: (filter: DirectoryFilter) => void;
  onNotify: (message: string, level?: ToastLevel) => void;
  documents: RefObject<Pick<TerminalApi, "openFile" | "tabs" | "dirtyFiles" | "renameFiles" | "removeFiles"> | null>;
  atTerminalPrompt: () => boolean;
  onOpenInTerminal: (path: string) => Promise<void> | null;
  onOpenInNewTerminal: (path: string) => boolean;
  onUploadTo: (path: string) => void;
  onDropFiles?: (path: string, files: string[]) => void;
  onDownload: (entry: FsEntry) => void;
  refreshDirectoryRef: RefObject<((path: string) => void) | null>;
  /** null 路径表示回到登录用户的主目录。 */
  navigateTo?: { path: string | null; nonce: number } | null;
}

export function RemoteDirectory({
  connectionId,
  sessionId,
  filter,
  view,
  onFilterChange,
  onNotify,
  documents,
  atTerminalPrompt,
  onOpenInTerminal,
  onOpenInNewTerminal,
  onUploadTo,
  onDropFiles,
  onDownload,
  refreshDirectoryRef,
  navigateTo,
}: RemoteDirectoryProps) {
  useLanguage();
  const [root, setRoot] = useState<DirListing | null>(null);
  const [children, setChildren] = useState<Record<string, FsEntry[]>>({});
  const childListings = useRef(children);
  useLayoutEffect(() => { childListings.current = children; }, [children]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [rootLoading, setRootLoading] = useState<"navigate" | "refresh" | null>(null);
  const rootRequest = useRef(0);
  const homePath = useRef<string | null>(null);
  const handledHomeRequest = useRef(0);
  const childRequests = useRef(new Map<string, Promise<string | undefined>>());
  const [rootError, setRootError] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const selectionAnchor = useRef<string | null>(null);
  const selectPath = useCallback((path: string | null) => {
    selectionAnchor.current = path;
    setSelectedPaths(path ? [path] : []);
  }, []);
  const [draftPath, setDraftPath] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FsEntry | null } | null>(null);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<RemoteDeleteTarget[]>([]);
  const [deleting, setDeleting] = useState(false);
  const deleteRun = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setDeleteTargets([]);
    setDeleting(false);
    return () => { deleteRun.current = null; };
  }, [sessionId]);
  const [properties, setProperties] = useState<PropertiesState | null>(null);
  const [chmod, setChmod] = useState<FsEntry | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [compare, setCompare] = useState<string[] | null>(null);
  const [searchRoot, setSearchRoot] = useState<string | null>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const [dropTarget, setDropTarget] = useState<{ path: string; row: boolean } | null>(null);
  const fileDrop = useRef({ path: root?.path, onDropFiles });
  fileDrop.current = { path: root?.path, onDropFiles };
  const rowNodes = useRef(new Map<string, HTMLDivElement>());
  const registerNode = useCallback((path: string, node: HTMLDivElement | null) => {
    if (node) rowNodes.current.set(path, node);
    else rowNodes.current.delete(path);
  }, []);
  const [treeReveal, setTreeReveal] = useState<{ path: string; align?: "start" } | null>(null);
  const [places, setPlaces] = useState(() => readDirectoryPlaces(connectionId));
  const placesRef = useRef(places);
  const currentPath = root?.path;
  const fileDropEnabled = (isTauri || isHarmony) && !!sessionId && !!onDropFiles && !!currentPath && !rootError && rootLoading !== "navigate";

  useEffect(() => {
    if (!isHarmony || !fileDropEnabled) return;
    let preparedPath: string | undefined;
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{
        type: string; x: number; y: number; paths?: string[]; error?: string;
      }>).detail;
      if (detail.error) { setDropTarget(null); onNotify(detail.error, "error"); return; }
      if (detail.type === "leave") { setDropTarget(null); return; }
      if (detail.type === "drop") {
        setDropTarget(null);
        if (preparedPath && detail.paths?.length) {
          setMenu(null);
          fileDrop.current.onDropFiles?.(preparedPath, detail.paths);
        }
        preparedPath = undefined;
        return;
      }
      const element = document.elementFromPoint(detail.x, detail.y);
      const list = treeScrollRef.current;
      const row = element?.closest<HTMLElement>(".tree-row");
      const path = list?.contains(element) ? (row ? row.dataset.uploadDir : fileDrop.current.path) : undefined;
      if (detail.type === "prepare") {
        preparedPath = path;
        setDropTarget(null);
        if (path) event.preventDefault();
        return;
      }
      setDropTarget(path ? { path, row: !!row } : null);
    };
    window.addEventListener("farink-file-drop", receive);
    return () => {
      window.removeEventListener("farink-file-drop", receive);
      setDropTarget(null);
    };
  }, [fileDropEnabled, sessionId, onNotify]);

  useEffect(() => {
    if (!isTauri || !fileDropEnabled) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    let draggingFiles = false;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!active) return;
      if (payload.type === "leave") {
        draggingFiles = false;
        setDropTarget(null);
        return;
      }
      if (payload.type === "enter") draggingFiles = payload.paths.length > 0;
      if (payload.type === "over" && !draggingFiles) return;
      const { x, y } = payload.position;
      // WKWebView reports AppKit points, while WebView2 reports device pixels.
      const scale = isMac ? 1 : window.devicePixelRatio || 1;
      const element = document.elementFromPoint(x / scale, y / scale);
      const list = treeScrollRef.current;
      const row = element?.closest<HTMLElement>(".tree-row");
      const path = list?.contains(element) ? (row ? row.dataset.uploadDir : fileDrop.current.path) : undefined;
      if (payload.type === "drop") {
        draggingFiles = false;
        setDropTarget(null);
        if (path && payload.paths.length) {
          setMenu(null);
          fileDrop.current.onDropFiles?.(path, payload.paths);
        }
      } else {
        const target = path && draggingFiles ? { path, row: !!row } : null;
        setDropTarget((current) => current?.path === target?.path && current?.row === target?.row ? current : target);
      }
    }).then((dispose) => {
      if (active) unlisten = dispose;
      else dispose();
    }).catch((error) => console.error(tr("监听文件拖拽失败"), error));
    return () => {
      active = false;
      unlisten?.();
      setDropTarget(null);
    };
  }, [fileDropEnabled]);
  const treePath = useMemo(() => {
    if (!currentPath) return [];
    if (!currentPath.startsWith("/")) return [directoryEntry(currentPath)];
    const path = [directoryEntry("/")];
    for (const part of currentPath.split("/").filter(Boolean)) {
      path.push(directoryEntry(joinRemotePath(path[path.length - 1].path, part)));
    }
    return path;
  }, [currentPath]);
  const visibleRootEntries = useMemo(
    () => root?.entries.filter((entry) => directoryNameVisible(entry.name, filter)) ?? [],
    [root, filter]
  );

  const updatePlaces = useCallback((change: (current: DirectoryPlaces) => DirectoryPlaces, reportError = false) => {
    const next = change(placesRef.current);
    if (next === placesRef.current) return;
    placesRef.current = next;
    setPlaces(next);
    try {
      writeDirectoryPlaces(connectionId, next);
    } catch {
      if (reportError) onNotify(tr("无法保存目录位置，下次打开时可能无法恢复。"), "warn");
    }
  }, [connectionId, onNotify]);

  const rememberVisit = useCallback((path: string) => {
    updatePlaces((current) => rememberDirectory(current, path));
  }, [updatePlaces]);

  const toggleFavorite = (path: string) => {
    updatePlaces((current) => ({
      ...current,
      favorites: current.favorites.includes(path)
        ? current.favorites.filter((favorite) => favorite !== path)
        : [...current.favorites, path],
    }), true);
  };

  const resetTree = useCallback(() => {
    childRequests.current.clear();
    setChildren({});
    setExpanded({});
    setBusy({});
    setErrors({});
    selectPath(null);
    setTreeReveal(null);
  }, [selectPath]);

  const showDirectory = useCallback((listing: DirListing) => {
    childRequests.current.delete(listing.path);
    setBusy((current) => ({ ...current, [listing.path]: false }));
    setErrors((current) => ({ ...current, [listing.path]: "" }));
    setChildren((current) => ({ ...current, [listing.path]: listing.entries }));
    setRoot(listing);
    setTreeReveal((current) => current?.path === listing.path ? current : null);
  }, []);

  const resetHomeTree = useCallback((path: string) => {
    // The current path and its ancestors open by default when there are no overrides.
    setExpanded({});
    setTreeReveal({ path, align: "start" });
  }, []);

  const loadRoot = useCallback(
    (path: string | null, { preserveTree = false, resetToHome = false, remember }: {
      preserveTree?: boolean;
      resetToHome?: boolean;
      remember?: boolean;
    } = {}) => {
      if (!sessionId) return;
      const request = ++rootRequest.current;
      setRootLoading(preserveTree ? "refresh" : "navigate");
      setRootError("");
      if (!preserveTree) selectPath(null);
      void invoke<DirListing>("list_remote_dir", { sessionId, path })
        .then((listing) => {
          if (request !== rootRequest.current) return;
          if (path === null) homePath.current = listing.path;
          showDirectory(listing);
          if (path !== null && (remember ?? !preserveTree)) {
            rememberVisit(listing.path);
            selectPath(null);
          }
          if (resetToHome) resetHomeTree(listing.path);
        })
        .catch((reason) => {
          if (request !== rootRequest.current) return;
          const message = errorMessage(reason);
          if (!preserveTree) setRootError(message);
          onNotify(tr("读取目录失败：{0}", message), "error");
        })
        .finally(() => {
          if (request === rootRequest.current) setRootLoading(null);
        });
    },
    [sessionId, onNotify, showDirectory, resetHomeTree, rememberVisit, selectPath]
  );

  /**
   * Jumps the tree to a typed path. When the exact path is missing, the
   * nearest existing ancestor is used instead.
   */
  const jumpToPath = async (raw: string, exact = false) => {
    if (!sessionId) return;
    const target = exact ? raw : raw.trim();
    if (!target) return;
    const request = ++rootRequest.current;
    setRootLoading("refresh");

    let candidate = target;
    let fallback = false;

    for (;;) {
      try {
        const listing = await invoke<DirListing>("list_remote_dir", {
          sessionId,
          path: candidate,
          resolvePath: true,
        });
        if (request !== rootRequest.current) return;
        showDirectory(listing);
        rememberVisit(listing.path);
        setRootError("");
        setRootLoading(null);
        selectPath(null);
        if (fallback) onNotify(tr("目录不存在，已跳转到最近的一级：{0}", listing.path), "warn");
        return;
      } catch (error) {
        if (request !== rootRequest.current) return;
        // Only a missing path may walk up; a dropped session has to surface as
        // itself instead of ending as "no such directory".
        if (!/no such file|not found|not a directory|不存在/i.test(describeError(error).detail)) {
          setRootLoading(null);
          onNotify(tr("读取目录失败：{0}", errorMessage(error)), "error");
          return;
        }
        if (!target.startsWith("/")) break;
        const parent = parentDir(candidate);
        if (!parent || parent === candidate) break;
        candidate = parent;
        fallback = true;
      }
    }

    setRootLoading(null);
    onNotify(tr("没有该目录"), "warn");
  };

  useEffect(() => {
    setSearchRoot(null);
    setMenu(null);
    setPrompt(null);
    setProperties(null);
    setChmod(null);
    homePath.current = null;
    resetTree();
    setRoot(null);
    if (!sessionId) {
      setRootLoading(null);
      setRootError("");
    } else {
      loadRoot(null);
    }
    return () => {
      rootRequest.current++;
      childRequests.current.clear();
    };
  }, [sessionId, loadRoot, resetTree]);

  const expandTreePath = useCallback(() => {
    setExpanded((current) => ({
      ...current,
      ...Object.fromEntries(treePath.map((entry) => [entry.path, true])),
    }));
  }, [treePath]);

  const navigateNonce = navigateTo?.nonce ?? 0;
  const navigatePath = navigateTo?.path;
  useEffect(() => {
    if (!sessionId || !navigateNonce || navigatePath == null) return;
    void jumpToPath(navigatePath);
  }, [navigateNonce, sessionId]);

  useEffect(() => {
    if (!sessionId || !navigateNonce || navigatePath !== null) return;
    if (handledHomeRequest.current === navigateNonce) return;
    const home = homePath.current;
    // A new tab can finish opening before the initial home listing arrives.
    if (!home && !currentPath && !rootError) return;
    handledHomeRequest.current = navigateNonce;
    const resetToHome = view === "tree";
    if (!home || currentPath !== home) {
      loadRoot(home, { resetToHome, remember: false });
      return;
    }
    rootRequest.current++;
    setRootLoading(null);
    setRootError("");
    selectPath(null);
    if (resetToHome) resetHomeTree(home);
  }, [navigateNonce, navigatePath, sessionId, currentPath, rootError, view, loadRoot, resetHomeTree, selectPath]);

  const loadChildren = useCallback(
    (dir: string, { reusePending = false, reportError = false } = {}) => {
      const pending = childRequests.current.get(dir);
      if (reusePending && pending) return pending;
      if (!sessionId) return Promise.resolve(undefined);
      setBusy((current) => ({ ...current, [dir]: true }));
      setErrors((current) => ({ ...current, [dir]: "" }));
      const request: Promise<string | undefined> = invoke<DirListing>("list_remote_dir", { sessionId, path: dir }).then((listing) => {
        if (childRequests.current.get(dir) === request) {
          setChildren((current) => ({ ...current, [dir]: listing.entries }));
          setRoot((current) => current?.path === dir ? { ...current, entries: listing.entries } : current);
          return listing.path;
        }
      }).catch((reason) => {
        if (childRequests.current.get(dir) === request) {
          const message = errorMessage(reason);
          setErrors((current) => ({ ...current, [dir]: message }));
          if (reportError) onNotify(tr("刷新目录失败：{0}", message), "error");
        }
        return undefined;
      }).finally(() => {
        if (childRequests.current.get(dir) === request) {
          childRequests.current.delete(dir);
          setBusy((current) => ({ ...current, [dir]: false }));
        }
      });
      childRequests.current.set(dir, request);
      return request;
    },
    [sessionId, onNotify]
  );

  useEffect(() => {
    if (view !== "tree" || !sessionId || !currentPath) return;
    expandTreePath();
    let cancelled = false;
    // Retain sibling listings when navigating within the same branch. A new
    // child may have appeared since the parent was last listed.
    const missing = treePath.slice(0, -1).filter((entry, index) =>
      !childListings.current[entry.path]?.some((child) => child.path === treePath[index + 1].path)
    );
    void Promise.all(missing.map((entry) => loadChildren(entry.path, { reusePending: true }))).then(() => {
      if (cancelled) return;
      setTreeReveal((current) => ({
        path: currentPath,
        align: current?.path === currentPath ? current.align : undefined,
      }));
    });
    return () => { cancelled = true; };
  }, [view, sessionId, currentPath, treePath, loadChildren, expandTreePath]);

  const navigating = rootLoading === "navigate";
  const reloadDir = (dir: string | null) => {
    if (!dir || (dir === currentPath && rootError)) loadRoot(dir, { preserveTree: root !== null });
    else void loadChildren(dir, { reportError: true });
  };

  useLayoutEffect(() => {
    refreshDirectoryRef.current = (path) => {
      if (path === currentPath || children[path] || expanded[path]) {
        void loadChildren(path);
      }
    };
    return () => { refreshDirectoryRef.current = null; };
  }, [refreshDirectoryRef, currentPath, children, expanded, loadChildren]);

  const clearSubtree = (path: string) => {
    const stale = (key: string) => key === path || key.startsWith(`${path}/`);
    for (const key of childRequests.current.keys()) {
      if (stale(key)) childRequests.current.delete(key);
    }
    setChildren((current) =>
      Object.fromEntries(Object.entries(current).filter(([key]) => !stale(key)))
    );
    setExpanded((current) =>
      Object.fromEntries(Object.entries(current).filter(([key]) => !stale(key)))
    );
    setBusy((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !stale(key))));
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !stale(key))));
  };

  const openProperties = (entry: FsEntry) => {
    if (!sessionId) return;
    setProperties({ entry, loading: true, error: "", data: null });
    void invoke<RemoteProperties>("remote_properties", { sessionId, path: entry.path })
      .then((data) =>
        setProperties((current) =>
          current?.entry.path === entry.path
            ? { ...current, loading: false, data, error: "" }
            : current
        )
      )
      .catch((error) => {
        const message = errorMessage(error);
        onNotify(tr("读取属性失败：{0}", message), "error");
        setProperties((current) =>
          current?.entry.path === entry.path ? { ...current, loading: false, error: message } : current
        );
      });
  };

  const copyPath = (path: string) => {
    void writeText(path)
      .then(() => onNotify(tr("已复制路径"), "success"))
      .catch(() => onNotify(path));
  };

  const openInTerminal = (path: string) => {
    const writing = onOpenInTerminal(path);
    if (!writing) {
      onNotify(tr("当前终端无法切换目录，可选择「在新终端打开」"), "warn");
      return;
    }
    void writing.catch((error) => onNotify(tr("切换目录失败：{0}", errorMessage(error)), "error"));
  };

  const openInNewTerminal = (path: string) => {
    if (onOpenInNewTerminal(path)) rememberVisit(path);
    else onNotify(tr("终端尚未就绪"), "warn");
  };

  const openHit = (hit: SearchHit) => {
    setSearchRoot(null);
    if (hit.kind === "dir") {
      loadRoot(hit.path);
      return;
    }
    const name = hit.path.split("/").pop() ?? hit.path;
    const entry: FsEntry = {
      name,
      path: hit.path,
      kind: "file",
      size: 0,
      modified: null,
    };
    documents.current?.openFile(entry);
  };

  const openEntry = (entry: FsEntry) => {
    if (entry.kind === "special") return;
    if (entry.kind === "dir" && view === "level") {
      loadRoot(entry.path);
      return;
    }
    selectPath(entry.path);
    if (entry.kind !== "dir") {
      documents.current?.openFile(entry);
      return;
    }
    const open = expanded[entry.path] ?? treePath.some((item) => item.path === entry.path);
    setExpanded((current) => ({ ...current, [entry.path]: !open }));
    if (open) return;
    void loadChildren(entry.path, { reusePending: true }).then((path) => { if (path) rememberVisit(path); });
  };

  const requestDelete = (items: FsEntry[]) => {
    if (!sessionId || deleteRun.current) return;
    const deletable = items.filter(({ path }) => parentDir(path) !== null);
    const folders = new Set(deletable.filter(({ kind }) => kind === "dir").map(({ path }) => path));
    const targets = deletable.filter(({ path }) => {
      for (let parent = parentDir(path); parent; parent = parentDir(parent)) {
        if (folders.has(parent)) return false;
      }
      return true;
    });
    if (targets.length) setDeleteTargets(targets.map((entry) => ({ entry })));
  };

  const deleteSelected = async () => {
    if (!sessionId || !deleteTargets.length || deleteRun.current) return;
    const run = Symbol();
    const initialRootRequest = rootRequest.current;
    deleteRun.current = run;
    setDeleting(true);
    const removed: string[] = [];
    const failed: RemoteDeleteTarget[] = [];
    const refresh = new Set<string>();

    for (const { entry } of deleteTargets) {
      if (deleteRun.current !== run) return;
      const dirty = documents.current?.dirtyFiles().find((path) => withinPath(path, entry.path));
      if (dirty) {
        failed.push({ entry, error: tr("「{0}」还有草稿，请先保存或放弃修改。", dirty) });
        continue;
      }
      const parent = parentDir(entry.path);
      if (parent) refresh.add(parent);
      try {
        await invoke("delete_remote", { sessionId, path: entry.path });
        removed.push(entry.path);
      } catch (error) {
        failed.push({ entry, error: errorMessage(error) });
        // A recursive delete can fail after removing part of the directory.
        if (entry.kind === "dir") {
          for (const path of Object.keys(childListings.current)) {
            if (withinPath(path, entry.path)) refresh.add(path);
          }
        }
      }
    }
    if (deleteRun.current !== run) return;
    deleteRun.current = null;
    setDeleting(false);
    setDeleteTargets(failed);
    for (const path of removed) {
      documents.current?.removeFiles(path);
      clearSubtree(path);
    }
    if (removed.length) {
      updatePlaces((current) => removed.reduce((places, path) => moveDirectoryPlace(places, path), current));
      setSelectedPaths((current) => current.filter((path) => !removed.some((target) => withinPath(path, target))));
      onNotify(tr("已删除 {0} 项", removed.length), "success");
    }
    const removedRoot = rootRequest.current === initialRootRequest && currentPath
      ? removed.find((path) => withinPath(currentPath, path))
      : undefined;
    const nextRoot = removedRoot ? parentDir(removedRoot) : null;
    if (nextRoot) loadRoot(nextRoot);
    for (const path of refresh) {
      if (path !== nextRoot) void loadChildren(path);
    }
  };

  const submitPrompt = (value: string) => {
    if (!prompt) return;
    const state = prompt;
    setPrompt(null);
    const currentWithinTarget = root?.path === state.target || root?.path.startsWith(state.target + "/");

    const name = value.trim();
    if (!name || name.includes("/")) {
      onNotify(tr("名称不能为空，且不能包含 /"), "warn");
      return;
    }

    if (state.mode === "mkdir") {
      const target = joinRemotePath(state.target, name);
      void invoke("create_remote_dir", { sessionId, path: target })
        .then(() => {
          onNotify(tr("已创建 {0}", name), "success");
          setExpanded((current) => ({ ...current, [state.target]: true }));
          reloadDir(state.target);
        })
        .catch((error) => onNotify(tr("创建失败：{0}", errorMessage(error)), "error"));
      return;
    }

    const parent = parentDir(state.target) ?? state.target;
    const target = joinRemotePath(parent, name);
    if (target === state.target) return;
    if (documents.current?.tabs().some(({ path }) => path === target || path?.startsWith(target + "/"))) {
      onNotify(tr("目标路径已有打开的文件，请先关闭对应标签。"), "warn");
      return;
    }
    void invoke("rename_remote", { sessionId, path: state.target, newPath: target })
      .then(() => {
        documents.current?.renameFiles(state.target, target);
        clearSubtree(state.target);
        updatePlaces((current) => moveDirectoryPlace(current, state.target, target));
        onNotify(tr("已重命名"), "success");
        if (currentWithinTarget && root) loadRoot(target + root.path.slice(state.target.length));
        else reloadDir(parent);
      })
      .catch((error) => onNotify(tr("重命名失败：{0}", errorMessage(error)), "error"));
  };

  const rows = useMemo(() => {
    const output: {
      key: string;
      depth: number;
      entry?: FsEntry;
      note?: string;
      noteKind?: "loading" | "error";
    }[] = [];
    const route = new Map(treePath.map((entry, index) => [entry.path, treePath[index + 1]]));

    const walk = (entries: FsEntry[], depth: number) => {
      for (const entry of entries) {
        output.push({ key: entry.path, depth, entry });
        if (view === "level" || entry.kind !== "dir" || !(expanded[entry.path] ?? route.has(entry.path))) continue;
        const loaded = children[entry.path];
        const error = errors[entry.path];
        if (error || !loaded) {
          output.push({
            key: `${entry.path}::status`,
            depth: depth + 1,
            note: error || tr("加载中…"),
            noteKind: error ? "error" : "loading",
          });
        }

        const next = route.get(entry.path);
        const visible = (loaded ?? [])
          .filter((child) => child.path === next?.path || directoryNameVisible(child.name, filter))
          .map<FsEntry>((child) => child.path === next?.path && child.kind !== "dir" ? { ...child, kind: "dir" } : child);
        // A directory can be reachable even when a parent cannot be listed.
        if (next && !visible.some((child) => child.path === next.path)) visible.push(next);
        if (visible.length) {
          walk(visible, depth + 1);
        } else if (loaded && !error) {
          output.push({
            key: `${entry.path}::empty`,
            depth: depth + 1,
            note: loaded.length ? tr("项目已被过滤") : tr("空目录"),
          });
        }
      }
    };

    if (view === "level") walk(visibleRootEntries, 0);
    else if (treePath[0]) walk([treePath[0]], 0);
    return output;
  }, [treePath, visibleRootEntries, children, expanded, errors, filter, view]);

  const entryActions = (entry: FsEntry): MenuAction[] => {
    const actions: MenuAction[] = [];
    if (entry.kind === "dir") {
      actions.push({
        label: tr("新建文件夹"),
        icon: "folder",
        onSelect: () =>
          setPrompt({
            mode: "mkdir",
            target: entry.path,
            title: tr("新建文件夹"),
            label: tr("在 {0} 中创建", entry.path),
            value: "",
          }),
      });
      actions.push(currentTerminalAction(entry.path));
      actions.push({
        label: tr("在新终端打开"),
        icon: "plus",
        disabled: !sessionId,
        onSelect: () => openInNewTerminal(entry.path),
      });
      actions.push({
        label: places.favorites.includes(entry.path) ? tr("取消收藏目录") : tr("收藏目录"),
        icon: "star",
        onSelect: () => toggleFavorite(entry.path),
      });
    } else if (entry.kind !== "special") {
      actions.push({ label: tr("打开文件"), icon: "file", onSelect: () => documents.current?.openFile(entry) });
      actions.push({ label: tr("编辑文件"), icon: "edit", onSelect: () => documents.current?.openFile(entry, true) });
    }
    if (entry.kind === "dir") actions.push({
      label: tr("上传到此目录"),
      icon: "upload",
      disabled: !sessionId,
      onSelect: () => onUploadTo(entry.path),
    });
    actions.push({
      label: tr("下载"),
      icon: "download",
      disabled: !sessionId || entry.kind === "special",
      onSelect: () => onDownload(entry),
    });
    actions.push({
      label: tr("重命名"),
      icon: "edit",
      onSelect: () =>
        setPrompt({
          mode: "rename",
          target: entry.path,
          title: tr("重命名"),
          label: tr("新名称"),
          value: entry.name,
        }),
    });
    actions.push({ label: tr("复制路径"), icon: "copy", onSelect: () => copyPath(entry.path) });
    actions.push({ label: tr("属性"), icon: "info", onSelect: () => openProperties(entry) });
    actions.push({
      label: tr("其他"),
      icon: "more",
      danger: true,
      children: [
        { label: tr("修改权限"), icon: "lock", danger: true, onSelect: () => setChmod(entry) },
        {
          label: entry.kind === "dir" ? tr("删除目录") : tr("删除文件"),
          icon: "trash",
          danger: true,
          onSelect: () => requestDelete([entry]),
        },
      ],
    });
    return actions;
  };

  function currentTerminalAction(path: string): MenuAction {
    const available = atTerminalPrompt() && !/[\x00-\x1f\x7f]/.test(path);
    return {
      label: available ? tr("在当前终端打开") : tr("在当前终端打开（暂不可用）"),
      icon: "terminal",
      disabled: !available,
      onSelect: () => openInTerminal(path),
    };
  }

  const menuDirectory = menu?.entry?.path ?? root?.path;
  const menuParent = menuDirectory === root?.path ? root?.parent : menuDirectory && parentDir(menuDirectory);
  const rootActions: MenuAction[] = [
    {
      label: tr("返回上一级"),
      icon: "arrowLeft",
      disabled: !menuParent,
      onSelect: () => menuParent && loadRoot(menuParent),
    },
    {
      label: tr("新建文件夹"),
      icon: "folder",
      disabled: !menuDirectory,
      onSelect: () =>
        menuDirectory &&
        setPrompt({
          mode: "mkdir",
          target: menuDirectory,
          title: tr("新建文件夹"),
          label: tr("在 {0} 中创建", menuDirectory),
          value: "",
        }),
    },
    {
      label: tr("复制路径"),
      icon: "copy",
      disabled: !menuDirectory,
      onSelect: () => menuDirectory && copyPath(menuDirectory),
    },
    ...(menu && menuDirectory ? [
      {
        label: tr("上传到此目录"),
        icon: "upload",
        disabled: !sessionId,
        onSelect: () => onUploadTo(menuDirectory),
      },
      ...(menu?.entry?.kind === "dir" && menuDirectory !== "/" ? [{
        label: tr("下载"),
        icon: "download" as const,
        disabled: !sessionId,
        onSelect: () => { if (menu?.entry) onDownload(menu.entry); },
      }] : []),
      currentTerminalAction(menuDirectory),
      {
        label: tr("在新终端打开"),
        icon: "plus",
        disabled: !sessionId,
        onSelect: () => openInNewTerminal(menuDirectory),
      },
      {
        label: places.favorites.includes(menuDirectory) ? tr("取消收藏目录") : tr("收藏目录"),
        icon: "star",
        onSelect: () => toggleFavorite(menuDirectory),
      },
    ] satisfies MenuAction[] : []),
    {
      label: filter.enabled ? tr("显示全部项目") : tr("启用目录过滤"),
      icon: filter.enabled ? "eye" : "eyeOff",
      onSelect: () => onFilterChange({ ...filter, enabled: !filter.enabled }),
    },
  ];

  const entries = useMemo(() => rows.flatMap((row) => row.entry ? [row.entry] : []), [rows]);
  const entriesByPath = useMemo(() => new Map(entries.map((entry) => [entry.path, entry])), [entries]);
  const entryIndex = useMemo(() => {
    const index = new Map<string, number>();
    entries.forEach((entry, position) => { if (!index.has(entry.path)) index.set(entry.path, position); });
    return index;
  }, [entries]);
  const tabbablePath = entriesByPath.has(focusedPath ?? "") ? focusedPath
    : entriesByPath.has(currentPath ?? "") ? currentPath : entries[0]?.path;
  const { visible: visibleRows, trailing, focusEntry, measure } = useDirectoryWindow(
    rows, treeScrollRef, rowNodes, tabbablePath,
    view === "tree" && !navigating && treeReveal?.path === currentPath ? treeReveal : null,
    view === "level" ? currentPath : undefined,
  );
  const selectedEntries = useMemo(() => selectedPaths.flatMap((path) => {
    const entry = entriesByPath.get(path);
    return entry ? [entry] : [];
  }), [entriesByPath, selectedPaths]);
  const selectedSet = useMemo(
    () => new Set(selectedEntries.map(({ path }) => path)),
    [selectedEntries],
  );
  const selectedEntry = selectedEntries.at(-1);
  const multiSelected = selectedEntries.length > 1;
  const activeBranch = selectedEntry?.path ?? currentPath;
  const branchGuides = useMemo(() => {
    if (view !== "tree" || !activeBranch) return [];
    return rows.flatMap(({ entry, depth }) =>
      entry?.kind === "dir" && entry.path !== "/" && withinPath(activeBranch, entry.path)
        ? [{ prefix: `${entry.path}/`, depth }]
        : []);
  }, [activeBranch, rows, view]);
  useLayoutEffect(() => {
    if (selectionAnchor.current && !entriesByPath.has(selectionAnchor.current)) selectionAnchor.current = null;
    setSelectedPaths((paths) => paths.every((path) => entriesByPath.has(path))
      ? paths
      : paths.filter((path) => entriesByPath.has(path)));
  }, [entriesByPath]);

  const selectEntry = (entry: FsEntry, event: SelectionModifiers) => {
    const { path } = entry;
    const additive = event.ctrlKey || event.metaKey;
    if (event.shiftKey) {
      const anchor = selectionAnchor.current ?? selectedEntry?.path;
      const start = anchor === undefined ? -1 : entryIndex.get(anchor) ?? -1;
      const end = entryIndex.get(path) ?? -1;
      if (start !== -1 && end !== -1) {
        const range = entries.slice(Math.min(start, end), Math.max(start, end) + 1)
          .map((item) => item.path).filter((item) => item !== "/" && item !== path);
        if (path !== "/") range.push(path);
        setSelectedPaths((current) => additive ? [...new Set([...current, ...range])] : range);
        return;
      }
      selectPath(path);
    } else if (additive) {
      if (path === "/") return;
      selectionAnchor.current = path;
      setSelectedPaths((current) => {
        const remaining = current.filter((item) => item !== "/" && item !== path);
        return current.includes(path) ? remaining : [...remaining, path];
      });
    } else if (entry.kind === "dir") {
      openEntry(entry);
    } else {
      selectPath(path);
    }
  };

  // Memoized rows need handlers that keep their identity, so they read the
  // current implementations through a ref instead of closing over them.
  const rowActions = useRef({ openEntry, selectEntry, selectPath, selectedSet, setMenu });
  rowActions.current = { openEntry, selectEntry, selectPath, selectedSet, setMenu };
  const onRowFocus = useCallback((entry: FsEntry) => setFocusedPath(entry.path), []);
  const onRowSelect = useCallback(
    (entry: FsEntry, event: SelectionModifiers) => rowActions.current.selectEntry(entry, event),
    [],
  );
  const onRowOpen = useCallback((entry: FsEntry) => rowActions.current.openEntry(entry), []);
  const onRowContextMenu = useCallback((
    entry: FsEntry,
    event: { preventDefault: () => void; stopPropagation: () => void },
    x: number,
    y: number,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (!rowActions.current.selectedSet.has(entry.path)) rowActions.current.selectPath(entry.path);
    rowActions.current.setMenu({ x, y, entry });
  }, []);

  const directory = (selectedEntry?.kind === "dir" ? selectedEntry.path
    : selectedEntry && parentDir(selectedEntry.path)) ?? currentPath ?? null;
  const parent = directory === currentPath ? root?.parent : directory && parentDir(directory);
  const displayedPath = draftPath ?? directory ?? "";
  const multiActions: MenuAction[] = [
    ...(selectedEntries.length === 2 && selectedEntries.every(item => item.kind === "file") ? [{
      label: tr("对比文件"), icon: "file", onSelect: () => setCompare(selectedEntries.map(entry => entry.path)),
    }] satisfies MenuAction[] : []),
    {
      label: tr("复制所选路径"),
      icon: "copy",
      onSelect: () => copyPath(selectedEntries.map(({ path }) => path).join("\n")),
    },
    {
      label: tr("其他"),
      icon: "more",
      danger: true,
      children: [{
        label: tr("删除所选 {0} 项", selectedEntries.length),
        icon: "trash",
        danger: true,
        onSelect: () => requestDelete(selectedEntries),
      }],
    },
  ];

  return (
    <aside className="tree-panel">
      <div className="panel-head">
        <span>{tr("目录")}</span>
        <div className="tree-tools">
          <button
            className="icon-btn small"
            type="button"
            aria-label={tr("新建文件夹")}
            title={tr("新建文件夹")}
            disabled={!sessionId || !directory || navigating || !!rootError}
            onClick={() =>
              directory &&
              setPrompt({
                mode: "mkdir",
                target: directory,
                title: tr("新建文件夹"),
                label: tr("在 {0} 中创建", directory),
                value: "",
              })
            }
          >
            <Icon name="plus" size={13} />
          </button>
          <button
            className="icon-btn small"
            type="button"
            aria-label={tr("返回上一级")}
            title={tr("返回上一级")}
            disabled={!parent || navigating}
            onClick={() => parent && loadRoot(parent)}
          >
            <Icon name="arrowLeft" size={13} />
          </button>
          <button
            className="icon-btn small"
            type="button"
            aria-label={tr("刷新目录")}
            title={tr("刷新目录")}
            disabled={!sessionId || rootLoading !== null || !!(directory && busy[directory])}
            onClick={() => reloadDir(directory)}
          >
            <Icon name="refresh" size={13} />
          </button>
          <button
            className={`icon-btn small ${searchRoot ? "is-on" : ""}`}
            type="button"
            aria-label={tr("远程搜索")}
            aria-haspopup="dialog"
            title={tr("搜索文件名")}
            disabled={!sessionId || !directory || navigating || !!rootError}
            onClick={() => setSearchRoot(directory)}
          >
            <Icon name="search" size={13} />
          </button>
        </div>
      </div>

      <div className="tree-path">
        <input
          type="text"
          value={displayedPath}
          disabled={!sessionId}
          spellCheck={false}
          autoComplete="off"
          aria-label={tr("跳转到目录")}
          title={directory ?? ""}
          placeholder={
            !sessionId ? tr("等待连接") : rootLoading ? tr("加载中…") : tr("输入目录后回车跳转")
          }
          onChange={(event) => setDraftPath(event.target.value)}
          onFocus={() => setDraftPath(directory ?? "")}
          onBlur={() => setDraftPath(null)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              const value = displayedPath;
              setDraftPath(null);
              event.currentTarget.blur();
              void jumpToPath(value);
            } else if (event.key === "Escape") {
              setDraftPath(null);
              event.currentTarget.blur();
            }
          }}
        />
        <DirectoryPlacesControl
          places={places}
          currentPath={directory ?? ""}
          connected={!!sessionId}
          onToggleFavorite={toggleFavorite}
          onNavigate={(path) => {
            if (path === currentPath) {
              rootRequest.current++;
              setRootLoading(null);
              setRootError("");
              selectPath(null);
              setTreeReveal({ path });
              rememberVisit(path);
            } else {
              loadRoot(path, { preserveTree: true, remember: true });
            }
          }}
          onClearRecent={() => updatePlaces((current) => ({ ...current, recent: [] }), true)}
        />
        <button
          className={`icon-btn small tree-filter-button${filter.enabled && filter.prefixes.length ? " is-on" : ""}`}
          type="button"
          aria-label={tr("目录过滤")}
          aria-haspopup="dialog"
          title={tr("目录过滤")}
          onClick={() => setFilterOpen(true)}
        >
          <Icon name="filter" size={14} />
        </button>
      </div>

      {sessionId && directory?.startsWith("/") && directory !== "/" &&
        <DirectoryBreadcrumbs path={directory} navigate={(path) => void jumpToPath(path, true)} />}
      <div
        ref={treeScrollRef}
        onScroll={measure}
        className={`tree-scroll${dropTarget && !dropTarget.row ? " is-upload-target" : ""}`}
        role={view === "tree" ? "tree" : "group"}
        aria-label={tr("远程目录")}
        aria-multiselectable={view === "tree" ? true : undefined}
        onClick={() => selectPath(null)}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          const row = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-directory-entry]") : null;
          const path = row?.dataset.directoryEntry;
          const index = path === undefined ? -1 : entryIndex.get(path) ?? -1;
          if (index >= 0 && ["ArrowUp", "ArrowDown", "Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) {
            const entry = entries[index];
            const next = event.key === "Home" ? entries[0] : event.key === "End" ? entries.at(-1)
              : event.key === "ArrowUp" ? entries[index - 1] : event.key === "ArrowDown" ? entries[index + 1]
              : view !== "tree" ? undefined : event.key === "ArrowLeft" ? entriesByPath.get(parentDir(entry.path) ?? "")
              : parentDir(entries[index + 1]?.path ?? "") === entry.path ? entries[index + 1] : undefined;
            if (next && next !== entry) {
              if (event.shiftKey) {
                selectionAnchor.current ??= entry.path;
                selectEntry(next, event);
              } else if (!event.ctrlKey && !event.metaKey) selectPath(next.path);
              focusEntry(next.path);
            }
            event.preventDefault();
            return;
          }
          if (event.repeat) return;
          if (event.key === "Escape" && selectedEntries.length) {
            event.preventDefault();
            selectPath(null);
          } else if (event.key === "Delete" && !event.ctrlKey && !event.metaKey && !event.altKey
              && (multiSelected || (selectedEntry && selectedEntry.path !== currentPath && parentDir(selectedEntry.path)))) {
            event.preventDefault();
            requestDelete(selectedEntries);
          }
        }}
        onContextMenu={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          selectPath(null);
          setMenu({ x: event.clientX, y: event.clientY, entry: null });
        }}
      >
        {!sessionId && (
          <div className="tree-empty">
            <Icon name="folder" size={18} />
            <b>{tr("等待连接")}</b>
            <span>{tr("连接成功后会加载远程目录。")}</span>
          </div>
        )}

        {sessionId && navigating && <div className="tree-empty">{tr("正在读取目录…")}</div>}

        {sessionId && !rootLoading && rootError && (
          <div className="tree-empty">{tr("无法读取目录")}</div>
        )}

        {sessionId &&
          !navigating &&
          !rootError &&
          visibleRows.map(({ row, gap }) => (
            <Fragment key={row.key}>
              {gap > 0 && <div aria-hidden="true" style={{ height: gap }} />}
              {row.entry ? (
              <MemoTreeRow
                key={row.key}
                entry={row.entry}
                depth={row.depth}
                tree={view === "tree"}
                root={view === "tree" && row.depth === 0}
                tabbable={row.entry.path === tabbablePath}
                onFocus={onRowFocus}
                onNode={registerNode}
                selected={selectedSet.has(row.entry.path)}
                current={!selectedEntries.length && currentPath === row.entry.path}
                dropTarget={dropTarget?.row === true && dropTarget.path === row.entry.path}
                expanded={expanded[row.entry.path] ?? treePath.some((entry) => entry.path === row.entry!.path)}
                guides={branchGuides}
                onSelect={onRowSelect}
                onOpen={onRowOpen}
                onContextMenu={onRowContextMenu}
              />
            ) : (
              <div
                key={row.key}
                className={`tree-note ${row.noteKind === "error" ? "is-error" : ""}`}
                style={{ paddingLeft: 30 + row.depth * 14 }}
              >
                {row.note}
              </div>
            )}
            </Fragment>
          ))}
        {sessionId && !navigating && !rootError && trailing > 0 && <div aria-hidden="true" style={{ height: trailing }} />}

        {sessionId && view === "level" && !navigating && !rootError && root && visibleRootEntries.length === 0 && (
          <div className="tree-empty">{root.entries.length ? tr("项目已被过滤") : tr("目录为空")}</div>
        )}
      </div>
      {dropTarget && (
        <div className="tree-drop-hint" aria-hidden="true">
          <Icon name="upload" size={14} />
          <span>{tr("上传到")} {dropTarget.path}</span>
        </div>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          focusOnOpen
          actions={menu.entry && multiSelected && selectedSet.has(menu.entry.path)
            ? multiActions
            : menu.entry && menu.entry.path !== currentPath && menu.entry.path !== treePath[0]?.path
              ? entryActions(menu.entry)
              : rootActions}
          onClose={() => setMenu(null)}
          onReturnFocus={() => { if (menu.entry) focusEntry(menu.entry.path); }}
        />
      )}

      {prompt && (
        <PromptDialog
          state={prompt}
          onCancel={() => setPrompt(null)}
          onSubmit={submitPrompt}
        />
      )}

      {deleteTargets.length > 0 && (
        <DeleteRemoteDialog
          targets={deleteTargets}
          busy={deleting}
          onCancel={() => setDeleteTargets([])}
          onDelete={() => void deleteSelected()}
        />
      )}

      {chmod && sessionId && (
        <ChmodDialog
          key={sessionId + ":" + chmod.path}
          sessionId={sessionId}
          entry={chmod}
          onClose={() => setChmod(null)}
          onApplied={() => {
            setChmod((current) => current === chmod ? null : current);
            onNotify(tr("权限已更新"), "success");
          }}
        />
      )}

      {filterOpen && (
        <DirectoryFilterDialog
          filter={filter}
          onClose={() => setFilterOpen(false)}
          onApply={(next) => {
            onFilterChange(next);
            setFilterOpen(false);
          }}
        />
      )}

      {compare && sessionId && <FileComparison key={sessionId} sessionId={sessionId} paths={compare} close={() => setCompare(null)} />}
      {searchRoot && sessionId && (
        <DirectorySearchDialog
          key={sessionId + ":" + searchRoot}
          sessionId={sessionId}
          root={searchRoot}
          filter={filter}
          onOpen={openHit}
          onClose={() => setSearchRoot(null)}
        />
      )}

      {properties && (
        <PropertiesDialog
          sessionId={sessionId}
          state={properties}
          onClose={() => setProperties(null)}
        />
      )}
    </aside>
  );
}

function joinRemotePath(parent: string, name: string) {
  return parent.endsWith("/") ? parent + name : parent + "/" + name;
}

function DirectoryBreadcrumbs({ path, navigate }: { path: string; navigate: (path: string) => void }) {
  const parts = path.split("/").filter(Boolean);
  return <nav className="tree-crumbs" aria-label={tr("上级目录")}>
    <button onClick={() => navigate("/")} title={tr("根目录")}>/</button>
    {parts.length > 4 && <span>…</span>}
    {parts.slice(-4).map((part, i, tail) => {
      const current = i === tail.length - 1;
      const target = "/" + parts.slice(0, parts.length - tail.length + i + 1).join("/");
      return <button key={target} title={target} aria-current={current ? "page" : undefined}
        disabled={current} onClick={() => navigate(target)}>
        <Icon name="chevronRight" size={11} /><span>{part}</span>
      </button>;
    })}
  </nav>;
}

function withinPath(path: string, target: string) {
  return path === target || path.startsWith(target + "/");
}

/** `/a/b/c` → `/a/b`; `/a` → `/`; `/` → null. */
function parentDir(path: string): string | null {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return null;
  const index = trimmed.lastIndexOf("/");
  if (index < 0) return null;
  return index === 0 ? "/" : trimmed.slice(0, index);
}

function directoryEntry(path: string): FsEntry {
  const name = path.replace(/\/+$/, "").split("/").pop() || "/";
  return { name, path, kind: "dir", size: 0, modified: null };
}

type SelectionModifiers = Pick<ReactMouseEvent, "shiftKey" | "ctrlKey" | "metaKey">;

interface TreeRowProps {
  entry: FsEntry;
  depth: number;
  tree: boolean;
  root: boolean;
  tabbable: boolean;
  onFocus: (entry: FsEntry) => void;
  onNode: (path: string, node: HTMLDivElement | null) => void;
  selected: boolean;
  current: boolean;
  dropTarget: boolean;
  expanded: boolean;
  guides: { prefix: string; depth: number }[];
  onSelect: (entry: FsEntry, event: SelectionModifiers) => void;
  onOpen: (entry: FsEntry) => void;
  onContextMenu: (
    entry: FsEntry,
    event: { preventDefault: () => void; stopPropagation: () => void },
    x: number,
    y: number,
  ) => void;
}

function TreeRow({
  entry,
  depth,
  tree,
  root,
  tabbable,
  onFocus,
  onNode,
  selected,
  current,
  dropTarget,
  expanded,
  guides,
  onSelect,
  onOpen,
  onContextMenu,
}: TreeRowProps) {
  // A stable ref callback keeps React from detaching and reattaching every row
  // on each render, which would undo the registry the arrow keys rely on.
  const attach = useCallback((node: HTMLDivElement | null) => onNode(entry.path, node), [entry.path, onNode]);
  const branches = useMemo(
    () => guides.filter(({ prefix }) => entry.path.startsWith(prefix)),
    [entry.path, guides],
  );
  return (
    <div
      ref={attach}
      className={`tree-row${root ? " is-root" : ""}${selected || current ? " is-selected" : ""}${dropTarget ? " is-upload-target" : ""}`}
      data-upload-dir={entry.kind === "dir" ? entry.path : undefined}
      draggable
      onDragStart={event=>{
        event.dataTransfer.effectAllowed="copy";
        event.dataTransfer.setData("application/x-farink-path",entry.path);
        event.dataTransfer.setData("text/plain",entry.path);
      }}
      data-directory-entry={entry.path}
      role={tree ? "treeitem" : "button"}
      aria-selected={tree ? selected : undefined}
      aria-level={tree ? depth + 1 : undefined}
      aria-pressed={!tree ? selected : undefined}
      aria-current={current ? "location" : undefined}
      aria-expanded={tree && entry.kind === "dir" ? expanded : undefined}
      tabIndex={tabbable ? 0 : -1}
      onFocus={() => onFocus(entry)}
      style={{ paddingLeft: 6 + depth * 14 }}
      onMouseEnter={({ currentTarget: row }) => {
        const name = row.querySelector<HTMLElement>(".tree-name");
        if (name && name.scrollWidth > name.clientWidth) row.title = entry.name;
      }}
      onMouseLeave={({ currentTarget: row }) => row.removeAttribute("title")}
      onClick={(event) => { event.stopPropagation(); onSelect(entry, event); }}
      onDoubleClick={(event) => {
        if (entry.kind !== "dir" && !event.shiftKey && !event.ctrlKey && !event.metaKey) onOpen(entry);
      }}
      onContextMenu={(event) => onContextMenu(entry, event, event.clientX, event.clientY)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          const rect = event.currentTarget.getBoundingClientRect();
          onContextMenu(entry, event, rect.left + 16, rect.bottom);
          return;
        }
        if (tree && entry.kind === "dir" &&
            ((event.key === "ArrowLeft" && expanded) || (event.key === "ArrowRight" && !expanded))) {
          event.preventDefault();
          if (!event.repeat) onOpen(entry);
        } else if (event.key === "Enter" && !event.repeat) {
          event.preventDefault();
          onOpen(entry);
        } else if (event.key === " ") {
          event.preventDefault();
          if (!event.repeat) onSelect(entry, event);
        }
      }}
    >
      {branches.map(({ prefix, depth }) => (
        <span key={prefix} className="tree-branch-guide" aria-hidden="true" style={{ insetInlineStart: 12 + depth * 14 }} />
      ))}
      {tree && (
        <span
          className="tree-caret"
          onClick={(event) => {
            if (entry.kind !== "dir") return;
            if (event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.stopPropagation();
            onOpen(entry);
          }}
        >
          {entry.kind === "dir" && (
            <Icon name="chevronRight" size={11} className={expanded ? "is-open" : ""} />
          )}
        </span>
      )}
      <Icon
        name={entry.kind === "dir" ? (tree && expanded ? "folderOpen" : "folder") : entry.kind === "link" ? "external" : "file"}
        size={14}
      />
      <span className="tree-name">{entry.name}</span>
      {!tree && entry.kind === "dir" && <Icon name="chevronRight" size={12} className="tree-level-arrow" />}
      {entry.kind !== "dir" && <span className="tree-size">{formatSize(entry.size)}</span>}
    </div>
  );
}

// A directory can hold thousands of rows, so every prop has to stay stable for
// a row that did not change: handlers read the latest state through a ref
// instead of closing over it.
const MemoTreeRow = memo(TreeRow);

