import { getLanguage, setLanguage, tr } from "./i18n.ts";
import { containsCommandCredential, listCompletionCommands, mergeCompletionBackup } from "./commandHistory.ts";
import { readDirectoryFilter } from "./directoryFilter.ts";
import { readDirectoryView, readMonitorSettings, readTerminalSettings, readTheme } from "./settings.ts";
import { MAX_SNIPPETS, parseSnippets, readStoredSnippets, writeSnippets, type Snippet } from "./snippets.ts";

const settingsReaders = {
  "farink.theme": readTheme,
  "farink.language": getLanguage,
  "farink.monitor": () => JSON.stringify(readMonitorSettings()),
  "farink.terminal": () => JSON.stringify(readTerminalSettings()),
  "farink.directory.filter": () => JSON.stringify(readDirectoryFilter()),
  "farink.directory.view": readDirectoryView,
  "farink.snippets": () => JSON.stringify(readStoredSnippets().filter((item) => !containsCommandCredential(item.command))),
};

export const MAX_BACKUP_BYTES = 8 * 1024 * 1024;

export function collectBackupPreferences() {
  return {
    settings: Object.fromEntries(Object.entries(settingsReaders).map(([key, read]) => [key, read()])),
    completion: listCompletionCommands(),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readBackupPreferences(json: string) {
  const backup: unknown = JSON.parse(json);
  if (Array.isArray(backup)) return null;
  if (!isObject(backup) || backup.version !== 1 || !Array.isArray(backup.connections) ||
      !isObject(backup.preferences) || !isObject(backup.preferences.settings) ||
      !Array.isArray(backup.preferences.completion)) {
    throw new Error(tr("不支持此备份格式"));
  }
  const { settings, completion } = backup.preferences;
  const values = new Map<string, string>();
  let snippets: Snippet[] | undefined;
  for (const key of Object.keys(settingsReaders)) {
    const value = settings[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new Error(tr("备份中的设置格式不正确"));
    if (key === "farink.language") {
      if (value !== "zh-CN" && value !== "en") throw new Error(tr("备份中的设置值无效"));
    } else if (key === "farink.theme" || key === "farink.directory.view") {
      const choices = key === "farink.theme" ? ["dark", "light", "system"] : ["tree", "level"];
      if (!choices.includes(value)) throw new Error(tr("备份中的设置值无效"));
    } else if (key === "farink.snippets") {
      const parsed: unknown = JSON.parse(value);
      if (!Array.isArray(parsed)) throw new Error(tr("备份中的常用命令格式不正确"));
      snippets = parseSnippets(parsed).filter((item) => !containsCommandCredential(item.command));
      continue;
    } else {
      const parsed: unknown = JSON.parse(value);
      if (!isObject(parsed)) {
        throw new Error(tr("备份中的设置格式不正确"));
      }
    }
    values.set(key, value);
  }
  return { values, completion, snippets };
}

const sameSnippet = (a: Snippet, b: Snippet) => a.name === b.name && a.command === b.command &&
  a.group === b.group && !!a.template === !!b.template;

export function planSnippetImport(incoming: Snippet[], local = readStoredSnippets()) {
  const existing = new Map(local.map((item) => [item.id, item]));
  const additions: Snippet[] = [];
  const conflicts: { local: Snippet; backup: Snippet }[] = [];
  for (const backup of new Map(incoming.map((item) => [item.id, item])).values()) {
    const current = existing.get(backup.id);
    if (!current) additions.push(backup);
    else if (!sameSnippet(current, backup) && !containsCommandCredential(current.command)) {
      conflicts.push({ local: current, backup });
    }
  }
  return { additions, conflicts, slots: Math.max(0, MAX_SNIPPETS - local.length) };
}

export interface SnippetImportChoices {
  add: ReadonlySet<string>;
  // Only replace the local version the user actually reviewed.
  replace: ReadonlyMap<string, Snippet>;
}

export function restoreBackupPreferences(
  backup: NonNullable<ReturnType<typeof readBackupPreferences>>, choices?: SnippetImportChoices,
) {
  if (backup.snippets) {
    const local = readStoredSnippets();
    const { additions, conflicts, slots } = planSnippetImport(backup.snippets, local);
    const replacements = new Map<string, Snippet>();
    for (const conflict of conflicts) {
      const approved = choices?.replace.get(conflict.local.id);
      if (approved && sameSnippet(approved, conflict.local)) replacements.set(conflict.local.id, conflict.backup);
    }
    const added = additions.filter((item) => !choices || choices.add.has(item.id)).slice(0, slots);
    if (added.length || replacements.size) {
      writeSnippets([...local.map((item) => replacements.get(item.id) ?? item), ...added]);
    }
  }
  for (const [key, value] of backup.values) localStorage.setItem(key, value);
  const language = backup.values.get("farink.language");
  if (language === "zh-CN" || language === "en") setLanguage(language);
  mergeCompletionBackup(backup.completion);
}
