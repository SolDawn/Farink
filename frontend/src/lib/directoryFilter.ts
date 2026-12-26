import { readPreference, writePreference } from "./preferences.ts";
export interface DirectoryFilter {
  enabled: boolean;
  prefixes: string[];
  allowlist: string[];
}

const KEY = "farink.directory.filter";

export function defaultDirectoryFilter(): DirectoryFilter {
  return {
    enabled: true,
    prefixes: [".", "_"],
    allowlist: [".env", ".env.*", ".dockerfile", ".dockerignore", ".gitignore"],
  };
}

function normalizeRules(rules: string[]) {
  return [...new Set(rules.map((rule) => rule.trim()).filter(Boolean))];
}

export function directoryRuleLines(text: string) {
  return normalizeRules(text.split(/\r?\n/));
}

export function readDirectoryFilter(): DirectoryFilter {
  const defaults = defaultDirectoryFilter();
  try {
    const stored = JSON.parse(readPreference(KEY) ?? "null") as Partial<DirectoryFilter> | null;
    return {
      enabled: typeof stored?.enabled === "boolean" ? stored.enabled : defaults.enabled,
      prefixes: Array.isArray(stored?.prefixes)
        ? normalizeRules(stored.prefixes.filter((rule) => typeof rule === "string"))
        : defaults.prefixes,
      allowlist: Array.isArray(stored?.allowlist)
        ? normalizeRules(stored.allowlist.filter((rule) => typeof rule === "string"))
        : defaults.allowlist,
    };
  } catch {
    return defaults;
  }
}

export function writeDirectoryFilter(filter: DirectoryFilter) {
  writePreference(KEY, JSON.stringify(filter));
}

export function directoryNameVisible(name: string, filter: DirectoryFilter) {
  if (!filter.enabled || !filter.prefixes.some((prefix) => name.startsWith(prefix))) return true;
  return filter.allowlist.some((rule) =>
    rule.endsWith("*") ? name.startsWith(rule.slice(0, -1)) : name === rule
  );
}

export function directoryPathVisible(path: string, root: string, filter: DirectoryFilter) {
  const prefix = root.endsWith("/") ? root : root + "/";
  const relative = path === root ? "" : path.startsWith(prefix) ? path.slice(prefix.length) : path;
  return relative.split("/").every((name) => !name || directoryNameVisible(name, filter));
}
