import type { TransferQueueState, TransferTask } from "./useTransferQueue";

export interface TransferWorkspace {
  id: string;
  name: string;
  connected: boolean;
  queue: () => TransferQueueState;
}

export function createTransferWorkspaces() {
  let snapshot: TransferWorkspace[] = [];
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    pendingCount(id: string) {
      const tasks = snapshot.find((workspace) => workspace.id === id)?.queue().tasks ?? [];
      return tasks.filter(({ status, cleanupOnly }) => cleanupOnly ||
        status === "queued" || status === "running" || status === "paused" || status === "cancelling").length;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(id: string, workspace: TransferWorkspace | null) {
      const index = snapshot.findIndex((item) => item.id === id);
      if (index === -1 && !workspace) return;
      snapshot = index === -1 && workspace ? [...snapshot, workspace]
        : snapshot.flatMap((item) => item.id !== id ? [item] : workspace ? [workspace] : []);
      listeners.forEach((listener) => listener());
    },
  };
}

export type TransferWorkspaces = ReturnType<typeof createTransferWorkspaces>;

export function summarizeTransfers(tasks: readonly Pick<TransferTask, "status">[]) {
  let running = 0;
  let waiting = 0;
  let done = 0;
  let failed = 0;
  for (const { status } of tasks) {
    if (status === "running") running++;
    else if (status === "done") done++;
    else if (status === "error") failed++;
    else if (status !== "cancelled") waiting++;
  }
  const badge = running ? { state: "running", count: running }
    : waiting ? { state: "waiting", count: waiting }
    : done && !failed ? { state: "done", count: done } : null;
  return { running, waiting, done, failed, badge };
}
