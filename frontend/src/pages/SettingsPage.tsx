import { tr, useLanguage, setLanguage, type Language } from "../lib/i18n.ts";
import { SettingsCard, SettingsRow, SettingsSwitch, SettingsChoices } from "../components/SettingsControls";
import { NotificationSetting } from "../components/NotificationSetting";
import { TerminalColorSettings } from "../components/TerminalColorSettings";
import { readPreference, writePreference } from "../lib/preferences";
import { UpdateActions, UpdateSummary, type UpdateController } from "../components/DesktopUpdate";
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent,
} from "react";
import { hasNativeHost, isHarmony, isMac, getVersion, invoke, writeText } from "../lib/platform";
import { randomUuid } from "../lib/uuid";
import { HARMONY_RELEASE_NOTES, RELEASE_NOTES } from "../lib/releaseNotes";
import {
  ALERTS,
  DIRECTORY_VIEWS,
  METRIC_CHILDREN,
  metricVisible,
  MONITOR_BLOCKS,
  MONITOR_GROUPS,
  NET_UNITS,
  SUB_METRICS,
  THEMES,
  type DirectoryView,
  type MonitorBlockId,
  type MonitorSettings,
  type ResolvedTheme,
  type TerminalSettings,
  type Theme,
} from "../lib/settings";
import {
  clearCompletionCommands,
  COMPLETION_COMMAND_LIMIT,
  completionHostKey,
  listCompletionCommands,
  removeCompletionCommand,
  saveCompletionCommand,
  type CompletionCommand,
} from "../lib/commandHistory";
import {
  KEY_KINDS,
  type Connection,
  type KeyInfo,
  type KeyKind,
  type ToastLevel,
} from "../lib/types";
import { errorMessage } from "../lib/error";
import { usePointerDrag } from "../lib/pointerDrag";
import { parameters } from "../lib/sessionTools";
import { MAX_SNIPPETS, readSnippets, readStoredSnippets, writeSnippets, type Snippet } from "../lib/snippets";
import { Icon, type IconName } from "../components/Icon";
import projectLicense from "../../../LICENSE?raw";
import projectNotice from "../../../NOTICE?raw";
import octiconsLicense from "../assets/LICENSE-Octicons.txt?raw";
import fontLicense from "../assets/fonts/LICENSE-HarmonyOS-Sans.txt?raw";
import { DependencyNotices } from "../components/DependencyNotices";
import "../styles/settings.css";
import {
  collectBackupPreferences, MAX_BACKUP_BYTES, planSnippetImport, readBackupPreferences,
  restoreBackupPreferences, type SnippetImportChoices,
} from "../lib/configBackup";

const KEY_DEPLOYMENTS_KEY = "farink.key-deployments.v2";
type KeyMaterial = Pick<KeyInfo, "name" | "fingerprint" | "publicKey">;
type KeyTarget = Pick<Connection, "host" | "port" | "username">;
type KeyAuthorization = { present: boolean; path: string };
type KeyDeployment = { key: KeyMaterial; target: KeyTarget; path: string; checkedAt: number | null };

const keyTarget = ({ host, port, username }: KeyTarget): KeyTarget => ({ host, port, username });
const accountId = ({ host, port, username }: KeyTarget) => JSON.stringify([host.toLowerCase(), port, username]);
const deploymentId = (target: KeyTarget, fingerprint: string) => JSON.stringify([accountId(target), fingerprint]);

function readKeyDeployments(): Record<string, KeyDeployment> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(KEY_DEPLOYMENTS_KEY) ?? "{}") as Record<string, KeyDeployment>;
    return Object.fromEntries(Object.entries(stored).filter(([, record]) =>
      typeof record?.target?.host === "string" && typeof record.target.port === "number" &&
      typeof record.target.username === "string" && typeof record.key?.publicKey === "string" &&
      typeof record.key.fingerprint === "string" && typeof record.key.name === "string" &&
      typeof record.path === "string" && (record.checkedAt === null || typeof record.checkedAt === "number")
    ));
  } catch {
    return {};
  }
}

type SectionId =
  | "appearance"
  | "general"
  | "monitor"
  | "terminal"
  | "directory"
  | "keys"
  | "shortcuts"
  | "about";

const SECTIONS: { id: SectionId; label: string; icon: IconName }[] = [
  { id: "appearance", get label() { return tr("外观"); }, icon: "palette" },
  { id: "general", get label() { return tr("通用"); }, icon: "settings" },
  { id: "monitor", get label() { return tr("监控"); }, icon: "activity" },
  { id: "terminal", get label() { return tr("终端"); }, icon: "terminal" },
  { id: "directory", get label() { return tr("目录"); }, icon: "folder" },
  { id: "keys", get label() { return tr("SSH 密钥"); }, icon: "key" },
  { id: "shortcuts", get label() { return tr("快捷键"); }, icon: "keyboard" },
  { id: "about", get label() { return tr("关于"); }, icon: "info" },
];

const shortcuts = (): [string, string][] => [
  [isMac ? "⌘ K" : "Ctrl K", tr("快速切换主机、会话或终端")],
  [isMac ? "⌘ F" : "Ctrl F", tr("搜索设置")],
  ["Enter", tr("打开选中的连接、确认输入")],
  ["Esc", tr("关闭弹窗或收起补全建议")],
  ["Tab", tr("填入当前补全建议")],
  ["↑ ↓", tr("选择补全建议")],
  [isMac ? "⌘ C" : "Ctrl Shift C", tr("复制终端选中内容")],
  [isMac ? "⌘ V" : "Ctrl V", tr("粘贴到终端")],
  [tr("双击标题栏"), tr("最大化 / 还原窗口")],
];

const pad = (value: number) => String(value).padStart(2, "0");

function cardDropBoundary(list: HTMLElement, x: number, y: number) {
  const bounds = list.getBoundingClientRect();
  if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return undefined;
  const rows = Array.from(list.children);
  const next = rows.findIndex((row) => {
    const rect = row.getBoundingClientRect();
    return y < rect.top + rect.height / 2;
  });
  return next < 0 ? rows.length : next;
}

