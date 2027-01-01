import { FontControls, DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE } from "./WorkspaceStatus";
import { terminalInput } from "../lib/terminalInput";
import {LatencyReading} from "./TerminalLatency";
import {useProfile,scheme,ProfileDialog,HistoryDialog,ReviewPaste,favorite,tx} from "./ConsoleTools";
import "../styles/console.css";
import { tr } from "../lib/i18n.ts";
import { readPreference, writePreference } from "../lib/preferences.ts";
import { useTerminalReconnect } from "../lib/useTerminalReconnect";
import type { CredentialChallenge, WorkspaceAuth } from "../lib/workspaceAuth";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { hasNativeHost, isMac, Channel, invoke, readText, writeText } from "../lib/platform";
import { Terminal, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import type {
  Connection,
  FsEntry,
  PreparedSession,
  SessionEvent,
  ToastLevel,
} from "../lib/types";
import type { ResolvedTheme } from "../lib/settings";
import type { TerminalColors } from "../lib/terminalColors";
import { decorateTerminal } from "../lib/terminalDecorations";
import { completionHostKey, suggestionSource, recordCommand, suggestCommands } from "../lib/commandHistory";
import { errorMessage } from "../lib/error";
import { plainCommandOutput } from "../lib/commandRecords";
import { readCommandAtPrompt, readShellPrompt } from "../lib/shellPrompt";
import { Icon } from "./Icon";
import { ContextMenu } from "./ContextMenu";
import { ManualPaste } from "./ManualPaste";
import { Elapsed, CommandRecordsPanel, useCommandRecords } from "./CommandRecords";
import { XTERM_MINIMUM_CONTRAST_RATIO, XTERM_OVERVIEW_RULER, XTERM_THEMES } from "../lib/terminalTheme";

export type SessionStatus = "connecting" | "reconnecting" | "connected" | "closed";

export interface TerminalApi {
  targets?: (visibleOnly?: boolean) => import("./CommandBroadcast").BroadcastTarget[];
  atPrompt: () => boolean;
  cd: (path: string) => Promise<void> | null;
  openAt: (path: string) => boolean;
  openFile: (entry: FsEntry, edit?: boolean) => void;
  renameFiles: (oldPath: string, newPath: string) => void;
  removeFiles: (path: string) => void;
  dirtyFiles: () => string[];
  unsavedLog?: () => boolean;
  tabs: () => { id: number; title: string; kind: "terminal" | "file"; path?: string }[];
  activateTab: (id: number) => void;
  reconnect: () => void;
}

export interface TerminalCommandControl {
  atPrompt: () => boolean;
  promptSession: () => string | null;
  run: (command: string, focus?: boolean, kind?: "template") => Promise<void> | null;
}

const SELECT_ALL_SHORTCUT = isMac ? "Meta+A" : "Control+Shift+A";
const FONT_KEY = "farink.term.font";


function readFontSize(id:string) {
  const stored = Number(readPreference(FONT_KEY+"."+id)??readPreference(FONT_KEY));
  return Number.isFinite(stored) && stored >= MIN_FONT_SIZE && stored <= MAX_FONT_SIZE
    ? stored
    : DEFAULT_FONT_SIZE;
}

interface TerminalSessionProps {
  quad?:boolean;
  visible?:boolean;
  onActivity?:(s:string)=>void;
  tabId: number;
  tabListId: string;
  connection: Connection;
  workspace?: Promise<string>;
  afterClose?: Promise<void>;
  registerClose: (close: (() => Promise<void>) | null) => void;
  registerCommand: (control: TerminalCommandControl | null) => void;
  active: boolean;
  focused: boolean;
  auth: WorkspaceAuth;
  prepared?: PreparedSession;
  initialDirectory?: string;
  tmuxName?: string;
  recordOutput?: (data: string) => void;
  autoReconnect: boolean;
  copyOnSelect: boolean;
  onPathClick?: (path: string) => void;
  shellIntegration: boolean;
  colors?: TerminalColors;
  commandRecordsOpen: boolean;
  onCommandRecordsClose: () => void;
  onNotify: (message: string, level?: ToastLevel) => void;
  theme: ResolvedTheme;
  retryKey: number;
  manualRetry: number;
  onStatus: (status: SessionStatus) => void;
  onSecretRequired: (challenge: CredentialChallenge) => void;
  onSessionChange: (sessionId: string | null) => void;
  /** 分屏时这块终端占的位置；不传则铺满。 */
  bounds?: CSSProperties;
  /** 点进这块终端时上报，供工具条决定操作哪个窗格。 */
  onFocusPane?: () => void;
}

export function TerminalSession({ quad,visible=true,onActivity,
  tabId,
  tabListId,
  connection,
  workspace,
  afterClose,
  registerClose,
  registerCommand,
  active,
  focused,
  auth,
  prepared,
  initialDirectory,
  tmuxName,
  recordOutput,
  autoReconnect,
  copyOnSelect,
  onPathClick,
  shellIntegration,
  colors,
  commandRecordsOpen,
  onCommandRecordsClose,
  onNotify,
  theme,
  retryKey,
  manualRetry,
  onStatus,
  onSecretRequired,
  onSessionChange,
  bounds,
  onFocusPane,
}: TerminalSessionProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const sessionRef = useRef<string | null>(null);
  const openingRef = useRef<Promise<void> | null>(null);
  const closingRef = useRef(false);
  const channelRef = useRef<Channel<SessionEvent> | null>(null);
  const onStatusRef = useRef(onStatus);
  const recordOutputRef = useRef(recordOutput);
  recordOutputRef.current = recordOutput;
  const onSecretRef = useRef(onSecretRequired);
  const onSessionRef = useRef(onSessionChange);
  const onPathClickRef = useRef(onPathClick);
  const closeBarrierRef = useRef(afterClose);
  const { attemptsRef, reconnectTick, resetReconnect, scheduleReconnect, secondsLeft, cancelRetry } = useTerminalReconnect(autoReconnect, onStatusRef);
  const exitedRef = useRef(false);
  const lastRetryRef = useRef(retryKey);
  const lastManualRetry = useRef(manualRetry);
  const [ready, setReady] = useState(false);
  const [fontSize, setFontSize] = useState(()=>readFontSize(connection.id));
  const [workingDirectory, setWorkingDirectory] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchValue, setSearchValue] = useState("");
  const [searchCase, setSearchCase] = useState(false);
  const [searchCount, setSearchCount] = useState<{ index: number; total: number } | null>(
    null
  );
  const searchRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const commandRecords = useCommandRecords(shellIntegration && !tmuxName);
  const [profile,saveProfile]=useProfile(connection.id);
  const currentProfile=useRef(profile);
  currentProfile.current=profile;
  const [dialog,setDialog]=useState<"profile"|"history"|null>(null);
  const [review,setReview]=useState<{text:string;session:string;rerun?:boolean}|null>(null);
  const [branch,setBranch]=useState("");
  const [size,setSize]=useState("");
  const [regex,setRegex]=useState(false),[whole,setWhole]=useState(false);
  const [invalid,setInvalid]=useState(false);
  const [unread,setUnread]=useState(false);
  const seen=useRef(false);
  seen.current=visible&&active&&focused;
  const latest=commandRecords.records[0];
  const [inputFailed, setInputFailed] = useState(false);
  const signal=inputFailed?"✕":latest?.state==="running"?"▶":latest?.code===0?"✓":latest?.code?"✕":"";
  useEffect(()=>{onActivity?.(signal+(unread?" ●":""))},[signal,unread]);
  const [behind,setBehind]=useState<number|null>(null);
  const pause=useRef<import("@xterm/xterm").IMarker|undefined>(undefined);
  const lines=useRef(0);
  const resume=()=>{
    pause.current?.dispose();pause.current=undefined;lines.current=0;
    termRef.current?.scrollToBottom();setBehind(null);
  };
  const clearScreen=()=>{
    const t=termRef.current;
    if(!t||t.buffer.active.type!=="normal")return;
    resume();
    t.write("\x1b["+t.rows+";1H"+"\r\n".repeat(t.rows)+"\x1b[H");
  };
  const paste=(text:string)=>{
    const session=sessionRef.current;
    if(!session||!text)return;
    if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)){
      onNotify(tx("粘贴内容含控制字符","Control characters blocked"),"error");return;
    }
    if(/[\r\n]/.test(text))setReview({text,session});
    else termRef.current?.paste(text);
  };
  const controlRef=useRef<TerminalCommandControl|null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  const copySelection = () => {
    const term = termRef.current;
    const selection = term?.getSelection();
    if (!term || !selection) return;
    void writeText(selection).then(() => {
      if (termRef.current === term && term.getSelection() === selection) term.clearSelection();
    }).catch((error) => onNotify(tr("复制失败：") + errorMessage(error), "error"));
    term.focus();
  };

  const [manualPaste, setManualPaste] = useState<string | null>(null);
  const pasting = useRef(false);
  useEffect(() => {
    if (!active || !focused || !visible) {setManualPaste(null);setDialog(null);setReview(null)}
    else setUnread(false);
  }, [active, focused,visible]);
  const pasteClipboard = () => {
    const term = termRef.current;
    const target = sessionRef.current;
    if (!term || !target || pasting.current) return;
    pasting.current = true;
    const current = () => termRef.current === term && sessionRef.current === target &&
      seen.current && Boolean(hostRef.current?.getClientRects().length);
    void readText()
      .then((text) => {
        if (!current()) return;
        paste(text);
        term.focus();
      })
      .catch((error) => {
        if (!current()) return;
        if (error?.code === "clipboard_denied") setManualPaste(target);
        else onNotify(tr("粘贴失败：") + errorMessage(error), "error");
      })
      .finally(() => { pasting.current = false; });
  };

  // 搜索框里的文字一旦变化就向前找；回车/按钮决定方向。
  const runSearch = (
    value: string,
    direction: "next" | "prev",
    incremental = false
  ) => {
    const search = searchRef.current;
    if (!search) return;
    setInvalid(false);
    if(regex)try{new RegExp(value)}catch{setInvalid(true);search.clearDecorations();setSearchCount(null);return}
    if (!value) {
      search.clearDecorations();
      setSearchCount(null);
      return;
    }
    const palette =
      theme === "dark"
        ? { match: "#3f3a18", active: "#8a7a2a", border: "#c9b44a" }
        : { match: "#fff2a8", active: "#ffc94a", border: "#b8860b" };
    const settings = {
      caseSensitive: searchCase, regex,wholeWord:whole,
      decorations: {
        matchBackground: palette.match,
        matchBorder: palette.border,
        activeMatchBackground: palette.active,
        activeMatchBorder: palette.border,
        matchOverviewRuler: palette.border,
        activeMatchColorOverviewRuler: palette.border,
      },
    };
    if (direction === "next") {
      search.findNext(value, { ...settings, incremental });
    } else {
      search.findPrevious(value, settings);
    }
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchCount(null);
    termRef.current?.focus();
  };

  useEffect(() => {
    if (!searchOpen || !active || !focused) return;
    runSearch(searchValue, "next", true);
    // The addon caches highlights by term, even when only case or colors change.
    return () => searchRef.current?.clearDecorations();
  }, [searchOpen, active, focused, searchValue, searchCase, theme,regex,whole]);

  const lineRef = useRef("");
  const promptReady = useRef(false);
  const pendingSubmissions = useRef(0);
  const blockedPrompt = useRef<ReturnType<typeof readShellPrompt>>(null);
  const pendingOutput = useRef(0);
  const promptOutput = useRef("");
  const dirtyRef = useRef(false);
  const inputAfterShellEdit = useRef("");
  const secretRef = useRef(false);
  const outputTailRef = useRef("");
  const suggestionsRef = useRef<string[]>([]);
  const selectedRef = useRef(0);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [selected, setSelected] = useState(0);
  const [typedLine, setTypedLine] = useState("");
  const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number } | null>(null);
  const [placement, setPlacement] = useState({ left: 0, top: 0 });
  const panelRef = useRef<HTMLDivElement>(null);
  const hostKey = completionHostKey(connection);

  const measureCursor = (term: Terminal) => {
    const screen = term.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
    if (!screen) return null;
    const rect = screen.getBoundingClientRect();
    const cellWidth = rect.width / Math.max(1, term.cols);
    const cellHeight = rect.height / Math.max(1, term.rows);
    const buffer = term.buffer.active;
    // cursorY is relative to the bottom page; convert to a viewport row.
    const row = Math.min(
      term.rows - 1,
      Math.max(0, buffer.cursorY + buffer.baseY - buffer.viewportY)
    );
    const top = rect.top + row * cellHeight;
    return {
      left: rect.left + buffer.cursorX * cellWidth,
      top,
      bottom: top + cellHeight,
    };
  };

  const hideSuggestions = () => {
    if (suggestionsRef.current.length === 0) return;
    suggestionsRef.current = [];
    selectedRef.current = 0;
    setSuggestions([]);
    setSelected(0);
  };

  const deferSuggestions = () => {
    dirtyRef.current = true;
    inputAfterShellEdit.current = "";
    hideSuggestions();
  };

  const [writer] = useState(() => terminalInput(
    () => closingRef.current ? null : sessionRef.current,
    (sessionId, data) => invoke<void>("write_stdin", { sessionId, data }),
    () => {
      promptReady.current = false;
      lineRef.current = "";
      pendingSubmissions.current = 0;
      deferSuggestions();
      setInputFailed(true);
    },
  ));

  const refreshSuggestions = () => {
    const term = termRef.current;
    const next =
      term && sessionRef.current && term.buffer.active.type === "normal" && !dirtyRef.current && !secretRef.current
        ? suggestCommands(hostKey, lineRef.current)
        : [];
    const previous = suggestionsRef.current;
    const same =
      previous.length === next.length &&
      previous.every((value, index) => value === next[index]);
    suggestionsRef.current = next;
    if (selectedRef.current !== 0) {
      selectedRef.current = 0;
      setSelected(0);
    }
    if (!same) setSuggestions(next);
    if (next.length > 0) {
      setTypedLine(lineRef.current);
      if (term) {
        const measured = measureCursor(term);
        if (measured) {
          setAnchor(measured);
        } else {
          hideSuggestions();
        }
      }
    }
  };

  const acceptSuggestion = (index?: number) => {
    const selection = index ?? selectedRef.current;
    const choice = suggestionsRef.current[selection];
    const term = termRef.current;
    if (!choice || !term) return;
    invalidateVisiblePrompt(term);
    const typed = lineRef.current;
    const addition = `${choice.slice(typed.length)} `;
    lineRef.current = `${choice} `;
    hideSuggestions();
    writer.send(addition);
    term.focus();
  };

  const finalizeCommand = () => {
    if (!secretRef.current && (lineRef.current.trim() || dirtyRef.current)) pendingSubmissions.current++;
    const alternate = termRef.current?.buffer.active.type === "alternate";
    if (sessionRef.current && !alternate && !dirtyRef.current && !secretRef.current &&
        !commandRecords.hasActiveHook()) {
      recordCommand(hostKey, lineRef.current);
    }
    lineRef.current = "";
    dirtyRef.current = false;
    inputAfterShellEdit.current = "";
    secretRef.current = false;
    outputTailRef.current = "";
    hideSuggestions();
  };

  const trackInput = (data: string) => {
    const term = termRef.current;
    if (!term) return;
    // Focus reports belong to the remote program and leave the input line alone.
    if (/^\x1b\[[IO]$/.test(data)) return;
    invalidateVisiblePrompt(term);
    if (term.buffer.active.type === "alternate") {
      lineRef.current = "";
      deferSuggestions();
      return;
    }
    const singleLinePaste = /^\x1b\[200~([^\r\n\x1b]*)\x1b\[201~$/.exec(data);
    const input = singleLinePaste?.[1] ?? data;
    if (input.includes("\x1b")) {
      // Cursor movement and multiline paste can change the remote line independently.
      deferSuggestions();
      return;
    }
    // A paste arrives in a single packet. Process each printable run together
    // so even a long command only needs one completion lookup and cursor read.
    for (const [part] of input.matchAll(/[^\x00-\x1f\x7f]+|[\s\S]/gu)) {
      if (part === "\r" || part === "\n") {
        finalizeCommand();
      } else if (secretRef.current && part !== "\x03") {
        // Line editing (including Ctrl+U) still belongs to the password prompt.
        continue;
      } else if (part === "\x7f" || part === "\b") {
        lineRef.current = lineRef.current.replace(/.$/u, "");
        if (dirtyRef.current) inputAfterShellEdit.current = inputAfterShellEdit.current.replace(/.$/u, "");
        refreshSuggestions();
      } else if (part === "\x03" || part === "\x15") {
        lineRef.current = "";
        dirtyRef.current = false;
        inputAfterShellEdit.current = "";
        secretRef.current = false;
        hideSuggestions();
      } else if (part === "\x17") {
        lineRef.current = lineRef.current.replace(/\s*\S+\s*$/, "");
        if (dirtyRef.current) inputAfterShellEdit.current = "";
        refreshSuggestions();
      } else if (part === "\t") {
        deferSuggestions();
      } else if (part < " ") {
        // Other control keys (reverse search, cursor moves) edit the line out
        // of band; stop trusting the local buffer.
        deferSuggestions();
      } else {
        lineRef.current += part;
        if (dirtyRef.current) inputAfterShellEdit.current += part;
        refreshSuggestions();
      }
    }
  };

  function invalidateVisiblePrompt(term: Terminal) {
    promptReady.current = false;
    const visible = readShellPrompt(term.buffer.active);
    if (visible) blockedPrompt.current = visible;
    promptOutput.current = "";
  }

  useLayoutEffect(() => {
    if (!anchor || suggestions.length === 0) return;
    const panel = panelRef.current;
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    const gap = 6;
    const margin = 8;
    const left = Math.max(
      margin,
      Math.min(anchor.left, window.innerWidth - rect.width - margin)
    );
    let top = anchor.bottom + gap;
    if (top + rect.height > window.innerHeight - margin) {
      top = Math.max(margin, anchor.top - rect.height - gap);
    }
    setPlacement((current) =>
      current.left === left && current.top === top ? current : { left, top }
    );
  }, [anchor, suggestions]);

  onStatusRef.current = onStatus;
  onSecretRef.current = onSecretRequired;
  onSessionRef.current = onSessionChange;
  onPathClickRef.current = onPathClick;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      // SearchAddon uses xterm's decoration API to highlight matches.
      allowProposedApi: true,
      fontFamily: '"Cascadia Mono", "JetBrains Mono", Consolas, monospace',
      fontSize,
      lineHeight: 1.5,
      cursorBlink: false,
      scrollback: 5000,
      overviewRuler: XTERM_OVERVIEW_RULER,
      convertEol: true,
      minimumContrastRatio: XTERM_MINIMUM_CONTRAST_RATIO,
      theme: XTERM_THEMES[theme],
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    setSize(term.cols+"×"+term.rows);
    const git=term.parser.registerOscHandler(778,value=>{
      if(value.startsWith("FarinkPwd;/")){
        const path=value.slice(10);
        if(path.length<=8192&&!/[\x00-\x1f\x7f]/.test(path))setWorkingDirectory(path);
        return true;
      }
      if(!value.startsWith("FarinkGit;"))return false;
      setBranch(value.slice(10,90).replace(/[\x00-\x1f\x7f\u202a-\u202e]/g,""));return true;
    });
    // OSC 7 is advisory. Only navigate after an explicit click, never run a shell command.
    const directoryMarker = term.parser.registerOscHandler(7, (data) => {
      if (data.length > 8192 || !data.startsWith("file://")) return false;
      try {
        const path = decodeURIComponent(new URL(data).pathname);
        if (path.startsWith("/") && !/[\x00-\x1f\x7f]/.test(path)) setWorkingDirectory(path);
      } catch { /* Ignore incomplete escape sequences. */ }
      return true;
    });
    if (host.getClientRects().length) fit.fit();

    const search = new SearchAddon({ highlightLimit: 500 });
    term.loadAddon(search);
    searchRef.current = search;
    const searchResults = search.onDidChangeResults((event) => {
      setSearchCount({ index: event.resultIndex, total: event.resultCount });
    });

    // 输出里的链接：http(s) 交给系统浏览器，路径交给文件面板。两者都在纯文本
    // 上匹配，重叠时先到先得，避免 URL 里的 /path 被当成第二个链接。

    const openLink = (uri: string) => {
      void invoke("open_external", { url: uri }).catch(() => {
        void writeText(uri).catch((error) => onNotify(tr("复制链接失败：") + errorMessage(error), "error"));
      });
    };
    const linkProvider = term.registerLinkProvider({
      provideLinks: (lineNumber, callback) => {
        const line = term.buffer.active.getLine(lineNumber - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        const text = line.translateToString(true);
        const links: ILink[] = [];
        const used: [number, number][] = [];
        const push = (
          start: number,
          end: number,
          label: string,
          activate: (text: string) => void
        ) => {
          if (end <= start || used.some(([from, to]) => start < to && end > from)) return;
          used.push([start, end]);
          links.push({
            range: {
              start: { x: start + 1, y: lineNumber },
              end: { x: end + 1, y: lineNumber },
            },
            text: label,
            activate: () => activate(label),
          });
        };

        for (const match of text.matchAll(/https?:\/\/[^\s"'`<>]+/g)) {
          const value = match[0].replace(/[.,;:!?)\]]+$/, "");
          const start = match.index ?? 0;
          push(start, start + value.length, value, openLink);
        }
        for (const match of text.matchAll(/(?:^|[\s"'(\[])((?:~|\.{1,2})?\/[^\s"'`<>|;]+)/g)) {
          const value = match[1].replace(/[.,;:!?)\]]+$/, "");
          if (value.length < 2) continue;
          const start = (match.index ?? 0) + match[0].length - match[1].length;
          push(start, start + value.length, value, (path) =>
            onPathClickRef.current?.(path)
          );
        }

        callback(links.length > 0 ? links : undefined);
      },
    });

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || event.isComposing) return true;
      const list = suggestionsRef.current;
      if (list.length > 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === "Tab") {
          event.preventDefault();
          acceptSuggestion();
          return false;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const step = event.key === "ArrowDown" ? 1 : -1;
          const next = (selectedRef.current + step + list.length) % list.length;
          event.preventDefault();
          selectedRef.current = next;
          setSelected(next);
          return false;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          hideSuggestions();
          return false;
        }
        if (
          event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "Home" ||
          event.key === "End"
        ) {
          deferSuggestions();
          return true;
        }
      }
      const shortcutModifier = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey || event.metaKey;
      if (!shortcutModifier) return true;
      const key = event.key.toLowerCase();
      const selectAllModifiers = isMac
        ? event.metaKey && !event.ctrlKey && !event.shiftKey
        : event.ctrlKey && event.shiftKey && !event.metaKey;
      if (key === "a" && selectAllModifiers && !event.altKey) {
        event.preventDefault();
        term.selectAll();
        return false;
      }
      const shortcuts=currentProfile.current;
      if(event.shiftKey&&!event.altKey&&[shortcuts.history,shortcuts.bottom,shortcuts.clear].includes(key)){
        event.preventDefault();
        if(key===shortcuts.history)setDialog("history");
        else if(key===shortcuts.bottom)resume();
        else clearScreen();
        return false;
      }
      if (key === shortcuts.find && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        const selection = term.getSelection();
        if (selection) setSearchValue(selection);
        setSearchOpen(true);
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return false;
      }
      if (key === "=" || key === "+") {
        event.preventDefault();
        setFontSize((current) => Math.min(MAX_FONT_SIZE, current + 1));
        return false;
      }
      if (key === "-") {
        event.preventDefault();
        setFontSize((current) => Math.max(MIN_FONT_SIZE, current - 1));
        return false;
      }
      if (key === "0") {
        event.preventDefault();
        setFontSize(DEFAULT_FONT_SIZE);
        return false;
      }
      if (key === "c" && (event.shiftKey || term.hasSelection())) {
        event.preventDefault();
        copySelection();
        return false;
      }
      if (key === "v") {
        event.preventDefault();
        pasteClipboard();
        return false;
      }
      return true;
    });

    termRef.current = term;
    fitRef.current = fit;
    setReady(true);

    registerClose(() => {
      closingRef.current = true;
      const sessionId = sessionRef.current;
      if (sessionId) {
        return invoke<void>("close_session", { sessionId }).catch(() => undefined);
      }
      return openingRef.current ?? Promise.resolve();
    });

    const atPrompt = () => {
      const buffer = term.buffer.active;
      if (!writer.ready() || !sessionRef.current || closingRef.current || buffer.type !== "normal" ||
          pendingOutput.current || lineRef.current || dirtyRef.current || secretRef.current) return false;
      return promptReady.current || (!blockedPrompt.current && !!readShellPrompt(buffer));
    };
    registerCommand(controlRef.current={
      atPrompt,
      promptSession: () => atPrompt() ? sessionRef.current : null,
      run: (command, focus = true, kind) => {
        const sessionId = sessionRef.current;
        if (!sessionId || !atPrompt() || /[\x00-\x1f\x7f]/.test(command)) return null;
        invalidateVisiblePrompt(term);
        pendingSubmissions.current++;
        hideSuggestions();
        if (focus) term.focus();
        return commandRecords.sendCommand(sessionId, command, kind, () => recordCommand(hostKey, command)).catch((error) => {
          if (sessionRef.current === sessionId && pendingSubmissions.current > 0) pendingSubmissions.current--;
          throw error;
        });
      },
    });

    if (!hasNativeHost) {
      term.write("\u001b[33m" + tr("请在桌面版 Farink 中连接服务器") + "\u001b[0m\r\n");
      onStatusRef.current("closed");
    }

    const dataDisposable = term.onData((data) => {
      if (writer.send(data)) trackInput(data);
    });

    const onBlur = () => hideSuggestions();
    term.textarea?.addEventListener("blur", onBlur);
    let timer=0,dirty=false;
    const refresh=()=>{
      if(timer)return;
      timer=window.setTimeout(()=>{
        timer=0;
        const b=term.buffer.active;
        if(dirty&&!seen.current)setUnread(true);
        dirty=false;
        if(b.type!=="normal"||pause.current?.isDisposed){pause.current?.dispose();pause.current=undefined}
        if(pause.current)term.scrollToLine(pause.current.line);
        if(b.type==="normal"&&(pause.current||b.viewportY<b.baseY))setBehind(lines.current);
        else {lines.current=0;setBehind(null)}
      },100);
    };
    const parsed=term.onWriteParsed?.(()=>{dirty=true;if(!seen.current||pause.current)refresh()});
    const feed=term.onLineFeed?.(()=>{
      const b=term.buffer.active;
      if(pause.current||b.viewportY<b.baseY){lines.current++;refresh()}
    });
    const scrollDisposable = term.onScroll(() => {hideSuggestions();refresh()});

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      setSize(cols+"×"+rows);
      const sessionId = sessionRef.current;
      if (!sessionId) return;
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        if (sessionRef.current === sessionId) {
          void invoke("resize_pty", { sessionId, cols, rows }).catch(() => undefined);
        }
      }, 140);
    });
    // Fit immediately during the drag and debounce SIGWINCH to the shell.
    const observer = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    });
    observer.observe(host);

    return () => {
      registerClose(null);
      registerCommand(null);
      observer.disconnect();
      window.clearTimeout(timer);parsed?.dispose();feed?.dispose();git.dispose();
      resizeDisposable.dispose();
      dataDisposable.dispose();
      searchResults.dispose();
      search.dispose();
      searchRef.current = null;
      linkProvider.dispose();
      term.textarea?.removeEventListener("blur", onBlur);
      scrollDisposable.dispose();
      if (resizeTimerRef.current) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (channelRef.current) channelRef.current.onmessage = () => undefined;
      channelRef.current = null;
      sessionRef.current = null;
      directoryMarker.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [connection.id]);

  useEffect(() => {
    const term=termRef.current;
    if(!term)return;
    term.options={theme:scheme(profile,theme),cursorStyle:profile.cursor,cursorBlink:profile.blink,lineHeight:profile.height,letterSpacing:profile.spacing};
    if(hostRef.current?.getClientRects().length)fitRef.current?.fit();
  }, [theme,profile]);

  useEffect(() => {
    const term = termRef.current;
    if (!active || !term || !colors?.enabled) return;
    return decorateTerminal(term, colors, theme, () => secretRef.current);
  }, [active, colors, theme, connection.id]);

  // 字号变化后容器尺寸没变，ResizeObserver 不会触发。
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    writePreference(FONT_KEY+"."+connection.id, String(fontSize));
    if (hostRef.current?.getClientRects().length) fitRef.current?.fit();
  }, [fontSize]);

  // 窗口从后台恢复后 ArkWeb 的视口可能已经变了，容器尺寸却不会触发观察器。
  useEffect(() => {
    const onResume = () => {
      if (hostRef.current?.getClientRects().length) fitRef.current?.fit();
    };
    window.addEventListener("farink-resume", onResume);
    return () => window.removeEventListener("farink-resume", onResume);
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !copyOnSelect) return;
    // Dragging fires this per character; only the settled selection is worth a
    // pasteboard request.
    let timer: number | null = null;
    const disposable = term.onSelectionChange(() => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const selection = term.getSelection();
        if (selection) void writeText(selection).catch((error) => onNotify(tr("自动复制失败：") + errorMessage(error), "error"));
      }, 200);
    });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      disposable.dispose();
    };
  }, [copyOnSelect, ready]);

  useEffect(() => {
    if (!active || !focused) {
      setMenu(null);
      hideSuggestions();
    }
  }, [active, focused]);

  useEffect(() => {
    if (!active || !focused || !hostRef.current?.getClientRects().length) return;
    if (document.activeElement?.closest('.term-tabs-list [role="tab"]')) return;
    if (searchOpen) {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    } else {
      termRef.current?.focus();
    }
  }, [active, focused, searchOpen]);

  useEffect(() => {
    const manual = lastManualRetry.current !== manualRetry;
    if (manual) {
      lastManualRetry.current = manualRetry;
      exitedRef.current = false;
    }
    if (!ready || !workspace || sessionRef.current || exitedRef.current || closingRef.current) {
      return;
    }
    const term = termRef.current;
    if (!term) return;

    let cancelled = false;
    let accepted = false;
    let ended = false;
    let waitingForShell: string | null = null;
    const abandoned = () => cancelled || closingRef.current || termRef.current !== term;
    const startCommandRecords = (sessionId: string) => {
      if (secretRef.current) {
        // A login script may ask for a second credential before starting the shell.
        waitingForShell = sessionId;
      } else {
        commandRecords.startSession(sessionId);
      }
    };
    const displayOutput = (data: string) => {
      if (!secretRef.current) recordOutputRef.current?.(data);
      if (blockedPrompt.current || secretRef.current) {
        promptOutput.current = (promptOutput.current + data).slice(-4096);
      }
      pendingOutput.current++;
      term.write(data, () => {
        pendingOutput.current--;
        const blocked = blockedPrompt.current;
        if (pendingOutput.current || abandoned() || ended) return;
        const buffer = term.buffer.active;
        if (blocked && dirtyRef.current && !secretRef.current) {
          const echoed = readCommandAtPrompt(buffer, blocked);
          const recentInput = inputAfterShellEdit.current;
          if (echoed !== null && echoed.endsWith(recentInput)) {
            // Readline may finish or erase a line before the next local keystroke.
            lineRef.current = echoed;
            dirtyRef.current = false;
            inputAfterShellEdit.current = "";
            if (recentInput) refreshSuggestions();
          }
        }
        if (!blocked && !secretRef.current && !waitingForShell) return;
        const visible = readShellPrompt(buffer);
        if (!visible) return;
        if (waitingForShell && buffer.type === "normal" && sessionRef.current === waitingForShell) {
          commandRecords.startSession(waitingForShell);
          waitingForShell = null;
        }
        const output = plainCommandOutput(promptOutput.current).trimEnd();
        const promptPrinted = output.split("\n").at(-1)?.trim() === visible.text;
        if ((blocked && visible.key !== blocked.key) || promptPrinted) {
          blockedPrompt.current = null;
          promptOutput.current = "";
          secretRef.current = false;
        }
      });
    };

    // A credential retry starts a fresh attempt budget.
    if (manual || lastRetryRef.current !== retryKey) {
      lastRetryRef.current = retryKey;
      resetReconnect();
    }

    const handleEvent = (event: SessionEvent) => {
      // A late event after the tab is gone must not write to a disposed
      // terminal or schedule a reconnect nobody will own.
      if (ended || abandoned()) return;
      if (event.type === "data" && event.data) {
        commandRecords.write(
          event.data, term, displayOutput,
          (ready, completed) => {
            if (completed && pendingSubmissions.current > 0) pendingSubmissions.current--;
            promptReady.current = ready && pendingSubmissions.current === 0 &&
              !lineRef.current && !dirtyRef.current;
            if (promptReady.current) {
              outputTailRef.current = "";
              secretRef.current = false;
            }
          },
          (command, code) => {
            if (code === 0 && !secretRef.current) recordCommand(hostKey, command, true);
          },
        );
        const tail = (outputTailRef.current + event.data).slice(-400);
        outputTailRef.current = tail;
        // Never suggest or record the line typed after a password prompt.
        if (/(?:password|passphrase|密码|口令)/i.test(tail) &&
            /(?:password|passphrase|密码|口令)[^\n]*[:：]\s*$/i.test(plainCommandOutput(tail))) {
          secretRef.current = true;
          promptReady.current = false;
          hideSuggestions();
        }
        if (
          event.data.includes("\x1b[?1049l") ||
          event.data.includes("\x1b[?1047l") ||
          event.data.includes("\x1b[?47l")
        ) {
          // Back from vim/less: start tracking a fresh shell line.
          dirtyRef.current = false;
          lineRef.current = "";
          inputAfterShellEdit.current = "";
        }
      } else if (event.type === "closed") {
        ended = true;
        writer.reset();
        setInputFailed(false);
        sessionRef.current = null;
        promptReady.current = false;
        pendingSubmissions.current = 0;
        blockedPrompt.current = null;
        promptOutput.current = "";
        onSessionRef.current(null);
        lineRef.current = "";
        dirtyRef.current = false;
        inputAfterShellEdit.current = "";
        secretRef.current = false;
        outputTailRef.current = "";
        setWorkingDirectory("");setBranch("");setReview(null);setDialog(null);setUnread(false);resume();
        commandRecords.endSession(displayOutput);
        hideSuggestions();
        // A shell that exited on purpose stays closed; only a dropped link is
        // worth redialing.
        if (event.dropped === false) {
          exitedRef.current = true;
          term.write(`\r\n\x1b[90m[${event.message ?? tr("会话已结束")}]\x1b[0m\r\n`);
          onStatusRef.current("closed");
        } else {
          // Let the previous output finish parsing before checking which screen it left active.
          term.write("\x18", () => {
            if (abandoned()) return;
            const leaveAlternate = term.buffer.active.type === "alternate" ? "\x1b[?1049l" : "";
            // Reset the old program's mouse reporting and terminal modes without clearing history.
            term.write(leaveAlternate + "\x1b[?1000;1006;2026l\x1b[!p");
            if (scheduleReconnect(term)) return;
            const stopped = attemptsRef.current > 0 ? tr("，已停止自动重连") : "";
            term.write(`\r\n\x1b[90m[${event.message ?? tr("连接已断开")}${stopped}]\x1b[0m\r\n`);
            onStatusRef.current("closed");
          });
        }
      } else if (event.type === "error" && event.message) {
        term.write(tr("\r\n\u001b[31m[错误] {0}\u001b[0m\r\n", event.message));
      }
    };

    // The first tab reuses the session prepared on the home page: no second
    // handshake, and the buffered shell banner is painted immediately.
    if (prepared && !prepared.attached && prepared.connectionId === connection.id) {
      prepared.attached = true;

      if (prepared.closed) {
        // The handshake made on the home page ended before the workspace
        // opened; dial a fresh one instead of showing a dead terminal.
        term.write(tr("\r\n\u001b[90m[预连接的会话已断开，正在重新连接]\u001b[0m\r\n"));
      } else {
        channelRef.current = prepared.eventChannel;
        prepared.eventChannel.onmessage = handleEvent;
        if (prepared.output.length > 0) {
          handleEvent({ type: "data", data: prepared.output.join("") });
          prepared.output.length = 0;
        }

        sessionRef.current = prepared.sessionId;
        onSessionRef.current(prepared.sessionId);
        onStatusRef.current("connected");
        startCommandRecords(prepared.sessionId);

        void invoke("resize_pty", {
          sessionId: prepared.sessionId,
          cols: term.cols || 80,
          rows: term.rows || 24,
        }).catch(() => undefined);

        return;
      }
    }

    onStatusRef.current(manual || attemptsRef.current > 0 ? "reconnecting" : "connecting");

    const open = async () => {
      const workspaceId = await workspace;
      await closeBarrierRef.current;
      if (abandoned()) return;
      const channel = new Channel<SessionEvent>(handleEvent);
      channelRef.current = channel;
      const { cols, rows } = term;
      const response = await auth.open({
        workspaceId,
        cols,
        rows,
        initialDirectory,
        tmuxName,
        onEvent: channel,
      }, (error) => onNotify(tr("无法保存凭据：") + errorMessage(error), "error"), () => !ended && !abandoned());
      if (ended || abandoned()) {
        if (response.session) {
          await invoke("close_session", { sessionId: response.session.id }).catch(() => undefined);
        }
        return;
      }
      if (response.challenge) {
        if (!auth.isCurrent(response.revision)) return;
        term.write(tr("\r\n\u001b[33m需要凭据，请在弹出的窗口中输入。\u001b[0m\r\n"));
        onStatusRef.current("closed");
        onSecretRef.current(response.challenge);
        return;
      }
      if (response.session) {
        accepted = true;
        const recovered = attemptsRef.current > 0;
        resetReconnect();
        if (recovered) {
          term.write(tr("\r\n\u001b[90m[已重新连接]\u001b[0m\r\n"));
        }
        sessionRef.current = response.session.id;
        onSessionRef.current(response.session.id);
        onStatusRef.current("connected");
        startCommandRecords(response.session.id);
        if (term.cols !== cols || term.rows !== rows) {
          void invoke("resize_pty", {
            sessionId: response.session.id, cols: term.cols, rows: term.rows,
          }).catch(() => undefined);
        }
      }
    };
    const opening = open().catch((error) => {
      if (ended || abandoned()) return;
      term.write(tr("\r\n\u001b[31m[连接失败] {0}\u001b[0m\r\n", errorMessage(error)));
      if (!scheduleReconnect(term)) onStatusRef.current("closed");
    });
    openingRef.current = opening;
    void opening.then(() => {
      if (openingRef.current === opening) openingRef.current = null;
    });

    return () => {
      if (!accepted) cancelled = true;
    };
  }, [ready, workspace, auth, retryKey, manualRetry, connection.id, prepared, reconnectTick, initialDirectory, tmuxName]);

  return (
    <div className={quad?"term-pane quad":"term-pane"} data-terminal-id={tabId} id={`${tabListId}-panel-${tabId}`} role="tabpanel"
      aria-labelledby={`${tabListId}-tab-${tabId}`} hidden={!active} style={bounds} onFocusCapture={onFocusPane}>
      {inputFailed && <div className="term-write-error" role="alert">
        {tx("输入发送失败，部分内容可能已送达。请核对远端命令行，未自动重发。","Input failed. Check the remote line for partial input. Nothing was retried.")}
        <button type="button" className="btn small" onClick={() => {
          writer.reset();
          setInputFailed(false);
          termRef.current?.focus();
        }}>{tx("恢复输入","Resume input")}</button>
      </div>}
      <div className="term-screen">
        {secondsLeft > 0 && <div className="term-retry">
          <span>{secondsLeft} {tr("秒后重连")}</span>
          <button className="btn small" onClick={cancelRetry}>{tr("取消重连")}</button>
        </div>}
        <div
          className={"term-host"+(profile.blink?" blink":"")}
          style={{inset:profile.padding,background:scheme(profile,theme).background}}
          onPasteCapture={event=>{event.preventDefault();event.stopPropagation();paste(event.clipboardData.getData("text/plain"))}}
          onDragOver={event=>{if(event.dataTransfer.types.includes("text/plain"))event.preventDefault()}}
          onDrop={event=>{
            const path=event.dataTransfer.getData("text/plain");
            if(!path)return;
            event.preventDefault();event.stopPropagation();
            if(/[\r\n]/.test(path)||!controlRef.current?.atPrompt())return;
            onFocusPane?.();
            if(path.startsWith("/")&&!/[\r\n]/.test(path))paste("'"+path.replaceAll("'","'\\''")+"'");
            else if(!event.dataTransfer.types.includes("application/x-farink-path"))paste(path);
          }}
          ref={hostRef}
          onMouseDown={() => {
            termRef.current?.focus();
            onFocusPane?.();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            termRef.current?.focus();
            setMenu({ x: event.clientX, y: event.clientY });
          }}
        />
        {active && focused && searchOpen && (
          <div className="term-search" role="search">
            <button className="term-search-case" aria-pressed={regex} onClick={()=>setRegex(!regex)}>.*</button>
            <button className="term-search-case" aria-pressed={whole} onClick={()=>setWhole(!whole)}>ab</button>
            <button className="term-search-case" title={tx("查找错误","Find errors")} onClick={()=>{setRegex(true);setWhole(false);setSearchCase(false);setSearchValue("error|fatal|exception|panic|failed|错误|失败")}}>!</button>
            {invalid&&<span>{tx("正则无效","Invalid regex")}</span>}
            <input
              ref={searchInputRef}
              className="term-search-input"
              value={searchValue}
              placeholder={tr("在终端中搜索")}
              aria-label={tr("在终端中搜索")}
              onChange={(event) => setSearchValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  runSearch(searchValue, event.shiftKey ? "prev" : "next");
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  closeSearch();
                }
              }}
            />
            <span className="term-search-count" role="status">
              {searchValue && searchCount && (
                searchCount.total === 0 ? tr("无匹配") :
                searchCount.index < 0 ? `${searchCount.total}+` :
                `${searchCount.index + 1}/${searchCount.total}`
              )}
            </span>
            <button
              className={`term-search-case ${searchCase ? "is-on" : ""}`}
              type="button"
              aria-pressed={searchCase}
              aria-label={tr("区分大小写")}
              onClick={() => setSearchCase((current) => !current)}
            >
              Aa
            </button>
            <button
              className="icon-btn small"
              type="button"
              aria-label={tr("上一个匹配")}
              onClick={() => runSearch(searchValue, "prev")}
            >
              <Icon name="chevronUp" size={13} />
            </button>
            <button
              className="icon-btn small"
              type="button"
              aria-label={tr("下一个匹配")}
              onClick={() => runSearch(searchValue, "next")}
            >
              <Icon name="chevronDown" size={13} />
            </button>
            <button
              className="icon-btn small"
              type="button"
              aria-label={tr("关闭搜索")}
              onClick={closeSearch}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        )}
      </div>
      {behind!==null&&<button className="console-return" onClick={resume}>↓ {tx("回到底部","Bottom")} {behind>0?" · +"+behind:""}</button>}
      <div className="workspace-status console-bar">
      {workingDirectory && <button className="terminal-cwd status-path" title={tr("定位到 ") + workingDirectory}
        onClick={() => onPathClick?.(workingDirectory)}><Icon name="folder" size={12} />
        <span>{workingDirectory}</span></button>}
      {profile.details&&<>
        {branch&&<span className="status-branch" title={branch}>⑂ {branch}</span>}
        {latest&&<span className={latest.code?"bad":"good"}>{signal} {latest.code} <Elapsed record={latest}/></span>}
        {tmuxName&&<span>tmux</span>}{recordOutput&&<span className="bad">● REC</span>}
        <LatencyReading/><span className="status-secondary">{size}</span><span className="status-encoding">UTF-8</span>
      </>}
      <div className="status-spacer"/>
      <button onClick={()=>setDialog("history")}>{tx("历史","History")}</button>
      <button title={behind===null?tx("暂停跟随","Pause scrolling"):tx("回到底部","Bottom")} onClick={()=>{
        if(behind!==null){resume();return}
        const t=termRef.current,b=t?.buffer.active;
        if(!t||!b||b.type!=="normal")return;
        pause.current=t.registerMarker(b.viewportY-b.baseY-b.cursorY);setBehind(0);
      }}> <Icon name={behind === null ? "pause" : "chevronDown"} size={13} /></button>
      <FontControls size={fontSize} change={setFontSize} />
      <button title={tx("终端设置","Terminal settings")} onClick={()=>setDialog("profile")}><Icon name="settings" size={14} /></button></div>
      {active&&visible&&focused&&dialog==="profile"&&<ProfileDialog p={profile} save={saveProfile} close={()=>setDialog(null)}/>}
      {active&&visible&&focused&&dialog==="history"&&<HistoryDialog host={hostKey} close={()=>setDialog(null)} fill={s=>{
        if(!controlRef.current?.atPrompt()){onNotify(tx("请先回到空闲提示符","Return to an empty prompt"));return}
        setDialog(null);paste(s);termRef.current?.focus();
      }}/>}
      {active&&visible&&focused&&review&&<ReviewPaste text={review.text} rerun={review.rerun} close={()=>setReview(null)} send={s=>{
        if(review.session===sessionRef.current){
          if(review.rerun){
            const pending=controlRef.current?.run(s);
            if(!pending)onNotify(tx("需要空闲提示符和单行命令","Requires an idle prompt and single-line command"));
            else void pending.catch(error=>onNotify(errorMessage(error),"error"));
          }else termRef.current?.paste(s);
        }
        setReview(null);termRef.current?.focus()
      }}/>}
      {active && commandRecordsOpen && (
        <CommandRecordsPanel
          onRun={s=>{
            const control=controlRef.current;
            if(!control?.atPrompt()||!sessionRef.current){onNotify(tx("请先回到空闲提示符","Return to an empty prompt"));return}
            setReview({text:s,session:sessionRef.current,rerun:true});
          }}
          records={commandRecords.records}
          status={commandRecords.status}
          onJump={(id) => {
            const term = termRef.current;
            return term ? commandRecords.jump(term, id) : false;
          }}
          onClose={onCommandRecordsClose}
          onNotify={onNotify}
        />
      )}
      {active && suggestions.length > 0 && (
        <div
          ref={panelRef}
          className="term-suggest"
          role="listbox"
          aria-label={tr("命令建议")}
          style={{ left: placement.left, top: placement.top }}
        >
          {suggestions.map((value, index) => (
            <button
              key={value}
              type="button"
              role="option"
              aria-selected={index === selected}
              className={`term-suggest-item ${index === selected ? "is-active" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => acceptSuggestion(index)}
            >
              <span className="term-suggest-text">
                <span className="term-suggest-prefix">{typedLine}</span>
                {value.slice(typedLine.length)}
              </span>
              <small>{suggestionSource(hostKey,value)}</small>
            </button>
          ))}
          <div className="term-suggest-hint">{suggestions.length} · {tr("Tab 填入 · ↑↓ 切换 · Esc 收起")}</div>
        </div>
      )}
      {active && focused && manualPaste && manualPaste === sessionRef.current &&
        <ManualPaste onCancel={() => setManualPaste(null)} onPaste={text => {
          setManualPaste(null);
          if (sessionRef.current !== manualPaste) return;
          paste(text);
          termRef.current?.focus();
        }} />}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          actions={[
            {
              label: tr("复制"),
              icon: "copy",
              shortcut: isMac ? "Meta+C" : "Control+Shift+C",
              disabled: !termRef.current?.hasSelection(),
              onSelect: copySelection,
            },
            {
              label: tr("粘贴"),
              icon: "clipboardPaste",
              shortcut: isMac ? "Meta+V" : "Control+V",
              onSelect: pasteClipboard,
            },
            {
              label:tx("搜索选中内容","Find selection"),icon:"search",disabled:!termRef.current?.hasSelection(),
              onSelect:()=>{setRegex(false);setSearchValue(termRef.current?.getSelection()||"");setSearchOpen(true)}
            },{
              label:tx("加入常用命令","Save to snippets"),icon:"terminal",disabled:!termRef.current?.hasSelection(),
              onSelect:()=>onNotify(favorite(termRef.current?.getSelection()||""))
            },{
              label: tr("全选"),
              icon: "check",
              shortcut: SELECT_ALL_SHORTCUT,
              onSelect: () => {
                termRef.current?.selectAll();
                termRef.current?.focus();
              },
            },
            {
              label: tr("清屏"),
              icon: "clearScreen",
              onSelect: () => {
                clearScreen();
                termRef.current?.focus();
              },
            },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

