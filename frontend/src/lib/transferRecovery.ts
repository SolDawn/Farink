import type { TransferConflict } from "../components/FileDialogs";

interface FileVersion {
  size: number;
  modified: number | null;
  sha256?: string;
}

export interface FileTransfer {
  // Folder checkpoints are private staging trees. Never automatically resume
  // an in-place merge into an existing user directory.
  folder?: true;
  exclusions?: string[];
  direction: "up" | "down";
  source: FileVersion & { path: string };
  directory: string;
  conflict: TransferConflict;
  expectedTarget?: FileVersion;
}

export interface SavedTransfer {
  token: string;
  name: string;
  destination: string;
  file: FileTransfer;
  transferred: number;
  folderTotal?: number;
  started: boolean;
  createdAt: number;
}

const TRANSFER_PREFIX = "farink.transfer.v1.";
const prefix = (workspace: string) => `${TRANSFER_PREFIX}${JSON.stringify(workspace)}:`;
const recordKey = (workspace: string, token: string) => prefix(workspace) + token;
const isNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const validDigest = (value: unknown) => value === undefined || typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);

export function readPendingTransfers(workspace: string): SavedTransfer[] {
  const records: SavedTransfer[] = [];
  try {
    const start = prefix(workspace);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(start)) continue;
      try {
        const item = JSON.parse(localStorage.getItem(key) ?? "null") as SavedTransfer | null;
        const file = item?.file;
        if (item && file && typeof item.name === "string" && typeof item.destination === "string" &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item.token) && key === recordKey(workspace, item.token) &&
          (file.direction === "up" || file.direction === "down") && typeof file.directory === "string" &&
          typeof file.source?.path === "string" && !!file.source.path && !!file.directory &&
          !file.source.path.includes("\0") && !file.directory.includes("\0") && isNumber(file.source.size) &&
          (file.expectedTarget === undefined || (file.expectedTarget != null &&
            isNumber(file.expectedTarget.size) &&
            (file.expectedTarget.modified === null || isNumber(file.expectedTarget.modified)))) &&
          validDigest(file.source.sha256) && validDigest(file.expectedTarget?.sha256) &&
          (file.folder === undefined ? isNumber(file.source.modified) :
            file.folder === true && file.conflict !== "overwrite" &&
            (file.source.modified === null || isNumber(file.source.modified)) &&
            (file.exclusions === undefined || Array.isArray(file.exclusions) && file.exclusions.every((rule) => typeof rule === "string"))) &&
          ["reject", "overwrite", "keepBoth"].includes(file.conflict) && isNumber(item.createdAt) &&
          typeof item.started === "boolean" && isNumber(item.transferred) &&
          (file.folder ? item.folderTotal === undefined || isNumber(item.folderTotal) && item.folderTotal >= item.transferred :
            item.transferred <= file.source.size)) records.push(item);
      } catch {
        // One invalid record should leave the rest of the queue available.
      }
    }
  } catch {
    return [];
  }
  return records.sort((left, right) => left.createdAt - right.createdAt);
}

export function savePendingTransfer(workspace: string, item: SavedTransfer) {
  localStorage.setItem(recordKey(workspace, item.token), JSON.stringify(item));
}

export function pendingUploadSources(): Set<string> | null {
  try {
    const paths = new Set<string>();
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(TRANSFER_PREFIX)) continue;
      const file = (JSON.parse(localStorage.getItem(key) ?? "null") as SavedTransfer | null)?.file;
      if (!file || (file.direction !== "up" && file.direction !== "down") || typeof file.source?.path !== "string") {
        return null;
      }
      if (file.direction === "up") paths.add(file.source.path);
    }
    return paths;
  } catch {
    return null;
  }
}

export function removePendingTransfer(workspace: string, token: string) {
  localStorage.removeItem(recordKey(workspace, token));
}

export function pendingTransferStarted(workspace: string, token: string): boolean | undefined {
  const value = localStorage.getItem(recordKey(workspace, token));
  if (value === null) return undefined;
  // An unrecognized record may still own a partial file.
  const record = JSON.parse(value) as Partial<SavedTransfer> | null;
  return record?.started !== false;
}
