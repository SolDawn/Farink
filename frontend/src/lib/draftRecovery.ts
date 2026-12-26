import { tr } from "./i18n.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { editableText, type FileDraft } from "./fileDraft";
import type { FileContent, ToastLevel } from "./types";

interface RecoveryRecord {
  base: FileContent;
  text: string;
}

const STORE = "drafts";
let database: Promise<IDBDatabase> | undefined;
const openDrafts = new Map<() => Promise<void>, string>();
const pendingWrites = new Set<Promise<void>>();

export async function flushDraftBackups(workspaceKey?: string) {
  const backups = Array.from(openDrafts, ([backup, workspace]) =>
    workspaceKey === undefined || workspaceKey === workspace ? backup() : undefined);
  await Promise.all(backups);
  await Promise.all(pendingWrites);
}

function openDatabase() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("farink-file-recovery", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Draft database is busy"));
  }).catch((error) => {
    database = undefined;
    throw error;
  });
}

async function readRecovery(key: string): Promise<RecoveryRecord | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get(key);
    request.onsuccess = () => {
      const record = request.result as RecoveryRecord | undefined;
      resolve(typeof record?.base?.text === "string" && editableText(record.base) &&
        typeof record.text === "string" ? record : null);
    };
    request.onerror = () => reject(request.error);
  });
}

async function updateRecovery(key: string, record: RecoveryRecord | null, previousKey: string | null = null) {
  const db = await openDatabase();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    if (record) {
      store.put(record, key);
      // A failed write must leave the previous draft recoverable.
      if (previousKey !== null && previousKey !== key) store.delete(previousKey);
    } else {
      store.delete(key);
    }
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export function useDraftRecovery(workspaceKey: string, path: string, draft: FileDraft | null,
  notify: (message: string, level?: ToastLevel) => void) {
  const key = JSON.stringify([workspaceKey, path]);
  const [loaded, setLoaded] = useState<{ key: string; record: RecoveryRecord | null } | null>(null);
  const pending = useRef<{ key: string; record: RecoveryRecord } | null>(null);
  const managed = useRef<string | null>(null);
  const writeTail = useRef<Promise<void>>(Promise.resolve());
  const warning = useRef(false);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const latest = useRef({ key, draft, loaded });
  useLayoutEffect(() => { latest.current = { key, draft, loaded }; }, [key, draft, loaded]);

  const warn = () => {
    if (warning.current) return;
    warning.current = true;
    notifyRef.current(tr("无法使用本地文件草稿恢复，当前编辑仍可继续。"), "warn");
  };
  const enqueue = (write: () => Promise<void>) => {
    const writeResult = writeTail.current.then(write);
    const settled = writeResult.catch(warn);
    writeTail.current = settled;
    pendingWrites.add(settled);
    void settled.then(() => pendingWrites.delete(settled));
    return writeResult;
  };

  const save = (key: string, record: RecoveryRecord) => enqueue(async () => {
    await updateRecovery(key, record, managed.current);
    managed.current = key;
  });

  const clearManaged = () => enqueue(async () => {
    if (!managed.current) return;
    await updateRecovery(managed.current, null);
    managed.current = null;
  });

  useEffect(() => {
    let active = true;
    void writeTail.current.then(() => readRecovery(key)).then((record) => {
      if (active) setLoaded({ key, record });
    }, () => {
      if (active) {
        setLoaded({ key, record: null });
        warn();
      }
    });
    return () => { active = false; };
  }, [key]);

  const flush = () => {
    const snapshot = pending.current;
    if (!snapshot) return;
    pending.current = null;
    void save(snapshot.key, snapshot.record);
  };

  useLayoutEffect(() => {
    // Keep the old path backed up while the destination is loading. Once the
    // destination can accept the draft, save() moves it in one transaction.
    if (pending.current && pending.current.key !== key) flush();
    if (loaded?.key !== key || loaded.record || !draft) return;
    if (draft.text === draft.original) {
      pending.current = null;
      void clearManaged();
      return;
    }
    const record = { base: draft.base, text: draft.text };
    pending.current = { key, record };
    if (managed.current && managed.current !== key) {
      flush();
      return;
    }
    const timer = window.setTimeout(flush, draft.text.length > 64 * 1024 ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [key, loaded, draft]);

  useLayoutEffect(() => {
    const backup = async () => {
      for (;;) {
        const state = latest.current;
        if (!state.draft || state.draft.text === state.draft.original) return;
        if (state.loaded?.key !== state.key || state.loaded.record) {
          throw new Error(tr("草稿恢复尚未就绪。请先处理文件中的草稿提示。"));
        }
        if (pending.current?.key === state.key) pending.current = null;
        try {
          await save(state.key, { base: state.draft.base, text: state.draft.text });
        } catch {
          warn();
          throw new Error(tr("本地草稿写入失败。请保存文件，或复制内容后关闭标签。"));
        }
        if (latest.current === state) return;
      }
    };
    openDrafts.set(backup, workspaceKey);
    window.addEventListener("pagehide", flush);
    return () => {
      openDrafts.delete(backup);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [workspaceKey]);

  return {
    ready: loaded?.key === key,
    record: loaded?.key === key ? loaded.record : null,
    accept() {
      void enqueue(async () => { managed.current = key; });
      setLoaded({ key, record: null });
    },
    discard() {
      if (pending.current?.key === key) pending.current = null;
      setLoaded({ key, record: null });
      void enqueue(async () => {
        await updateRecovery(key, null);
        if (managed.current === key) managed.current = null;
      });
    },
    discardCurrent() {
      pending.current = null;
      void clearManaged();
    },
  };
}
