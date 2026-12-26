import { tr } from "./i18n.ts";
import { useMemo, useEffect, useRef, useState } from "react";
import { Channel, invoke, isHarmony } from "./platform";
import { describeError, errorMessage } from "./error";
import { randomUuid } from "./uuid";
import { systemNotify } from "./systemNotifications";
import type { ToastLevel, TransferProgress } from "./types";
import {
  pendingTransferStarted, pendingUploadSources, readPendingTransfers, removePendingTransfer, savePendingTransfer,
  type FileTransfer, type SavedTransfer,
} from "./transferRecovery";

type Phase = "preparing" | "verifying" | "compressing" | "transferring" | "extracting";
type Status = "queued" | "running" | "paused" | "cancelling" | "cancelled" | "done" | "error";

export interface TransferTask {
  id: number;
  name: string;
  direction: "up" | "down";
  transferred: number;
  total: number;
  bytesPerSecond: number;
  directory?: TransferProgress["directory"];
  sampledAt: number;
  phase: Phase;
  status: Status;
  attempts: number;
  recoverable?: boolean;
  cleanupOnly?: boolean;
  recovered?: boolean;
  destination?: string;
  error?: string;
  waitReason?: string;
}

interface JobContext {
  taskToken: string;
  resume: boolean;
  trackPartial: (directory: string, folder?: boolean) => void;
  progressFor: (phase: "compressing" | "transferring") => Channel<TransferProgress>;
  setPhase: (phase: Phase, total?: number) => void;
}

interface Attempt {
  ready: Promise<void>;
  pauseSync: Promise<void>;
  slot: boolean;
  pausing?: boolean;
  cancelSync?: Promise<void>;
  paused: boolean;
}

interface Job {
  destination: string;
  token: string;
  run: (context: JobContext) => Promise<void>;
  phase: Phase;
  pausedByUser: boolean;
  cancelRequested: boolean;
  detached?: boolean;
  saved?: SavedTransfer;
  nextCheckpoint?: number;
  attempt?: Attempt;
  needsFinish?: boolean;
  completed?: boolean;
  partial?: { directory: string; remote: boolean; folder?: boolean };
}

export type QueuedTransfer = {
  name: string;
  total: number;
} & ({ file: FileTransfer; run?: never } | { file?: never; run: Job["run"] });

export const isFinished = (task: TransferTask) => task.status === "done" || task.status === "cancelled";

export type TransferQueueState = ReturnType<typeof useTransferQueue>;

