import { tr } from "./i18n.ts";
import type { SessionEvent } from "./types";

type Reply = { ok: true; value: unknown } | { ok: false; error: unknown };

declare global {
  interface Window {
    farinkPage?: string;
    FarinkNative?: { request(id: number, payload: string): void };
    farinkNativeReply?: (id: number, reply: Reply) => boolean;
    farinkNativeResume?: () => void;
  }
}

const native = typeof window === "undefined" ? undefined : window.FarinkNative;
export const isHarmony = native !== undefined;

let nextId = Date.now() * 1000;
const pending = new Map<number, (reply: Reply) => void>();
const awaitingResult = new Set<number>();
let recovery: number | undefined;

function recoverResults() {
  for (const id of awaitingResult) {
    // Only ask for the cached result. Never repeat a file operation or picker.
    try { native?.request(id, "replay"); } catch { /* ArkWeb is still suspended. */ }
  }
}

if (isHarmony) {
  window.farinkNativeReply = (id, reply) => {
    pending.get(id)?.(reply);
    return true; // Acknowledge duplicates too, so the host can release its copy.
  };
  window.farinkNativeResume = () => {
    recoverResults();
    resumeTerminalEvents();
    window.dispatchEvent(new Event("farink-resume"));
  };
}

const longRequests = new Set([
  "request_system_notifications",
  "upload_file", "upload_dir", "download_file", "download_dir", "compress_path", "extract_remote",
  "authorize_local_roots", "save_terminal_log", "export_config", "select_config", "import_private_key",
]);

export class HarmonyRequestTimeout extends Error {
  constructor() {
    super(tr("鸿蒙宿主请求超时"));
  }
}

// ArkWeb can lose the reply of an in-flight poll while suspended. These two
// reads have sequence cursors, so we can replace the wait immediately without
// replaying a write, launching another monitor or resetting history.
export async function harmonyPoll<T>(
  command: "read_workspace_link" | "read_monitor", args: Record<string, unknown>,
): Promise<T> {
  for (;;) {
    const controller = new AbortController();
    const resume = () => controller.abort();
    window.addEventListener("farink-resume", resume, { once: true });
    try {
      const result = await harmonyRequest<T>(command, args, undefined, controller.signal);
      if (!controller.signal.aborted) return result;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      window.removeEventListener("farink-resume", resume);
    }
  }
}

export function harmonyRequest<T>(
  command: string,
  args?: Record<string, unknown>,
  timeoutMs = 35_000,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const id = ++nextId;
    const retainReply = longRequests.has(command);
    const finish = () => {
      if (awaitingResult.delete(id) && awaitingResult.size === 0) {
        window.clearInterval(recovery);
        recovery = undefined;
      }
      if (timer !== undefined) window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      pending.delete(id);
    };
    const abort = () => {
      finish();
      reject(signal?.reason);
    };
    const timer = retainReply ? undefined : window.setTimeout(() => {
      finish();
      reject(new HarmonyRequestTimeout());
    }, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(id, (reply) => {
      finish();
      if (reply.ok) resolve(reply.value as T);
      else reject(reply.error);
    });
    try {
      if (retainReply) {
        awaitingResult.add(id);
        recovery ??= window.setInterval(recoverResults, 10_000);
      }
      native!.request(id, JSON.stringify({ command, args, retainReply: retainReply || undefined }));
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

interface TerminalBatch {
  events: { sequence: number; event: SessionEvent }[];
}

interface TerminalReader {
  sessionId: string;
  deliver: (event: SessionEvent) => void;
  controller: AbortController;
  /** Highest sequence already written to the terminal. */
  applied: number;
}

const terminalReaders = new Map<string, TerminalReader>();

export function readTerminalEvents(sessionId: string, deliver: (event: SessionEvent) => void) {
  stopTerminalEvents(sessionId);
  const reader: TerminalReader = { sessionId, deliver, controller: new AbortController(), applied: 0 };
  terminalReaders.set(sessionId, reader);
  void pumpTerminalEvents(reader);
}

/** A page closed on purpose must not be treated as a dropped connection. */
export function stopTerminalEvents(sessionId: string) {
  const reader = terminalReaders.get(sessionId);
  terminalReaders.delete(sessionId);
  reader?.controller.abort();
}

/**
 * ArkWeb can lose a reply while the window is in the background, which leaves
 * the old pump waiting forever. Restarting is safe because every event carries
 * the sequence the page has already applied.
 */
function resumeTerminalEvents() {
  for (const reader of terminalReaders.values()) {
    reader.controller.abort();
    reader.controller = new AbortController();
    void pumpTerminalEvents(reader);
  }
}

async function pumpTerminalEvents(reader: TerminalReader) {
  const { signal } = reader.controller;
  while (!signal.aborted) {
    let batch: TerminalBatch;
    try {
      batch = await harmonyRequest<TerminalBatch>("read_terminal_events", {
        sessionId: reader.sessionId,
        acknowledged: reader.applied,
      }, undefined, signal);
    } catch (error) {
      if (signal.aborted) return;
      // A reply dropped while the window was suspended is replayed by native.
      if (error instanceof HarmonyRequestTimeout) continue;
      stopTerminalEvents(reader.sessionId);
      void harmonyRequest("close_session", { sessionId: reader.sessionId }).catch(() => undefined);
      // The link may only be interrupted by the bridge, so let the terminal redial.
      reader.deliver({ type: "closed", message: tr("终端会话已断开"), dropped: true });
      return;
    }
    for (const item of batch.events) {
      if (signal.aborted) return;
      if (item.sequence <= reader.applied) continue;
      reader.applied = item.sequence;
      if (item.event.type === "closed") {
        stopTerminalEvents(reader.sessionId);
        // The final output is available for replay until the native session is released.
        void harmonyRequest("close_session", { sessionId: reader.sessionId }).catch(() => undefined);
        reader.deliver(item.event);
        return;
      }
      reader.deliver(item.event);
    }
  }
}
