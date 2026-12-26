import type { DirListing, FsEntry } from "./types";
import type { FileTransfer } from "./transferRecovery";

type Direction = "up" | "down";
type Status = "add" | "replace" | "blocked" | "unknown";
export interface FolderChange {
  relative: string;
  source: FsEntry;
  target?: FsEntry;
  destination: string;
  status: Status;
  hashes?: { source: string; target: string };
}

interface CompareOptions {
  local: string;
  remote: string;
  direction: Direction;
  caseInsensitive: boolean;
  exclusions: string[];
  list: (remote: boolean, path: string) => Promise<DirListing>;
  checksum: (remote: boolean, path: string) => Promise<string>;
  signal: AbortSignal;
  onProgress?: (scanned: number) => void;
}

const MAX_SCANNED = 5000;
const MAX_HASH_BYTES = 16 * 1024 ** 2;
const MAX_HASH_TOTAL = 256 * 1024 ** 2;
const invalidName = (name: string) => !name || name === "." || name === ".." || /[\/\\\0]/.test(name);
const excluded = (name: string, rules: string[]) => name === ".farink-cache" ||
  /^\.farink-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part$/i.test(name) ||
  rules.some((rule) => rule.startsWith("*.") ? name.endsWith(rule.slice(1)) : name === rule);

// Inspect paired directories only. A new subtree is one explicitly labelled,
// atomic folder transfer. No individual files are written during comparison.
export async function compareFolders(options: CompareOptions) {
  const { direction, list, checksum, signal } = options;
  const up = direction === "up";
  const folders = [{ local: options.local, remote: options.remote, prefix: "" }];
  const changes: FolderChange[] = [];
  const key = (name: string) => options.caseInsensitive ? name.toLowerCase() : name;
  let skipped = 0, identical = 0, scanned = 0, hashed = 0;
  while (folders.length) {
    signal.throwIfAborted();
    const { local, remote, prefix } = folders.pop()!;
    const [a, b] = await Promise.all([list(false, local), list(true, remote)]);
    signal.throwIfAborted();
    const from = up ? a : b;
    const to = up ? b : a;
    if (scanned + from.entries.length > MAX_SCANNED || to.entries.length > MAX_SCANNED) {
      throw new RangeError("folder-limit");
    }
    const targets = new Map<string, FsEntry>();
    const duplicated = new Set<string>();
    const names = new Set<string>();
    for (const item of to.entries) {
      if (targets.has(key(item.name))) duplicated.add(key(item.name));
      targets.set(key(item.name), item);
    }
    for (const item of from.entries) {
      if (names.has(key(item.name))) duplicated.add(key(item.name));
      names.add(key(item.name));
    }
    for (const item of from.entries) {
      signal.throwIfAborted();
      scanned++;
      if (scanned % 25 === 1) options.onProgress?.(scanned);
      if (excluded(item.name, up ? options.exclusions : [])) { skipped++; continue; }
      const target = targets.get(key(item.name));
      const relative = prefix + item.name;
      const add = (status: Status) => changes.push({ source: item, target, relative, destination: to.path, status });
      if (invalidName(item.name) || item.kind !== "file" && item.kind !== "dir" ||
        item.kind === "file" && item.modified === null || duplicated.has(key(item.name)) ||
        target && (target.kind !== item.kind || target.name !== item.name)) {
        add("blocked");
      } else if (!target) {
        add("add");
      } else if (item.kind === "dir") {
        folders.push({ local: up ? item.path : target.path, remote: up ? target.path : item.path, prefix: relative + "/" });
      } else if (item.modified === null || target.modified === null) {
        add("blocked");
      } else if (item.size !== target.size) {
        add("replace");
      } else if (item.size === 0) {
        identical++;
      } else if (item.size > MAX_HASH_BYTES || hashed + item.size > MAX_HASH_TOTAL) {
        // Equal size/time does not prove equal content. Never silently ignore
        // unknown differences or preselect these for overwrite.
        add("unknown");
      } else {
        hashed += item.size;
        try {
          const [left, right] = await Promise.all([checksum(!up, item.path), checksum(up, target.path)]);
          if (!/^[0-9a-f]{64}$/i.test(left) || !/^[0-9a-f]{64}$/i.test(right)) add("unknown");
          else if (left === right) identical++;
          else changes.push({ source: item, target, relative, destination: to.path, status: "replace",
            hashes: { source: left, target: right } });
        } catch {
          add("unknown");
        }
      }
    }
  }
  signal.throwIfAborted();
  return { changes, skipped, identical, scanned };
}

export function syncFile(change: FolderChange, direction: Direction, exclusions: string[]): FileTransfer {
  if (change.status === "blocked" || change.target && change.target.kind !== "file" ||
    change.source.kind !== "file" && change.source.kind !== "dir") {
    throw new Error("Invalid sync target");
  }
  const { source, destination, target, hashes } = change;
  return {
    direction, directory: destination, conflict: target ? "overwrite" : "reject",
    source: { path: source.path, size: source.size, modified: source.modified, ...(hashes && { sha256: hashes.source }) },
    ...(source.kind === "dir" ? { folder: true, exclusions: direction === "up" ? exclusions : undefined } : {}),
    ...(target ? { expectedTarget: { size: target.size, modified: target.modified, ...(hashes && { sha256: hashes.target }) } } : {}),
  };
}