const formatTime = (ms: number) => {
  const date = new Date(ms);
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}`;
};

interface SettingsPageProps {
  alertHistory: { id: number; title: string; body: string; at: number }[];
  onClearAlerts: () => void;
  updates: UpdateController;
  onInstall: (version: string) => void;
  settings: MonitorSettings;
  onChange: (settings: MonitorSettings) => void;
  theme: Theme;
  resolvedTheme: ResolvedTheme;
  onThemeChange: (theme: Theme) => void;
  closeToBackground: boolean;
  onCloseToBackgroundChange: (enabled: boolean) => void;
  onRequestExit: () => void;
  terminalSettings: TerminalSettings;
  onTerminalChange: (settings: TerminalSettings) => void;
  directoryView: DirectoryView;
  onDirectoryViewChange: (view: DirectoryView) => void;
  /** 部署公钥时可选的目标主机；设置页不负责创建连接。 */
  connections: Connection[];
  /** 导入配置后让 App 重新读一遍连接列表。 */
  onConnectionsReload: () => void;
  onPreferencesRestored: () => void;
  onBack: () => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}

function AlertValue({
  label,
  unit,
  value,
  disabled,
  onChange,
}: {
  label: string;
  unit: string;
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="settings-number">
      <input
        className="input"
        type="number"
        min={1}
        max={100}
        value={draft ?? value}
        disabled={disabled}
        aria-label={tr("{0}阈值", label)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft?.trim() && Number.isFinite(Number(draft))) {
            onChange(Math.min(100, Math.max(1, Number(draft))));
          }
          setDraft(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            event.stopPropagation();
            setDraft(null);
          }
        }}
      />
      <span aria-hidden="true">{unit}</span>
    </div>
  );
}

type BackupImport = { json: string; preferences: ReturnType<typeof readBackupPreferences> };
type SnippetPlan = ReturnType<typeof planSnippetImport>;

function ReviewCommandImport({ plan, busy, onCancel, onImport }: {
  plan: SnippetPlan;
  busy: boolean;
  onCancel: () => void;
  onImport: (choices: SnippetImportChoices) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(() => new Set(plan.additions.slice(0, plan.slots).map((item) => item.id)));
  const [replace, setReplace] = useState(() => new Map<string, Snippet>());
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} className="modal import-review" aria-labelledby="import-commands-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}>
      <header className="modal-head"><h2 id="import-commands-title">{tr("合并常用命令")}</h2></header>
      <div className="modal-body">
        {plan.conflicts.length > 0 && <p>{tr("有")} {plan.conflicts.length} {tr("条命令存在两个版本，请选择要保留的内容。")}</p>}
        {plan.conflicts.map(({ local, backup }) => (
          <fieldset key={local.id} disabled={busy}>
            <legend>{local.name}</legend>
            {[local, backup].map((item, index) => (
              <label key={index}>
                <input type="radio" name={`command-version-${local.id}`}
                  checked={replace.has(local.id) === (index === 1)}
                  onChange={() => setReplace((current) => {
                    const next = new Map(current);
                    if (index === 1) next.set(local.id, local);
                    else next.delete(local.id);
                    return next;
                  })} />
                <span>{index === 0 ? tr("本机") : tr("备份")} · {item.name}<code>{item.command}</code></span>
              </label>
            ))}
          </fieldset>
        ))}
        {plan.additions.length > plan.slots && (
          <fieldset disabled={busy}>
            <legend>{tr("新增命令")}</legend>
            <p className="settings-note">{tr("本机最多保存")} {MAX_SNIPPETS} {tr("条。可新增")} {plan.slots} {tr("条，已选")} {selected.size} {tr("条。")}</p>
            {plan.additions.map((item) => (
              <label key={item.id}>
                <input type="checkbox" checked={selected.has(item.id)} disabled={!selected.has(item.id) && selected.size >= plan.slots}
                  onChange={(event) => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(item.id);
                    else next.delete(item.id);
                    setSelected(next);
                  }} />
                <span>{item.name}<code>{item.command}</code></span>
              </label>
            ))}
          </fieldset>
        )}
      </div>
      <footer className="modal-foot">
        <span className="spacer" />
        <button className="btn small" type="button" disabled={busy} onClick={onCancel}>{tr("取消")}</button>
        <button className="btn primary small" type="button" disabled={busy} onClick={() => onImport({ add: selected, replace })}>
          {busy ? tr("导入中…") : tr("确认导入")}
        </button>
      </footer>
    </dialog>
  );
}

const searchTopics = (): Record<SectionId, string[]> => ({
  appearance: [tr("界面语言"), tr("界面主题"), tr("终端颜色模式")],
  general: [tr("关闭窗口时在后台运行"), tr("系统通知"), tr("退出 Farink")],
  monitor: [tr("前台采样间隔"), tr("网速单位"), tr("告警历史"), tr("监控指标"), tr("工作区卡片顺序"), tr("阈值告警")],
  terminal: [tr("断线重连"), tr("记住终端布局"), tr("新建终端时定位主目录"), tr("选中即复制"), tr("命令记录"), tr("常用命令"), tr("命令补全")],
  directory: [tr("目录视图"), tr("上传排除规则")],
  keys: [tr("本机 SSH 密钥"), tr("生成密钥对")],
  shortcuts: [tr("快捷键")],
  about: [tr("版本"), tr("软件更新"), tr("本机数据"), tr("配置备份"), tr("许可与署名")],
});
const searchAliases = (): Record<string, string> => ({
  [tr("界面语言")]: tr("语言 language 中文 英文 English"),
  [tr("终端颜色模式")]: tr("终端高亮 智能高亮 重点高亮 丰富高亮 彩色文字 输入高亮 命令高亮 自定义关键词 终端配色 终端主题 ANSI 颜色 Dracula One Dark Tokyo Night Nord"),
  [tr("界面主题")]: tr("深色 浅色 亮色 暗色 跟随系统"), [tr("监控指标")]: tr("cpu gpu 内存 磁盘 网络 温度 进程 延迟") + " " + tr("昇腾 NPU"),
  [tr("记住终端布局")]: tr("分屏 标签"), [tr("目录视图")]: tr("文件 sftp 树形"), [tr("上传排除规则")]: tr("文件夹 过滤 忽略 zip"),
  [tr("告警历史")]: tr("清空记录"),
  [tr("常用命令")]: tr("新建命令"),
  [tr("命令补全")]: [tr("添加补全命令"), tr("清空列表")].join(" "),
  [tr("本机 SSH 密钥")]: [tr("刷新"), tr("复制公钥"), tr("检查授权"), tr("部署公钥"), tr("撤销公钥"), tr("删除本机密钥")].join(" "),
  [tr("生成密钥对")]: [tr("密钥类型"), tr("文件名"), tr("私钥口令"), "Ed25519 ECDSA RSA"].join(" "),
  [tr("版本")]: tr("更新日志"),
  [tr("软件更新")]: isHarmony ? tr("华为应用市场") : [tr("自动检查更新 自动下载更新 强制更新 github"), tr("GitHub 发布页")].join(" "),
  [tr("配置备份")]: [tr("导入 导出 恢复"), tr("导出配置"), tr("导入配置")].join(" "),
  [tr("本机数据")]: isHarmony ? tr("隐私 权限 剪贴板 后台运行 文件目录") : tr("隐私"),
});

export function SettingsPage({
  updates, onInstall, alertHistory, onClearAlerts,
  settings,
  onChange,
  theme,
  resolvedTheme,
  onThemeChange,
  closeToBackground,
  onCloseToBackgroundChange,
  onRequestExit,
  terminalSettings,
  onTerminalChange,
  directoryView,
  onDirectoryViewChange,
  connections,
  onConnectionsReload,
  onPreferencesRestored,
  onBack,
  onNotify,
}: SettingsPageProps) {
  const language = useLanguage();
  const [exclusions, setExclusions] = useState(() => readPreference("farink.uploadExclusions") ?? "");
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [jump, setJump] = useState<{ label: string } | null>(null);
  const query = search.trim().toLowerCase();
  const topics = query && searchTopics();
  const aliases = query && searchAliases();
  const matches = topics && aliases ? SECTIONS.flatMap(({ id, label }) => topics[id]
    .filter((name) => [label, name, aliases[name]].join(" ").toLowerCase().includes(query))
    .map((name) => ({ id, label: name, section: label }))) : [];
  const [section, setSection] = useState<SectionId>("appearance");
  const contentRef = useRef<HTMLDivElement>(null);
  const cardGripFocus = useRef<HTMLButtonElement>(null);
  const startCardDrag = usePointerDrag();
  const [cardDrag, setCardDrag] = useState<{
    source: MonitorBlockId;
    boundary?: number;
  } | null>(null);
  const [cardOrderNotice, setCardOrderNotice] = useState("");
  const [version, setVersion] = useState("");
  const releaseNotesRef = useRef<HTMLDialogElement>(null);
  const currentRelease = (isHarmony && HARMONY_RELEASE_NOTES.find((entry) => entry.version === version))
    || RELEASE_NOTES.find((entry) => entry.version === version);
  const release = language === "en" ? currentRelease?.english ?? currentRelease : currentRelease;
  const [completions, setCompletions] = useState(listCompletionCommands);
  const [completionForm, setCompletionForm] = useState<{ command: string; previous?: CompletionCommand } | null>(null);
  const completionFormOpen = completionForm !== null;
  const [completionError, setCompletionError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [kind, setKind] = useState<KeyKind>("ed25519");
  const [newName, setNewName] = useState(KEY_KINDS[0].file);
  const [newComment, setNewComment] = useState("");
  const [newPass, setNewPass] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deploying, setDeploying] = useState<string | null>(null);
  const [keyAction, setKeyAction] = useState<{
    kind: "deploy" | "revoke";
    info: KeyMaterial;
    connectionId: string;
    target: KeyTarget;
    hostName: string;
  } | null>(null);
  const [keyActionBusy, setKeyActionBusy] = useState(false);
  const [keyToDelete, setKeyToDelete] = useState<KeyInfo | null>(null);
  const [deletingKey, setDeletingKey] = useState(false);
  const [keyDeployments, setKeyDeployments] = useState(readKeyDeployments);
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [snippets, setSnippets] = useState<Snippet[]>(readSnippets);
  const [commandForm, setCommandForm] = useState<Snippet | null>(null);
  const commandFormOpen = commandForm !== null;
  const importRef = useRef<HTMLInputElement | null>(null);
  const [pendingImport, setPendingImport] = useState<(BackupImport & { plan: SnippetPlan }) | null>(null);
  const [importBusy, setImportBusy] = useState(false);

  const exportConfig = () => {
    void Promise.resolve().then(() => invoke<string | null>("export_config", {
      preferences: collectBackupPreferences(),
    }))
      .then((path) => {
        if (path) onNotify(tr("已导出到 {0}", path), "success");
      })
      .catch((error) => onNotify(tr("导出失败：{0}", errorMessage(error)), "error"));
  };

  const applyBackup = async ({ json, preferences }: BackupImport, choices?: SnippetImportChoices) => {
    setImportBusy(true);
    try {
      const added = await invoke<number>("import_config", { json });
      setPendingImport(null);
      onConnectionsReload();
      if (preferences) {
        try {
          restoreBackupPreferences(preferences, choices);
          onPreferencesRestored();
          setSnippets(readSnippets());
          setCompletions(listCompletionCommands());
        } catch (error) {
          onNotify(tr("连接已导入，恢复偏好时出错：{0}", errorMessage(error)), "error");
          return;
        }
      }
      onNotify(tr("已导入 {0} 条新连接{1}", added, preferences ? tr("，并恢复备份中的偏好") : ""), "success");
    } catch (error) {
      onNotify(tr("导入失败：{0}", errorMessage(error)), "error");
    } finally {
      setImportBusy(false);
    }
  };

  const importConfig = async (file?: File) => {
    setImportBusy(true);
    try {
      if (file && file.size > MAX_BACKUP_BYTES) throw new Error(tr("备份文件超过 8 MB"));
      const json = file ? await file.text() : await invoke<string | null>("select_config");
      if (json === null) return;
      const preferences = readBackupPreferences(json);
      if (preferences?.snippets) {
        const plan = planSnippetImport(preferences.snippets);
        if (plan.conflicts.length || plan.additions.length > plan.slots) {
          setPendingImport({ json, preferences, plan });
          return;
        }
      }
      await applyBackup({ json, preferences });
    } catch (error) {
      onNotify(tr("导入失败：{0}", errorMessage(error)), "error");
    } finally {
      setImportBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && !event.isComposing && !event.altKey && !event.shiftKey &&
          (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
          event.key.toLowerCase() === "f" && !document.querySelector("dialog[open], [aria-modal=true]")) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (event.isComposing || event.key !== "Escape" || pendingImport || releaseNotesRef.current?.open) return;
      if (keyAction) setKeyAction(null);
      else if (keyToDelete) setKeyToDelete(null);
      else if (commandFormOpen) setCommandForm(null);
      else if (confirmClear) setConfirmClear(false);
      else if (completionFormOpen) setCompletionForm(null);
      else onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [commandFormOpen, completionFormOpen, confirmClear, keyAction, keyToDelete, onBack, pendingImport]);

  useEffect(() => {
    if (!hasNativeHost) return;
    void getVersion()
      .then(setVersion)
      .catch(() => undefined);
  }, []);

  const refreshKeys = useCallback(() => {
    if (!hasNativeHost) return;
    setKeysLoading(true);
    void invoke<KeyInfo[]>("list_key_pairs")
      .then(setKeys)
      .catch((error) => onNotify(tr("读取{0}失败：{1}", isHarmony ? tr("应用密钥库") : " ~/.ssh", errorMessage(error)), "error"))
      .finally(() => setKeysLoading(false));
  }, [onNotify]);

  useEffect(() => {
    if (section === "keys") refreshKeys();
  }, [section, refreshKeys]);

  const targetOf = (name: string) =>
    connections.find((item) => item.id === targets[name])?.id ?? connections[0]?.id ?? "";

  const isDeployed = (key: KeyMaterial, connectionId: string) => {
    const target = connections.find((item) => item.id === connectionId);
    return target ? Boolean(keyDeployments[deploymentId(target, key.fingerprint)]?.checkedAt) : false;
  };

  const saveDeployments = (next: Record<string, KeyDeployment>) => {
    window.localStorage.setItem(KEY_DEPLOYMENTS_KEY, JSON.stringify(next));
    setKeyDeployments(next);
  };

  const updateDeployment = (info: KeyMaterial, target: KeyTarget, report: KeyAuthorization) => {
    const id = deploymentId(target, info.fingerprint);
    const next = { ...keyDeployments };
    if (report.present) {
      const { name, fingerprint, publicKey } = info;
      next[id] = { key: { name, fingerprint, publicKey }, target, path: report.path, checkedAt: Date.now() };
    } else {
      delete next[id];
    }
    try {
      saveDeployments(next);
    } catch {
      setKeyDeployments(next);
      onNotify(tr("服务器操作已完成，本机无法保存部署记录。"), "warn");
    }
  };

  const preserveLegacyDeployment = (info: KeyMaterial) => {
    let legacy: Record<string, unknown>;
    try {
      legacy = JSON.parse(window.localStorage.getItem("farink.key-deployments") ?? "{}") ?? {};
    } catch {
      return;
    }
    const next = { ...keyDeployments };
    let changed = false;
    for (const [id, present] of Object.entries(legacy)) {
      if (present !== true) continue;
      let identity: unknown;
      try { identity = JSON.parse(id); } catch { continue; }
      if (!Array.isArray(identity) || identity[1] !== info.name) continue;
      const connection = connections.find((item) => item.id === identity[0]);
      if (!connection) continue;
      const target = keyTarget(connection);
      const key = deploymentId(target, info.fingerprint);
      if (next[key]) continue;
      const { name, fingerprint, publicKey } = info;
      next[key] = { key: { name, fingerprint, publicKey }, target, path: "", checkedAt: null };
      changed = true;
    }
    if (changed) saveDeployments(next);
  };

  const runKeyAction = (
    action: "inspect" | "deploy" | "revoke", info: KeyMaterial, connectionId: string, target: KeyTarget,
  ) => invoke<KeyAuthorization>("manage_public_key", {
    connectionId, target, publicKey: info.publicKey, fingerprint: info.fingerprint, action,
  });

  const checkKey = async (info: KeyMaterial, connectionId = targetOf(info.name)) => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection || deploying !== null) return;
    setDeploying(info.name);
    try {
      const target = keyTarget(connection);
      const report = await runKeyAction("inspect", info, connectionId, target);
      updateDeployment(info, target, report);
      onNotify(report.present ? tr("服务器上有这条公钥。") : tr("服务器上没有这条公钥。"), "success");
    } catch (error) {
      onNotify(tr("检查公钥失败：") + errorMessage(error), "error");
    } finally {
      setDeploying(null);
    }
  };

  const detachedDeployments = Object.entries(keyDeployments).filter(([, record]) =>
    !keys.some((key) => key.fingerprint === record.key.fingerprint)
  );

  const pickKind = (next: KeyKind) => {
    const known = KEY_KINDS.find((item) => item.id === next);
    setKind(next);
    // A name still matching another type's default follows the new type.
    if (known && (!newName.trim() || KEY_KINDS.some((item) => item.file === newName))) {
      setNewName(known.file);
    }
  };

  const createKey = () => {
    if (!hasNativeHost || creating || !newName.trim()) return;
    setCreating(true);
    void invoke<KeyInfo>("generate_key_pair", {
      kind,
      name: newName,
      comment: newComment,
      passphrase: newPass || null,
    })
      .then((info) => {
        setNewPass("");
        setNewName(KEY_KINDS.some((item) => item.file === info.name)
          ? `${info.name}_2`
          : info.name);
        onNotify(tr("已生成 {0}", info.name), "success");
        refreshKeys();
      })
      .catch((error) => onNotify(tr("生成密钥失败：{0}", errorMessage(error)), "error"))
      .finally(() => setCreating(false));
  };

  const requestKeyAction = (
    kind: "deploy" | "revoke", info: KeyMaterial, connectionId = targetOf(info.name),
  ) => {
    const connection = connections.find((item) => item.id === connectionId);
    if (!connection) {
      onNotify(tr("请选择同一个服务器账号的 SSH 连接。"), "warn");
      return;
    }
    setKeyAction({ kind, info, connectionId, hostName: connection.name, target: keyTarget(connection) });
  };

  const confirmKeyAction = async () => {
    if (!keyAction || keyActionBusy || deploying !== null) return;
    const action = keyAction;
    const label = action.kind === "deploy" ? tr("部署") : tr("撤销");
    setKeyActionBusy(true);
    setDeploying(action.info.name);
    try {
      const report = await runKeyAction(action.kind, action.info, action.connectionId, action.target);
      updateDeployment(action.info, action.target, report);
      onNotify(report.present
        ? tr("服务器已授权这条公钥：") + report.path
        : tr("服务器上已无这条公钥。"), "success");
      setKeyAction(null);
    } catch (error) {
      onNotify(label + tr("公钥失败：") + errorMessage(error), "error");
    } finally {
      setKeyActionBusy(false);
      setDeploying(null);
    }
  };

  const deleteKey = async () => {
    if (!keyToDelete || deletingKey) return;
    const info = keyToDelete;
    setDeletingKey(true);
    try {
      preserveLegacyDeployment(info);
      await invoke("delete_key_pair", { name: info.name });
      setKeyToDelete(null);
      onNotify(tr("已删除本机密钥「{0}」", info.name), "success");
      refreshKeys();
    } catch (error) {
      onNotify(tr("删除密钥失败：{0}", errorMessage(error)), "error");
    } finally {
      setDeletingKey(false);
    }
  };

  const copyKey = (info: KeyInfo) => {
    void writeText(info.publicKey)
      .then(() => onNotify(tr("已复制公钥"), "success"))
      .catch(() => onNotify(tr("复制公钥失败"), "error"));
  };

  const cardOrder = settings.order.filter((id) => !SUB_METRICS.includes(id) && metricVisible(settings, id));
  const metricLabel = (id: MonitorBlockId) => MONITOR_BLOCKS.find((item) => item.id === id)?.label ?? id;

  useLayoutEffect(() => {
    cardGripFocus.current?.focus();
    cardGripFocus.current = null;
  }, [settings.order]);

  const moveCard = (id: MonitorBlockId, to: number) => {
    const from = cardOrder.indexOf(id);
    if (from < 0 || to === from || to < 0 || to >= cardOrder.length) return;
    const cards = [...cardOrder];
    cards.splice(from, 1);
    cards.splice(to, 0, id);
    let index = 0;
    const order = settings.order.map((item) => cardOrder.includes(item) ? cards[index++] : item);
    onChange({ ...settings, order });
    setCardOrderNotice(tr("{0}已移动到第 {1} 位", metricLabel(id), to + 1));
  };

  const dragCard = (event: PointerEvent<HTMLLIElement>, source: MonitorBlockId) => {
    const list = event.currentTarget.parentElement;
    if (!list) return;
    startCardDrag(event, (move) => {
      const boundary = cardDropBoundary(list, move.clientX, move.clientY);
      setCardDrag((current) => current?.source === source && current.boundary === boundary ? current : { source, boundary });
    }, (end) => {
      setCardDrag(null);
      if (!end) return;
      const boundary = cardDropBoundary(list, end.clientX, end.clientY);
      if (boundary === undefined) return;
      const from = cardOrder.indexOf(source);
      moveCard(source, boundary - (from < boundary ? 1 : 0));
    });
  };

  const toggleBlock = (id: MonitorBlockId) => {
    const enabled = new Set(settings.enabled);
    if (enabled.has(id)) {
      enabled.delete(id);
      for (const child of METRIC_CHILDREN[id] ?? []) enabled.delete(child);
    } else {
      enabled.add(id);
      if (SUB_METRICS.includes(id)) {
        const parent = Object.entries(METRIC_CHILDREN)
          .find(([, children]) => children?.includes(id))?.[0] as MonitorBlockId | undefined;
        if (parent) enabled.add(parent);
      }
    }
    onChange({ ...settings, enabled: [...enabled] });
  };

  const completionScopes = new Map(connections.map((connection) => [completionHostKey(connection), connection.name]));
  const completionScope = (hostKey = "") =>
    hostKey ? completionScopes.get(hostKey) || hostKey : tr("所有连接");

  const clearCompletions = () => {
    try {
      clearCompletionCommands();
      setConfirmClear(false);
      onNotify(tr("已清空补全列表"), "success");
    } catch (error) {
      onNotify(tr("清空补全列表失败：{0}", errorMessage(error)), "error");
    }
    setCompletions(listCompletionCommands());
  };

  const removeCompletion = (item: CompletionCommand) => {
    try {
      removeCompletionCommand(item);
      setCompletions(listCompletionCommands());
    } catch (error) {
      onNotify(tr("删除补全命令失败：{0}", errorMessage(error)), "error");
    }
  };

  const openCompletionForm = (previous?: CompletionCommand) => {
    setCompletionError("");
    setCompletionForm({ command: previous?.command ?? "", previous });
  };

  const saveCompletion = () => {
    if (!completionForm) return;
    try {
      if (!saveCompletionCommand(completionForm.command, completionForm.previous)) {
        setCompletionError(tr("请使用单行命令，避免高风险操作或直接写入密码、令牌。"));
        return;
      }
      setCompletions(listCompletionCommands());
      setCompletionForm(null);
    } catch (error) {
      setCompletionError(tr("保存补全命令失败：{0}", errorMessage(error)));
    }
  };

  const updateSnippets = (next: Snippet[]) => {
    try {
      const stored = readStoredSnippets();
      if (JSON.stringify(stored) !== JSON.stringify(snippets)) {
        setSnippets(stored);
        throw new Error(tr("常用命令已在其他窗口修改，已刷新列表，请重新核对"));
      }
      writeSnippets(next);
      setSnippets(next);
      return true;
    } catch (error) {
      onNotify(tr("保存常用命令失败：{0}", errorMessage(error)), "error");
      return false;
    }
  };

  const saveCommand = () => {
    if (!commandForm) return;
    const name = commandForm.name.trim();
    const command = commandForm.command.trim();
    if (!name || !command) return;
    if (!commandForm.id && snippets.length >= MAX_SNIPPETS) return;
    if (commandForm.template && !parameters(command).length) return;
    const group = commandForm.group?.trim();
    const saved = { id: commandForm.id || randomUuid(), name, command,
      ...(group ? { group } : {}), ...(commandForm.template ? { template: true } : {}) };
    const next = commandForm.id
      ? snippets.map((item) => item.id === saved.id ? saved : item)
      : [...snippets, saved];
    if (updateSnippets(next)) setCommandForm(null);
  };

  useLayoutEffect(() => {
    if (!jump) return;
    const elements = contentRef.current?.querySelectorAll<HTMLElement>(".settings-item-title, .settings-card-head h3, h2");
    const title = Array.from(elements ?? []).find((el) => el.textContent?.trim() === jump.label);
    const target = title?.closest<HTMLElement>(".settings-item, .settings-card") ?? title;
    target?.scrollIntoView?.({ block: "center" });
    target?.classList.add("search-hit");
    const timer = window.setTimeout(() => setJump(null), 1900);
    return () => { window.clearTimeout(timer); target?.classList.remove("search-hit"); };
  }, [jump]);

  const openSection = (id: SectionId, label?: string) => {
    setSearch("");
    if (section !== id) {
      setCompletionForm(null);
      setShowPass(false);
      setSection(id);
      contentRef.current?.scrollTo?.(0, 0);
    }
    setJump(label ? { label } : null);
  };
  return (
    <div className="settings-page">
      <header className="settings-head">
        <div className="settings-heading">
          <button className="back-btn" type="button" aria-label={tr("返回")} onClick={onBack}>
            <Icon name="arrowLeft" size={16} />
          </button>
          <h1>{tr("设置")}</h1>
        </div>
        <div className="settings-search" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setSearch("");
        }} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape" && search) {
            event.preventDefault();
            event.stopPropagation();
            searchRef.current?.focus();
            setSearch("");
          }
          if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("input, button"));
            const index = items.indexOf(event.target as HTMLElement);
            const next = (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
            items[next].focus();
          }
        }}>
          <label className="settings-search-field">
            <Icon name="search" size={16} />
            <input ref={searchRef} type="search" placeholder={tr("搜索设置")} aria-label={tr("搜索设置")}
              aria-keyshortcuts={isMac ? "Meta+F" : "Control+F"} value={search}
              onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && matches[0]) openSection(matches[0].id, matches[0].label);
              }} />
            <kbd aria-hidden="true">{isMac ? "⌘ F" : "Ctrl + F"}</kbd>
          </label>
          {query && <div className="settings-matches">
            {!matches.length && <p role="status">{tr("未找到匹配的设置")}</p>}
            {matches.map((result) => <button key={result.label} type="button" onClick={() => openSection(result.id, result.label)}>
              {result.label}<small>{result.section}</small></button>)}
          </div>}
        </div>
      </header>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label={tr("设置分类")}>
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={section === item.id ? "is-on" : ""}
              aria-current={section === item.id}
              onClick={() => openSection(item.id)}
            >
              <Icon name={item.icon} size={15} />
              {item.label}
            </button>
          ))}
        </nav>

        <div className="settings-content" ref={contentRef}>
          <section className="settings-group" aria-labelledby="settings-section-title">
            <h2 id="settings-section-title">{SECTIONS.find((item) => item.id === section)?.label}</h2>

            {section === "appearance" && (
              <>
                <SettingsCard>
                  <SettingsRow label={tr("界面语言")}>
                    <SettingsChoices<Language> label={tr("界面语言")} value={language} onChange={setLanguage}
                      choices={[{ id: "zh-CN", label: "简体中文" }, { id: "en", label: "English" }]} />
                  </SettingsRow>
                  <SettingsRow label={tr("界面主题")}>
                    <SettingsChoices label={tr("界面主题")} choices={THEMES} value={theme} onChange={onThemeChange} />
                  </SettingsRow>
                </SettingsCard>
                <TerminalColorSettings colors={terminalSettings.colors} theme={resolvedTheme}
                  onChange={(colors) => onTerminalChange({ ...terminalSettings, colors })} />
              </>
            )}

            {section === "general" && (
              <SettingsCard>
                <SettingsRow
                  label={tr("关闭窗口时在后台运行")}
                  htmlFor="close-to-background"
                  description={isHarmony ? tr("窗口收起后可从程序坞恢复。系统可能暂停后台会话，传输时会申请后台运行。") : tr("开启后，关闭窗口会保留正在使用的 SSH 会话、传输和隧道。")}
                >
                  <SettingsSwitch
                    id="close-to-background"
                    label={tr("关闭窗口时在后台运行")}
                    checked={closeToBackground}
                    onChange={onCloseToBackgroundChange}
                  />
                </SettingsRow>
                <NotificationSetting />
                <SettingsRow label={tr("退出 Farink")} description={tr("关闭所有连接并结束后台运行。")}>
                  <button className="btn danger" type="button" onClick={onRequestExit}><Icon name="power" size={14} />{tr("退出")}</button>
                </SettingsRow>
              </SettingsCard>
            )}

            {section === "monitor" && (
              <>
                <SettingsCard>
                  <SettingsRow label={tr("前台采样间隔")} description={tr("后台告警每 15 秒采样，连续三次超出阈值才会提醒。")}>
                    <select className="input" aria-label={tr("前台采样间隔")} value={settings.intervalSeconds}
                      onChange={(event) => onChange({ ...settings, intervalSeconds: Number(event.target.value) })}>
                      {[2, 5, 10, 15].map((seconds) => <option key={seconds} value={seconds}>{seconds} {tr("秒")}</option>)}
                    </select>
                  </SettingsRow>
                  <SettingsRow label={tr("网速单位")}>
                    <SettingsChoices
                      label={tr("网速单位")}
                      choices={NET_UNITS}
                      value={settings.netUnit}
                      onChange={(netUnit) => onChange({ ...settings, netUnit })}
                    />
                  </SettingsRow>
                </SettingsCard>
                <SettingsCard title={tr("告警历史")} description={tr("仅保留本次运行中最近 100 条主机告警，退出后清空。")}>
                  <SettingsRow label={alertHistory.length ? tr("共 ") + alertHistory.length + tr(" 条") : tr("暂无告警")}>
                    <button className="btn danger" disabled={!alertHistory.length} onClick={onClearAlerts}><Icon name="trash" size={14} />{tr("清空记录")}</button>
                  </SettingsRow>
                  {alertHistory.length > 0 && <div className="monitor-alert-history">{alertHistory.map((item) =>
                    <SettingsRow key={item.id} label={item.title} description={item.body}>
                      <time>{new Date(item.at).toLocaleString(language)}</time>
                    </SettingsRow>)}</div>}
                </SettingsCard>
                <SettingsCard title={tr("监控指标")} description={tr("子指标会自动开启对应的主卡片。")}>
                  <div className="settings-metrics">
                    {MONITOR_GROUPS.map((group) => {
                      const rootMetrics = group.ids.filter((id) => !SUB_METRICS.includes(id));
                      const parent = rootMetrics.find((id) => (METRIC_CHILDREN[id]?.length ?? 0) > 0);
                      const children = parent ? METRIC_CHILDREN[parent] ?? [] : [];
                      const standalone = group.ids.filter((id) => id !== parent && !children.includes(id));
                      return (
                        <section className="settings-metric-section" key={group.label} aria-label={tr("{0}监控指标", group.label)}>
                          <header className="settings-metric-section-head">
                            {parent ? (
                              <label className="settings-metric-parent">
                                <input
                                  type="checkbox"
                                  checked={settings.enabled.includes(parent)}
                                  onChange={() => toggleBlock(parent)}
                                />
                                <span>{group.label}</span>
                              </label>
                            ) : <h4>{group.label}</h4>}
                          </header>
                          <div className="settings-metric-options">
                            {[...children, ...standalone].map((id) => {
                              const checked = settings.enabled.includes(id);
                              return (
                                <label className={`settings-metric-child${checked ? " is-enabled" : ""}`} key={id}>
                                  <input type="checkbox" checked={checked} onChange={() => toggleBlock(id)} />
                                  <span>{metricLabel(id)}</span>
                                </label>
                              );
                            })}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                </SettingsCard>
                <SettingsCard title={tr("工作区卡片顺序")} description={cardOrder.length ? tr("仅排列已选主卡片。拖动手柄或使用 ↑ / ↓ 调整顺序。") : tr("请先在上方选择监控指标。")}>
                  <ol className="settings-order" data-drop-end={cardDrag?.boundary === cardOrder.length || undefined}>
                    {cardOrder.map((id, index) => (
                      <li
                        key={id}
                        className={cardDrag?.source === id ? "is-dragging" : undefined}
                        data-drop={cardDrag?.boundary === index || undefined}
                        onPointerDown={(event) => dragCard(event, id)}
                      >
                        <span>{metricLabel(id)}</span>
                        <button
                          className="icon-btn small settings-order-grip"
                          type="button"
                          aria-label={tr("调整{0}的顺序", metricLabel(id))}
                          aria-keyshortcuts="ArrowUp ArrowDown"
                          title={tr("拖动排序，也可用 ↑ / ↓")}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                            event.preventDefault();
                            const to = index + (event.key === "ArrowUp" ? -1 : 1);
                            if (to < 0 || to >= cardOrder.length) return;
                            cardGripFocus.current = event.currentTarget;
                            moveCard(id, to);
                          }}
                        >
                          <Icon name="grip" size={17} />
                        </button>
                      </li>
                    ))}
                  </ol>
                  <output className="settings-order-notice">{cardOrderNotice}</output>
                </SettingsCard>
                <SettingsCard title={tr("阈值告警")} description={tr("指标连续 3 次超过阈值时提醒。同一项告警至少间隔 5 分钟。")}>
                  {ALERTS.map((alert) => {
                    const rule = settings.alerts[alert.id];
                    const update = (patch: Partial<typeof rule>) => onChange({
                      ...settings,
                      alerts: { ...settings.alerts, [alert.id]: { ...rule, ...patch } },
                    });
                    return (
                      <SettingsRow key={alert.id} label={alert.label} htmlFor={`alert-${alert.id}`}>
                        <div className="settings-inline-actions">
                          <AlertValue
                            label={alert.label}
                            unit={alert.unit}
                            value={rule.value}
                            disabled={!rule.enabled}
                            onChange={(value) => update({ value })}
                          />
                          <SettingsSwitch
                            id={`alert-${alert.id}`}
                            label={tr("{0}告警", alert.label)}
                            checked={rule.enabled}
                            onChange={(enabled) => update({ enabled })}
                          />
                        </div>
                      </SettingsRow>
                    );
                  })}
                </SettingsCard>
              </>
            )}

            {section === "terminal" && (
              <>
                <SettingsCard title={tr("会话")}>
                  {([
                    ["autoReconnect", tr("断线重连"), tr("网络中断后自动重连，最多 5 次。")],
                    ["resumeSession", tr("记住终端布局"), tr("手动连接主机后恢复上次的终端标签和分屏。")],
                    ["startInHome", tr("新建终端时定位主目录"), tr("新建终端时，左侧目录面板会回到远程用户的主目录。")],
                    ["copyOnSelect", tr("选中即复制"), tr("松开鼠标时自动复制选中的终端文字。")],
                    ["shellIntegration", tr("命令记录"), tr("记录当前终端的命令、输出、耗时和退出码。适用于新打开的 Bash 4.4+ 或 Zsh 终端。")],
                  ] as const).map(([key, label, description]) => (
                    <SettingsRow key={key} label={label} description={description} htmlFor={`terminal-${key}`}>
                      <SettingsSwitch
                        id={`terminal-${key}`}
                        label={label}
                        checked={terminalSettings[key]}
                        onChange={(checked) => onTerminalChange({ ...terminalSettings, [key]: checked })}
                      />
                    </SettingsRow>
                  ))}
                </SettingsCard>

                <SettingsCard
                  title={tr("常用命令")}
                  description={snippets.length >= MAX_SNIPPETS
                    ? tr("已达到 {0} 条命令的上限。", MAX_SNIPPETS)
                    : tr("在终端工具栏打开「常用命令」，并在当前终端运行。")}
                  actions={
                    <button
                      className="btn primary"
                      type="button"
                      disabled={snippets.length >= MAX_SNIPPETS}
                      onClick={() => setCommandForm({ id: "", name: "", command: "" })}
                    >
                      <Icon name="plus" size={14} />
                      {tr("新建命令")}
                    </button>
                  }
                >
                  {snippets.length === 0 ? (
                    <p className="settings-empty">{tr("还没有常用命令。")}</p>
                  ) : (
                    <ul className="settings-snippets">
                      {snippets.map((item) => (
                        <li key={item.id}>
                          <span>{item.group && item.group + " / "}{item.name}</span>
                          <code title={item.command}>{item.command}</code>
                          <div className="settings-snippet-actions">
                            <button
                              className="icon-btn small"
                              type="button"
                              title={tr("编辑命令")}
                              aria-label={tr("编辑 {0}", item.name)}
                              onClick={() => setCommandForm({ ...item })}
                            >
                              <Icon name="edit" size={14} />
                            </button>
                            <button
                              className="icon-btn small is-destructive"
                              type="button"
                              title={tr("删除命令")}
                              aria-label={tr("删除 {0}", item.name)}
                              onClick={() => updateSnippets(snippets.filter((snippet) => snippet.id !== item.id))}
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </SettingsCard>

                <SettingsCard
                  title={tr("命令补全")}
                  description={tr("输入命令开头查看建议。按 Tab 填入选中项，默认选中第一条。没有建议时由远端 Shell 补全。")}
                  actions={
                    <div className="settings-inline-actions">
                      {completions.length > 0 && (
                        <button
                          className="btn danger"
                          type="button"
                          onClick={() => setConfirmClear(true)}
                        >
                          <Icon name="trash" size={14} />{tr("清空列表")}
                        </button>
                      )}
                      <button className="btn primary" type="button" onClick={() => openCompletionForm()}>
                        <Icon name="plus" size={14} />
                        {tr("添加补全命令")}
                      </button>
                    </div>
                  }
                >
                  {completions.length === 0 ? (
                    <p className="settings-empty">{tr("还没有保存的命令。")}</p>
                  ) : (
                    <ul className="settings-snippets settings-completions">
                      {completions.map((item) => (
                        <li key={`${item.hostKey}\u0000${item.command}`}>
                          <div className="completion-command">
                            <code>{item.command}</code>
                            <span>{completionScope(item.hostKey)}</span>
                          </div>
                          <div className="settings-snippet-actions">
                            <button
                              className="icon-btn small"
                              type="button"
                              title={tr("编辑补全命令")}
                              aria-label={tr("编辑补全命令 {0}", item.command)}
                              onClick={() => openCompletionForm(item)}
                            >
                              <Icon name="edit" size={14} />
                            </button>
                            <button
                              className="icon-btn small is-destructive"
                              type="button"
                              title={tr("删除补全命令")}
                              aria-label={tr("删除补全命令 {0}", item.command)}
                              onClick={() => removeCompletion(item)}
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </SettingsCard>
              </>
            )}

            {section === "directory" && (
              <SettingsCard>
                <SettingsRow
                  label={tr("目录视图")}
                  description={tr("树形保留服务器的目录结构，连接后展开到主目录。逐层浏览只显示当前目录的内容。")}
                >
                  <SettingsChoices
                    label={tr("目录视图")}
                    choices={DIRECTORY_VIEWS}
                    value={directoryView}
                    onChange={onDirectoryViewChange}
                  />
                </SettingsRow>
                <SettingsRow label={tr("上传排除规则")} htmlFor="upload-exclusions"
                  description={tr("仅对上传目录的子项生效，含 ZIP 压缩。用逗号分隔名称或 *.后缀，区分大小写，留空则全部上传。")}>
                  <input id="upload-exclusions" className="input" placeholder=".git, node_modules, *.log"
                    value={exclusions} maxLength={512} onChange={(event) => {
                      setExclusions(event.target.value);
                      writePreference("farink.uploadExclusions", event.target.value || null);
                    }} />
                </SettingsRow>
              </SettingsCard>
            )}

            {section === "keys" && (
              <>
                <SettingsCard
                  title={tr("本机 SSH 密钥")}
                  description={tr("复制公钥，或选择一台已保存的服务器进行部署。")}
                  actions={
                    <button className="btn" type="button" onClick={refreshKeys} disabled={!hasNativeHost || keysLoading}>
                      <Icon name="refresh" size={13} />
                      {keysLoading ? tr("读取中…") : tr("刷新")}
                    </button>
                  }
                >
                  {keys.length === 0 ? (
                    <p className="settings-empty">{keysLoading ? tr("正在读取密钥…") : tr("还没有可识别的密钥对。")}</p>
                  ) : (
                    <ul className="keys-table">
                      {keys.map((info) => {
                        const target = targetOf(info.name);
                        const deployed = isDeployed(info, target);
                        const unavailable = !hasNativeHost || !target || deploying !== null;
                        return (
                          <li className="keys-row" key={info.name}>
                            <div className="keys-heading">
                              <div className="keys-main">
                                <div className="keys-top">
                                  <Icon name="key" size={15} />
                                  <strong className="keys-name mono" title={info.path}>{info.name}</strong>
                                  <span className="keys-algo">{info.algorithm}</span>
                                  {info.protected && <span className="keys-lock"><Icon name="lock" size={11} />{tr("口令保护")}</span>}
                                </div>
                                <div className="keys-meta">
                                  <span className="keys-fp mono" title={info.fingerprint}>{info.fingerprint}</span>
                                  {info.comment && <span className="keys-comment" title={info.comment}>{info.comment}</span>}
                                </div>
                              </div>
                              <div className="keys-file-actions">
                                <button className="icon-btn" type="button" title={tr("复制公钥")}
                                  aria-label={tr("复制 {0} 的公钥", info.name)} onClick={() => copyKey(info)}>
                                  <Icon name="copy" size={14} />
                                </button>
                                <button className="icon-btn is-destructive" type="button" title={tr("删除本机密钥")}
                                  aria-label={tr("删除本机密钥 {0}", info.name)} disabled={!hasNativeHost || deletingKey}
                                  onClick={() => setKeyToDelete(info)}>
                                  <Icon name="trash" size={14} />
                                </button>
                              </div>
                            </div>
                            <div className="keys-server">
                              <label className="keys-server-target">
                                <span>{tr("服务器")}</span>
                                <select className="input" value={target} aria-label={tr("选择部署 {0} 公钥的主机", info.name)}
                                  disabled={!connections.length}
                                  onChange={(event) => setTargets((current) => ({ ...current, [info.name]: event.target.value }))}>
                                  {!connections.length && <option value="">{tr("没有已保存的连接")}</option>}
                                  {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                                </select>
                              </label>
                              {deployed && <span className="keys-authorized"><Icon name="check" size={12} />{tr("已授权")}</span>}
                              <div className="keys-server-actions">
                                <button className="btn" type="button" disabled={unavailable} onClick={() => void checkKey(info)}>
                                  <Icon name="shield" size={14} />{deploying === info.name && !keyActionBusy ? tr("检查中…") : tr("检查授权")}
                                </button>
                                <button className={`btn ${deployed ? "danger" : "primary"}`} type="button" disabled={unavailable}
                                  onClick={() => requestKeyAction(deployed ? "revoke" : "deploy", info)}>
                                  <Icon name={deployed ? "minus" : "key"} size={14} />{deployed ? tr("撤销公钥") : tr("部署公钥")}
                                </button>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </SettingsCard>
                {!keysLoading && detachedDeployments.length > 0 && (
                  <SettingsCard title={tr("远端公钥记录")} description={tr("本机密钥已删除，仍可检查或撤销服务器上的授权。")}>
                    <ul className="keys-table">
                      {detachedDeployments.map(([id, record]) => {
                        const connection = connections.find((item) => accountId(item) === accountId(record.target));
                        const disabled = !hasNativeHost || !connection || deploying !== null;
                        return (
                          <li className="keys-row" key={id}>
                            <div className="keys-heading">
                              <div className="keys-main">
                                <div className="keys-top">
                                  <Icon name="server" size={15} />
                                  <strong className="keys-name mono">{record.key.name}</strong>
                                  <span className="keys-algo">{record.target.username}@{record.target.host}:{record.target.port}</span>
                                </div>
                                <div className="keys-meta">
                                  <span className="keys-fp mono" title={record.key.fingerprint}>{record.key.fingerprint}</span>
                                  <span className="keys-comment" title={record.path}>
                                    {!connection ? tr("需要同一服务器账号的连接") : record.checkedAt ? tr("上次确认 ") + formatTime(record.checkedAt) : tr("待核对")}
                                  </span>
                                </div>
                              </div>
                              <div className="keys-server-actions">
                                <button className="btn" type="button" disabled={disabled}
                                  onClick={() => { if (connection) void checkKey(record.key, connection.id); }}>
                                  <Icon name="shield" size={14} />{tr("检查授权")}
                                </button>
                                <button className="btn danger" type="button" disabled={disabled}
                                  onClick={() => { if (connection) requestKeyAction("revoke", record.key, connection.id); }}>
                                  <Icon name="minus" size={14} />{tr("撤销公钥")}
                                </button>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </SettingsCard>
                )}
                <SettingsCard title={tr("生成密钥对")}>
                  <form className="keys-form" onSubmit={(event) => { event.preventDefault(); createKey(); }}>
                    <SettingsRow label={tr("密钥类型")} description={KEY_KINDS.find((item) => item.id === kind)?.hint}>
                      <SettingsChoices label={tr("密钥类型")} choices={KEY_KINDS} value={kind} onChange={pickKind} />
                    </SettingsRow>
                    <div className="keys-form-fields">
                      <label className="field" htmlFor="key-name">
                        <span className="settings-item-title">{tr("文件名")}</span>
                        <input id="key-name" className="input mono" value={newName}
                          placeholder={KEY_KINDS.find((item) => item.id === kind)?.file}
                          onChange={(event) => setNewName(event.target.value)} />
                      </label>
                      <label className="field" htmlFor="key-comment">
                        <span className="settings-item-title">{tr("备注")}</span>
                        <input id="key-comment" className="input" value={newComment} placeholder={tr("选填")}
                          onChange={(event) => setNewComment(event.target.value)} />
                      </label>
                      <div className="field keys-passphrase-field">
                        <label className="settings-item-title" htmlFor="key-passphrase">{tr("私钥口令")}</label>
                        <span className="input-affix">
                          <input id="key-passphrase" className="input" type={showPass ? "text" : "password"}
                            autoComplete="new-password" value={newPass} placeholder={tr("选填")}
                            onChange={(event) => setNewPass(event.target.value)} />
                          <button className="input-eye" type="button" aria-label={showPass ? tr("隐藏口令") : tr("显示口令")}
                            onClick={() => setShowPass((value) => !value)}>
                            <Icon name={showPass ? "eyeOff" : "eye"} size={15} />
                          </button>
                        </span>
                        <p className="settings-note">{tr("填写口令可加密本机私钥。")}</p>
                      </div>
                    </div>
                    <footer className="keys-form-footer">
                      <button className="btn primary" type="submit" disabled={!hasNativeHost || creating || !newName.trim()}>
                        <Icon name="key" size={14} />{creating ? tr("生成中…") : tr("生成密钥对")}
                      </button>
                    </footer>
                  </form>
                </SettingsCard>
              </>
            )}

            {section === "shortcuts" && (
              <SettingsCard>
                <dl className="shortcut-table">
                  {shortcuts().map(([key, action]) => (
                    <div className="settings-item" key={key}>
                      <dt className="settings-item-title">{action}</dt>
                      <dd className="settings-control"><kbd className="shortcut-key">{key}</kbd></dd>
                    </div>
                  ))}
                </dl>
              </SettingsCard>
            )}

            {section === "about" && (
              <SettingsCard>
                <SettingsRow label={tr("版本")}>
                  <div className="settings-inline-actions">
                    <span className="settings-value mono">{version || "—"}</span>
                    <button className="btn" type="button" aria-haspopup="dialog"
                      onClick={() => releaseNotesRef.current?.showModal()}>
                      <Icon name="list" size={14} />{tr("更新日志")}
                    </button>
                  </div>
                </SettingsRow>
                {isHarmony ? <SettingsRow label={tr("软件更新")} description={tr("请在华为应用市场中检查和安装更新。")}>
                  <span className="settings-value">{tr("华为应用市场")}</span>
                </SettingsRow> : <SettingsRow label={tr("软件更新")} description={
                  updates.enabled !== false && <div className="update-settings">
                    <div role="status"><UpdateSummary controller={updates} /></div>
                    {!!updates.lastCheck && !updates.checking && !updates.update && (
                      <span>{tr("上次检查 ")}{new Date(updates.lastCheck).toLocaleString(language)}</span>
                    )}
                  </div>
                }>
                  <UpdateActions controller={updates} onInstall={onInstall} />
                </SettingsRow>}
                <SettingsRow label={tr("本机数据")} description={<>
                  {tr("连接和终端设置保存在本机。")}{" "}
                  {tr("密码和私钥口令由系统凭据管理器保存。")}{" "}
                  {isHarmony
                    ? tr("连接配置和 SSH 密钥保存在 Farink 的应用目录。")
                    : <>{tr("连接使用本机的")} <code>~/.ssh/config</code>{tr("。")}</>}
                  {isHarmony && <details className="settings-license">
                    <summary>{tr("隐私与权限说明")}</summary>
                    <p className="settings-value">{tr("终端、文件传输和监控会连接你指定的服务器。应用在本机保存连接记录、传输队列和未保存的文件草稿。")}</p>
                    <p className="settings-value">{tr("粘贴时需要读取剪贴板。授权后可以访问下载、文档和桌面目录。文件传输时会申请后台运行，任务结束后释放。")}</p>
                    <p className="settings-value">{tr("系统通知和终端日志默认关闭。通知不含主机名、文件名或命令。日志仅在手动开始后记录，导出文件可能包含敏感信息。")}</p>
                    <p className="settings-value">{tr("导出的备份可能包含主机地址、用户名和命令，分享前请检查内容。")}</p>
                  </details>}
                </>} />
                <SettingsRow label={tr("配置备份")} description={tr("备份连接、常用命令、补全和应用偏好。自动跳过识别到明文凭据的命令。登录凭据和私钥文件仅保存在本机。")}>
                  <div className="settings-inline-actions">
                    <button className="btn" type="button" onClick={exportConfig} disabled={!hasNativeHost}>
                      <Icon name="download" size={14} />{tr("导出配置")}
                    </button>
                    <button className="btn" type="button" onClick={() => {
                      if (isHarmony) void importConfig();
                      else importRef.current?.click();
                    }} disabled={!hasNativeHost || importBusy || !!pendingImport}>
                      <Icon name="upload" size={14} />{tr("导入配置")}
                    </button>
                    <input
                      ref={importRef}
                      type="file"
                      accept="application/json,.json"
                      hidden
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = "";
                        if (file) void importConfig(file);
                      }}
                    />
                  </div>
                </SettingsRow>
                <SettingsRow label={tr("许可与署名")} description={<>
                  <p className="settings-value">{tr("HarmonyOS Sans 字体 © 2021 Huawei Device Co., Ltd.，适用 HarmonyOS Sans Fonts License Agreement。")}</p>
                  <details className="settings-license">
                    <summary>Farink · Apache-2.0</summary>
                    <pre tabIndex={0}>{projectNotice.trimEnd()}{"\n\n"}{projectLicense}</pre>
                  </details>
                  <details className="settings-license">
                    <summary>{tr("HarmonyOS Sans 字体许可")}</summary>
                    <pre tabIndex={0}>{fontLicense.replace(/\0+$/, "").trimEnd()}</pre>
                  </details>
                  {!isHarmony && <details className="settings-license">
                    <summary>GitHub Octicons · MIT</summary>
                    <pre tabIndex={0}>{octiconsLicense.trimEnd()}</pre>
                  </details>}
                  <DependencyNotices />
                </>} />
              </SettingsCard>
            )}
          </section>
        </div>
      </div>

      {section === "about" && (
        <dialog ref={releaseNotesRef} className="modal release-notes-dialog" aria-labelledby="release-notes-title">
          <header className="modal-head">
            <h2 id="release-notes-title">{version ? tr("{0} 更新日志", version) : tr("更新日志")}</h2>
            <button className="icon-btn" type="button" aria-label={tr("关闭更新日志")}
              onClick={() => releaseNotesRef.current?.close()}>
              <Icon name="close" size={16} />
            </button>
          </header>
          <div className="modal-body release-notes-content" tabIndex={0} role="region" aria-label={tr("当前版本改动")}>
            {release ? (
              <>
                {release.summary && <p className="release-notes-summary">{release.summary}</p>}
                <ul>
                  {release.changes.map((change) => <li key={change}>{change}</li>)}
                </ul>
              </>
            ) : <p>{tr("暂无当前版本的更新日志。")}</p>}
          </div>
        </dialog>
      )}

      {pendingImport && (
        <ReviewCommandImport plan={pendingImport.plan} busy={importBusy} onCancel={() => setPendingImport(null)}
          onImport={(choices) => void applyBackup(pendingImport, choices)} />
      )}

      {keyAction && (
        <div className="overlay">
          <section className="modal prompt-modal" role="dialog" aria-modal="true" aria-labelledby="key-action-title">
            <header className="modal-head">
              <h2 id="key-action-title">{keyAction.kind === "deploy" ? tr("部署公钥") : tr("撤销公钥")}</h2>
              <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={() => setKeyAction(null)} disabled={keyActionBusy}>
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body">
              {keyAction.kind === "deploy" ? (
                <p className="credential-desc">
                  {tr("将把")} <code>{keyAction.info.name}.pub</code> {tr("添加到「")}{keyAction.hostName}{tr("」的")} <code>~/.ssh/authorized_keys</code>{tr("。私钥不会上传；部署完成后可以从这里撤销。")}
                </p>
              ) : (
                <p className="credential-desc">
                  {tr("将从「")}{keyAction.hostName}{tr("」的")} <code>authorized_keys</code> {tr("中删除这条公钥。其它密钥不受影响；若这是该主机唯一可用的登录方式，撤销后将无法再用它登录。")}
                </p>
              )}
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn small" type="button" onClick={() => setKeyAction(null)} disabled={keyActionBusy}>{tr("取消")}</button>
              <button
                className={`btn small ${keyAction.kind === "revoke" ? "danger" : "primary"}`}
                type="button"
                onClick={() => void confirmKeyAction()}
                disabled={keyActionBusy}
              >
                {keyActionBusy ? (keyAction.kind === "deploy" ? tr("部署中…") : tr("撤销中…")) : (keyAction.kind === "deploy" ? tr("确认部署") : tr("确认撤销"))}
              </button>
            </footer>
          </section>
        </div>
      )}

      {keyToDelete && (
        <div className="overlay">
          <section className="modal prompt-modal" role="dialog" aria-modal="true" aria-labelledby="delete-key-title">
            <header className="modal-head">
              <h2 id="delete-key-title">{tr("删除本机密钥？")}</h2>
              <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={() => setKeyToDelete(null)} disabled={deletingKey}>
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body">
              <p className="credential-desc">
                {tr("将永久删除本机")} <code>~/.ssh/{keyToDelete.name}</code> {tr("和对应的公钥文件。可以在「远端公钥记录」里撤销已确认的服务器授权。")}
              </p>
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn small" type="button" onClick={() => setKeyToDelete(null)} disabled={deletingKey}>{tr("取消")}</button>
              <button className="btn danger small" type="button" onClick={() => void deleteKey()} disabled={deletingKey}>
                {deletingKey ? tr("删除中…") : tr("删除本机文件")}
              </button>
            </footer>
          </section>
        </div>
      )}

      {commandForm && (
        <div className="overlay">
          <form
            className="modal saved-command-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="saved-command-title"
            onSubmit={(event) => {
              event.preventDefault();
              saveCommand();
            }}
          >
            <header className="modal-head">
              <h2 id="saved-command-title">{commandForm.id ? tr("编辑命令") : tr("新建命令")}</h2>
              <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={() => setCommandForm(null)}>
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body saved-command-fields">
              <label className="field">
                <span className="field-label">{tr("名称")}</span>
                <input
                  className="input"
                  autoFocus
                  required
                  value={commandForm.name}
                  placeholder={tr("例如：查看磁盘用量")}
                  onChange={(event) => setCommandForm({ ...commandForm, name: event.target.value })}
                />
              </label>
              <label className="field">
                <span className="field-label">{tr("命令分组")}</span>
                <input className="input" list="snippet-groups" maxLength={40} value={commandForm.group ?? ""}
                  placeholder={tr("选填")} onChange={(event) => setCommandForm({ ...commandForm, group: event.target.value })} />
                <datalist id="snippet-groups">{[...new Set(snippets.map((item) => item.group))].map((group) =>
                  group && <option key={group} value={group} />)}</datalist>
              </label>
              <label className="field">
                <span className="field-label">{tr("命令")}</span>
                <textarea
                  className="input"
                  rows={3}
                  required
                  spellCheck={false}
                  value={commandForm.command}
                  placeholder={tr("例如：df -h")}
                  onChange={(event) => setCommandForm({ ...commandForm, command: event.target.value })}
                />
              </label>
              <label className="field-label">
                <input type="checkbox" checked={!!commandForm.template}
                  onChange={(event) => setCommandForm({ ...commandForm, template: event.target.checked })} />
                {" "}{tr("运行前填写参数")}
              </label>
              {commandForm.template && <p className="form-note">
                {tr("使用单行命令，例如 tail -n {{lines}} -- {{file}}。参数以空格分隔，无需引号。")}
                {!parameters(commandForm.command).length && <strong> {tr("请检查参数格式，最多 12 个参数。")}</strong>}
              </p>}
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn small" type="button" onClick={() => setCommandForm(null)}>{tr("取消")}</button>
              <button className="btn primary small" type="submit" disabled={!commandForm.name.trim() || !commandForm.command.trim() || (!!commandForm.template && !parameters(commandForm.command).length)}>
                {tr("保存命令")}
              </button>
            </footer>
          </form>
        </div>
      )}

      {completionForm && (
        <div className="overlay">
          <form
            className="modal saved-command-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="completion-command-title"
            onSubmit={(event) => {
              event.preventDefault();
              saveCompletion();
            }}
          >
            <header className="modal-head">
              <h2 id="completion-command-title">{completionForm.previous ? tr("编辑补全命令") : tr("添加补全命令")}</h2>
              <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={() => setCompletionForm(null)}>
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body saved-command-fields">
              <label className="field">
                <span className="field-label">{tr("命令")}</span>
                <input
                  className="input"
                  autoFocus
                  required
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={COMPLETION_COMMAND_LIMIT}
                  value={completionForm.command}
                  placeholder={tr("例如 ls -lah")}
                  onChange={(event) => {
                    setCompletionForm({ ...completionForm, command: event.target.value });
                    setCompletionError("");
                  }}
                />
              </label>
              <p className="settings-note">{tr("适用范围 ·")} {completionScope(completionForm.previous?.hostKey)}</p>
              {completionError && <p className="settings-note danger-text" role="alert">{completionError}</p>}
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn small" type="button" onClick={() => setCompletionForm(null)}>{tr("取消")}</button>
              <button className="btn primary small" type="submit" disabled={!completionForm.command.trim()}>
                {tr("保存")}
              </button>
            </footer>
          </form>
        </div>
      )}

      {confirmClear && (
        <div className="overlay">
          <section className="modal prompt-modal" role="dialog" aria-modal="true" aria-label={tr("清空补全列表")}>
            <header className="modal-head">
              <h2>{tr("清空补全列表")}</h2>
              <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={() => setConfirmClear(false)}>
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body">
              <p className="credential-desc">
                {tr("将删除手动添加和自动收集的补全命令。")}
              </p>
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button className="btn small" type="button" onClick={() => setConfirmClear(false)}>
                {tr("取消")}
              </button>
              <button className="btn danger small" type="button" onClick={clearCompletions}>
                {tr("清空")}
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}
