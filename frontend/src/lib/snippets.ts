import { tr } from "./i18n.ts";
import { readPreference } from "./preferences.ts";
export interface Snippet {
  id: string;
  name: string;
  command: string;
  group?: string;
  template?: boolean;
}

const KEY = "farink.snippets";
export const MAX_SNIPPETS = 50;

const DEFAULT_SNIPPETS: Snippet[] = [
  { id: "disk", get name() { return tr("磁盘占用"); }, command: "df -h" },
  { id: "memory", get name() { return tr("内存前五"); }, command: "ps -eo pid,comm,%mem --sort=-%mem | head -6" },
  { id: "ports", get name() { return tr("监听端口"); }, command: "ss -tlnp 2>/dev/null || netstat -tlnp" },
  { id: "uptime", get name() { return tr("负载与运行时间"); }, command: "uptime" },
];

export function readSnippets(): Snippet[] {
  const raw = readPreference(KEY);
  if (!raw) return DEFAULT_SNIPPETS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parseSnippets(parsed) : DEFAULT_SNIPPETS;
  } catch {
    return DEFAULT_SNIPPETS;
  }
}

// Imports must stop on a failed read. Writing fallback commands could
// otherwise discard the user's custom list after a transient storage error.
export function readStoredSnippets(): Snippet[] {
  const raw = window.localStorage.getItem(KEY);
  if (raw === null) return DEFAULT_SNIPPETS;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(tr("本地常用命令格式错误"));
  const snippets = parseSnippets(parsed);
  if (snippets.length !== parsed.length) throw new Error(tr("本地常用命令不完整"));
  return snippets;
}

export function writeSnippets(snippets: Snippet[]) {
  window.localStorage.setItem(KEY, JSON.stringify(snippets.slice(0, MAX_SNIPPETS)));
}

export function parseSnippets(items: unknown[]): Snippet[] {
  return items.filter((item): item is Snippet =>
    !!item && typeof item === "object" &&
    typeof (item as Snippet).id === "string" &&
    typeof (item as Snippet).name === "string" &&
    typeof (item as Snippet).command === "string"
  ).slice(0, MAX_SNIPPETS).map(({ id, name, command, group, template }) => ({
    id, name, command,
    ...(typeof group === "string" && group.trim() ? { group: group.trim().slice(0, 40) } : {}),
    ...(template === true ? { template: true } : {}),
  }));
}