export function useTransferQueue(
  workspaceKey: string,
  sessionId: string | null,
  notify: (message: string, level?: ToastLevel) => void,
  onRemoteChanged: (path: string) => void,
) {
  const [restored] = useState(() => readPendingTransfers(workspaceKey));
  const [tasks, setTasks] = useState<TransferTask[]>(() => restored.map<TransferTask>((item, index) => ({
    id: index + 1, name: item.name, direction: item.file.direction, destination: item.file.directory,
    total: item.file.folder ? item.folderTotal ?? item.transferred : item.file.source.size,
    transferred: item.transferred, bytesPerSecond: 0, sampledAt: 0,
    phase: "preparing", status: "paused", attempts: item.started ? 1 : 0, recoverable: true, recovered: true,
  })).reverse());
  const [queuePaused, setQueuePaused] = useState(false);
  const queuePausedRef = useRef(false);
  const nextId = useRef(restored.length);
  const transport = useRef(sessionId);
  transport.current = sessionId;
  const jobsRef = useRef<Map<number, Job> | null>(null);
  const running = useRef(new Map<number, Job>());

  const runFile = (file: FileTransfer): Job["run"] => async ({ taskToken, resume, progressFor, trackPartial }) => {
    const sessionId = transport.current;
    if (!sessionId) throw new Error(tr("请连接服务器后再试"));
    const { directory, source, expectedTarget, conflict } = file;
    if (file.folder) {
      const args = { sessionId, retrying: resume, conflict, taskToken, onProgress: progressFor("transferring") };
      trackPartial(directory, true);
      if (file.direction === "down") {
        await invoke("download_dir", { ...args, remotePath: source.path, localDir: directory });
      } else {
        try {
          await invoke("upload_dir", { ...args, localPath: source.path, remoteDir: directory, exclusions: file.exclusions });
        } finally { onRemoteChanged(directory); }
      }
      return;
    }
    const args = { sessionId, resume, conflict, taskToken, expectedTarget, onProgress: progressFor("transferring"),
      expectedSource: source.modified === null ? undefined : { size: source.size, modified: source.modified, sha256: source.sha256 } };
    trackPartial(directory);
    if (file.direction === "down") {
      await invoke("download_file", { ...args, remotePath: source.path, localDir: directory });
    } else {
      try {
        await invoke("upload_file", { ...args, localPath: source.path, remoteDir: directory });
      } finally {
        onRemoteChanged(directory);
      }
    }
  };

  const jobs = jobsRef.current ??= new Map<number, Job>(restored.map((item, index) => [index + 1, {
    destination: item.destination, token: item.token, run: runFile(item.file), saved: item,
    phase: "preparing", pausedByUser: true, cancelRequested: false,
  }]));

  const forgetSaved = (job: Job) => {
    if (!job.saved) return;
    removePendingTransfer(workspaceKey, job.token);
    const { direction, source } = job.saved.file;
    job.saved = undefined;
    if (isHarmony && direction === "up" && source.path.includes("/.farink-cache/drop-")) {
      if (pendingUploadSources()?.has(source.path) === false) {
        void invoke("release_drop_copy", { sourcePath: source.path }).catch(() => undefined);
      }
    }
  };

  const withJobLock = (job: Job, run: () => Promise<void>) => {
    if (!job.saved || !navigator.locks) return run();
    return navigator.locks.request(`farink-transfer:${job.token}`, { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error(tr("此传输正在另一个窗口中运行"));
      return run();
    });
  };

  const finishIfNeeded = async (job: Job) => {
    if (!job.needsFinish) return;
    await invoke("finish_transfer", { taskToken: job.token });
    job.needsFinish = false;
  };

  const discardPartial = async (job: Job) => {
    await finishIfNeeded(job);
    if (job.completed) return forgetSaved(job);
    if (!job.saved) {
      // Archives and transfers without a stored checkpoint can leave a .part
      // file too. They have no recovery record to keep when offline.
      if (job.partial) {
        await invoke("discard_transfer_partial", {
          taskToken: job.token, sessionId: transport.current, ...job.partial,
        }).catch((error) => notify(tr("未能清理传输临时文件：") + errorMessage(error), "warn"));
      }
      return;
    }
    const { file } = job.saved;
    await withJobLock(job, async () => {
      const started = pendingTransferStarted(workspaceKey, job.token);
      if (started === undefined) return;
      if (started) {
        await invoke("discard_transfer_partial", {
          taskToken: job.token, sessionId: transport.current, directory: file.directory, remote: file.direction === "up", folder: file.folder,
        });
      }
      forgetSaved(job);
    });
  };

  const updateTask = (id: number, patch: Partial<TransferTask>) => {
    setTasks((current) => {
      const updated = current.map((task) => task.id === id ? { ...task, ...patch } : task);
      if (patch.status !== "done" && patch.status !== "cancelled") return updated;
      let finished = 0;
      return updated.filter((task) => !isFinished(task) || ++finished <= 30);
    });
  };

  const enqueueTasks = (
    direction: TransferTask["direction"], destination: string, transfers: QueuedTransfer[],
  ) => {
    if (!transfers.length) return;
    const batch = transfers.map(({ name, total, run, file }): TransferTask => {
      const id = ++nextId.current;
      const token = randomUuid();
      let saved: SavedTransfer | undefined;
      if (file && (file.folder ? file.conflict !== "overwrite" : file.source.modified !== null)) {
        const item = { token, name, destination, file, transferred: 0, started: false, createdAt: Date.now() };
        try {
          savePendingTransfer(workspaceKey, item);
          saved = item;
        } catch {
          notify(tr("无法保存续传记录，这项传输将在本次运行中继续。"), "warn");
        }
      }
      jobs.set(id, {
        destination, token, run: file ? runFile(file) : run, saved, phase: "preparing",
        pausedByUser: false, cancelRequested: false,
      });
      return {
        id, name, direction, total, transferred: 0, bytesPerSecond: 0, sampledAt: 0,
        recoverable: !!saved, destination: file?.directory,
        phase: "preparing", status: "queued", attempts: 0,
      };
    }).reverse();
    setTasks((current) => [...batch, ...current]);
  };

  const syncPause = (id: number, job: Job, paused: boolean) => {
    const attempt = job.attempt;
    if (!attempt || job.cancelRequested) return;
    attempt.pausing = paused;
    if (!paused) attempt.slot = true;
    updateTask(id, { status: paused ? "paused" : "running", bytesPerSecond: 0 });
    const sync = attempt.pauseSync.then(async () => {
      if (job.cancelRequested || job.attempt !== attempt) return;
      if (attempt.paused !== paused) {
        await invoke("set_transfer_paused", { taskToken: job.token, paused });
        attempt.paused = paused;
      }
      // A paused native writer owns its destination, but no longer needs a slot.
      if (paused && attempt.pauseSync === sync && job.attempt === attempt) {
        attempt.slot = false;
        attempt.pausing = false;
        updateTask(id, {});
      }
    }).catch((error) => {
      if (job.attempt !== attempt || job.cancelRequested || attempt.pauseSync !== sync) return;
      attempt.pausing = false;
      attempt.slot = !attempt.paused;
      job.pausedByUser = attempt.paused;
      updateTask(id, { status: attempt.paused ? "paused" : "running" });
      notify(tr("暂停或继续失败：") + errorMessage(error), "error");
    });
    attempt.pauseSync = sync;
  };

  const toggleQueue = () => {
    const paused = !queuePausedRef.current;
    queuePausedRef.current = paused;
    setQueuePaused(paused);
    for (const [id, job] of running.current) {
      if (job.cancelRequested || job.pausedByUser || job.phase === "extracting") continue;
      if (paused) syncPause(id, job, true);
      else updateTask(id, { status: job.attempt?.pausing || job.attempt?.paused ? "queued" : "running" });
    }
  };

  const setTaskPaused = (task: TransferTask, paused: boolean) => {
    const job = jobs.get(task.id);
    if (!job || job.cancelRequested || !paused && queuePausedRef.current) return;
    if (paused && job.phase === "extracting") return;
    job.pausedByUser = paused;
    if (job.attempt && paused) syncPause(task.id, job, true);
    else updateTask(task.id, { status: paused ? "paused" : "queued" });
  };

  const cancelTask = (task: TransferTask) => {
    const job = jobs.get(task.id);
    if (!job || job.cancelRequested) return;
    const attempt = job.attempt;
    if (!attempt) {
      job.cancelRequested = true;
      updateTask(task.id, { status: "cancelling", error: undefined });
      void discardPartial(job).then(() => {
        jobs.delete(task.id);
        if (task.status === "error") {
          setTasks((current) => current.filter((item) => item.id !== task.id));
        } else {
          updateTask(task.id, { status: "cancelled" });
        }
      }, (error) => {
        job.cancelRequested = false;
        updateTask(task.id, { status: "error", error: errorMessage(error) });
      });
      return;
    }
    job.cancelRequested = true;
    updateTask(task.id, { status: "cancelling", bytesPerSecond: 0 });
    attempt.cancelSync = attempt.ready.then(() =>
      invoke<void>("cancel_transfer", { taskToken: job.token, preserve: !!job.saved }),
    ).catch((error) => {
      if (job.attempt !== attempt) return;
      job.cancelRequested = false;
      updateTask(task.id, { status: attempt.paused ? "paused" : "running" });
      notify(tr("取消失败：") + errorMessage(error), "error");
    });
  };

  useEffect(() => {
    if (queuePausedRef.current || !sessionId) return;
    const active = [...running.current.values()];
    let slots = 2 - active.filter((job) => job.attempt?.slot).length;
    const busyDestinations = new Set(active.map((job) => job.destination));
    for (let index = tasks.length - 1; index >= 0 && slots > 0; index--) {
      const task = tasks[index];
      if (task.status !== "queued") continue;
      const job = jobs.get(task.id);
      if (!job || job.cancelRequested || job.pausedByUser) continue;
      if (job.attempt) {
        if (!job.attempt.slot) {
          slots--;
          syncPause(task.id, job, false);
        }
        continue;
      }
      if (busyDestinations.has(job.destination)) continue;
      slots--;

      const args = { taskToken: job.token };
      const ready = (async () => {
        await finishIfNeeded(job);
        await invoke<void>("begin_transfer", args);
      })();
      const attempt: Attempt = { slot: true, ready, pauseSync: ready.catch(() => undefined), paused: false };
      job.attempt = attempt;
      job.phase = job.saved && task.transferred > 0 ? "verifying" : "preparing";
      running.current.set(task.id, job);
      busyDestinations.add(job.destination);
      updateTask(task.id, { status: "running", phase: job.phase, attempts: task.attempts + 1,
        bytesPerSecond: 0, directory: undefined, error: undefined, recovered: false });

      void (async () => {
        const setPhase = (phase: Phase, total?: number) => {
          job.phase = phase;
          updateTask(task.id, {
            phase,
            bytesPerSecond: 0,
            ...(total === undefined ? {} : { total, transferred: 0 }),
          });
        };
        let reporting = true;
        let completed = false;
        const progressFor: JobContext["progressFor"] = (phase) =>
          new Channel<TransferProgress>(({ transferred, total, bytesPerSecond, done, directory }) => {
            if (!reporting || job.attempt !== attempt) return;
            if (phase !== job.phase && !(phase === "transferring" && (job.phase === "preparing" || job.phase === "verifying"))) return;
            job.phase = phase;
            if (job.saved && phase === "transferring" && !done && Date.now() >= (job.nextCheckpoint ?? 0)) {
              job.nextCheckpoint = Date.now() + 2000;
              job.saved.transferred = job.saved.file.folder ? transferred : Math.min(transferred, job.saved.file.source.size);
              if (job.saved.file.folder) job.saved.folderTotal = total;
              try { savePendingTransfer(workspaceKey, job.saved); } catch { /* The previous checkpoint stays valid. */ }
            }
            updateTask(task.id, {
              transferred, total, phase, directory,
              bytesPerSecond: phase === "transferring" && !done ? bytesPerSecond ?? 0 : 0,
              sampledAt: performance.now(),
            });
          });
        let result: Pick<TransferTask, "status" | "error">;
        try {
          await ready;
          try {
            await attempt.pauseSync;
            if (job.cancelRequested) throw new Error(tr("传输已取消"));
            await withJobLock(job, async () => {
              if (job.cancelRequested) throw new Error(tr("传输已取消"));
              if (!transport.current) throw new Error(tr("请连接服务器后再试"));
              let resume = task.attempts > 0;
              if (job.saved) {
                const started = pendingTransferStarted(workspaceKey, job.token);
                if (started === undefined) throw new Error(tr("此续传任务已在另一个窗口处理"));
                resume = started;
                if (!started) {
                  savePendingTransfer(workspaceKey, { ...job.saved, started: true });
                }
                job.saved.started = true;
              }
              try {
                await job.run({ ...args, resume, progressFor, setPhase, trackPartial: (directory, folder) => {
                  if (!job.saved) job.partial = { directory, remote: task.direction === "up", folder };
                } });
              } catch (error) {
                // Both native hosts report this before opening the transfer's files.
                if (job.saved && !resume && describeError(error).code === "sessionEnded") {
                  const unstarted = { ...job.saved, started: false };
                  try {
                    savePendingTransfer(workspaceKey, unstarted);
                    job.saved = unstarted;
                  } catch {
                    // Keep the existing checkpoint when it cannot be updated.
                  }
                }
                throw error;
              }
              completed = true;
              job.completed = true;
              forgetSaved(job);
            });
          } finally {
            reporting = false;
            await attempt.pauseSync;
            await attempt.cancelSync;
            // Only release a token acquired by this attempt. A rejected
            // begin_transfer may mean another window owns the same token.
            job.needsFinish = true;
            // A completed file must never be resent to release a token.
            for (let i = 0; ; i++) {
              try {
                await finishIfNeeded(job);
                break;
              } catch (error) {
                if (!completed || i >= 2) throw error;
                await new Promise((resolve) => window.setTimeout(resolve, 150 * (i + 1)));
              }
            }
          }
          result = { status: "done" };
        } catch (error) {
          result = completed
            ? { status: "error", error: tr("文件已传输，清理任务记录失败：") + errorMessage(error) }
            : job.cancelRequested ? { status: "cancelled" } : { status: "error", error: errorMessage(error) };
          if (result.error && !job.detached) notify(completed ? result.error : tr("传输失败：") + result.error, "error");
        }
        if (!job.detached && !job.cancelRequested && !task.cleanupOnly) {
          if (completed) systemNotify(task.direction === "up" ? "uploaded" : "downloaded");
          else if (result.status === "error") systemNotify(task.direction === "up" ? "uploadError" : "downloadError");
        }
        if (result.status === "cancelled" && !job.detached) {
          try {
            await discardPartial(job);
          } catch (error) {
            result = { status: "error", error: errorMessage(error) };
          }
        }
        if (result.status === "done" || !job.detached && result.status === "cancelled") {
          jobs.delete(task.id);
        }
        running.current.delete(task.id);
        job.attempt = undefined;
        job.pausedByUser = false;
        job.cancelRequested = false;
        if (!job.detached) updateTask(task.id, { ...result, bytesPerSecond: 0, cleanupOnly: completed && !!result.error });
      })();
    }
  }, [tasks, queuePaused, sessionId]);

  const hasSpeed = tasks.some((task) => task.status === "running" && task.bytesPerSecond > 0);
  useEffect(() => {
    if (!hasSpeed) return;
    const timer = window.setInterval(() => {
      const now = performance.now();
      const expired = (task: TransferTask) => task.status === "running" && task.bytesPerSecond > 0 && now - task.sampledAt >= 2000;
      setTasks((current) => current.some(expired)
        ? current.map((task) => expired(task) ? { ...task, bytesPerSecond: 0 } : task)
        : current);
    }, 500);
    return () => window.clearInterval(timer);
  }, [hasSpeed]);

  useEffect(() => {
    const active = running.current;
    return () => {
      for (const job of active.values()) {
        job.detached = true;
        job.cancelRequested = true;
        const attempt = job.attempt;
        if (attempt && !attempt.cancelSync) {
          attempt.cancelSync = attempt.ready.then(() =>
            invoke<void>("cancel_transfer", { taskToken: job.token, preserve: !!job.saved }),
          ).catch(() => undefined);
        }
      }
    };
  }, []);

  const displayTasks = useMemo(() => {
    const reserved = new Set([...running.current.values()].map((job) => job.destination));
    return tasks.map((task) => {
      if (task.status !== "queued") return task;
      const job = jobs.get(task.id);
      const waitReason = queuePaused ? tr("队列暂停") : !sessionId ? tr("等待连接")
        : job && !job.attempt && reserved.has(job.destination) ? tr("等待目标释放") : tr("等待空闲通道");
      return { ...task, waitReason };
    });
  }, [tasks, sessionId, queuePaused, jobs]);

  return {
    tasks: displayTasks, queuePaused, enqueueTasks, toggleQueue, setTaskPaused, cancelTask,
    retryTask: (task: TransferTask) => {
      const job = jobs.get(task.id);
      if (!job || job.attempt || job.cancelRequested) return;
      if (job.completed) return cancelTask(task);
      job.pausedByUser = false;
      updateTask(task.id, { status: "queued", error: undefined });
    },
    clearFinished: () => setTasks((current) => current.filter((task) => !isFinished(task))),
  };
}
