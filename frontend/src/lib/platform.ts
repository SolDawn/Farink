import { getVersion as tauriVersion } from "@tauri-apps/api/app";
import { Channel as TauriChannel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readText as tauriReadText, writeText as tauriWriteText } from "@tauri-apps/plugin-clipboard-manager";

import { HarmonyRequestTimeout, harmonyPoll, harmonyRequest, isHarmony, readTerminalEvents, stopTerminalEvents } from "./harmonyBridge";
import type { MonitorSnapshot, OpenSessionResponse, SessionEvent, TransferProgress, WorkspaceLink } from "./types";

export { getCurrentWindow, isHarmony };

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const hasNativeHost = isTauri || isHarmony;
export const isMac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");

export class Channel<T = unknown> {
  readonly tauri?: TauriChannel<T>;
  onmessage: (response: T) => void;
  onFailure?: () => void;

  constructor(onmessage: (response: T) => void = () => undefined) {
    this.onmessage = onmessage;
    if (!isHarmony) this.tauri = new TauriChannel((response) => this.onmessage(response));
  }
}

export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isHarmony) {
    const payload = args && Object.fromEntries(Object.entries(args).map(([key, value]) =>
      [key, value instanceof Channel ? value.tauri : value]));
    return tauriInvoke<T>(command, payload);
  }

  switch (command) {
    case "open_session": {
      const { onEvent, ...payload } = args ?? {};
      const response = await harmonyRequest<OpenSessionResponse>(command, payload);
      if (response.session && onEvent instanceof Channel) {
        void readTerminalEvents(response.session.id, (event: SessionEvent) => onEvent.onmessage(event));
      }
      return response as T;
    }
    case "create_terminal_workspace": {
      const { onTransport, ...payload } = args ?? {};
      const workspaceId = await harmonyRequest<string>(command, payload);
      if (onTransport instanceof Channel) void readWorkspaceLink(workspaceId, onTransport);
      return workspaceId as T;
    }
    case "close_terminal_workspace": {
      const response = await harmonyRequest<T>(command, args);
      const workspaceId = args?.workspaceId;
      if (typeof workspaceId === "string") workspaceLinkReaders.delete(workspaceId);
      return response;
    }
    case "start_monitor": {
      const { onSample, ...payload } = args ?? {};
      await harmonyRequest<void>(command, payload);
      if (onSample instanceof Channel) void readMonitor(payload, onSample);
      return undefined as T;
    }
    case "upload_file":
    case "upload_dir":
    case "download_file":
    case "download_dir":
    case "compress_path": {
      const { onProgress, ...payload } = args ?? {};
      const requestId = ++transferRequestId;
      let pending: Promise<void> | undefined;
      const readProgress = () => harmonyRequest<TransferProgress | null>("read_transfer_progress", { requestId }, 1500)
        .then((sample) => {
          if (sample && onProgress instanceof Channel) onProgress.onmessage(sample);
        }).catch(() => undefined);
      const timer = window.setInterval(() => {
        if (document.hidden) return;
        pending ??= readProgress().finally(() => { pending = undefined; });
      }, 150);
      try {
        return await harmonyRequest<T>(command, { ...payload, requestId });
      } finally {
        window.clearInterval(timer);
        await pending;
        await readProgress();
      }
    }
    case "close_session": {
      if (typeof args?.sessionId === "string") stopTerminalEvents(args.sessionId);
      return harmonyRequest<T>(command, args);
    }
    case "write_stdin":
    case "resize_pty":
      return queueTerminalRequest<T>(command, args ?? {});
    default:
      return harmonyRequest<T>(command, args);
  }
}

let transferRequestId = 0;

type LinkUpdate = { sequence: number; link: Omit<WorkspaceLink, "latencyHistory"> | null };

const workspaceLinkReaders = new Set<string>();

async function readWorkspaceLink(workspaceId: string, channel: Channel<LinkUpdate["link"]>) {
  let sequence = 0;
  workspaceLinkReaders.add(workspaceId);
  try {
    while (workspaceLinkReaders.has(workspaceId)) {
      let update: LinkUpdate | null;
      try {
        update = await harmonyPoll<LinkUpdate | null>("read_workspace_link", { workspaceId, sequence });
      } catch {
        // A bridge timeout can occur while the native SSH transport is still live.
        await new Promise((resolve) => window.setTimeout(resolve, 1_000));
        continue;
      }
      if (!update || !workspaceLinkReaders.has(workspaceId)) return;
      if (update.sequence > sequence) {
        sequence = update.sequence;
        channel.onmessage(update.link);
      }
    }
  } finally {
    workspaceLinkReaders.delete(workspaceId);
  }
}

type MonitorReply =
  | { status: "sample"; sample: { sequence: number; value: MonitorSnapshot | null } }
  | { status: "waiting" | "stopped" };

async function readMonitor(args: Record<string, unknown>, channel: Channel<MonitorSnapshot | null>) {
  const { sessionId, generation } = args;
  let sequence = 0;
  for (;;) {
    try {
      const reply = await harmonyPoll<MonitorReply>("read_monitor", { sessionId, generation, sequence });
      // A stopped stream leaves the last snapshot on screen; without this the
      // panel keeps showing old numbers as if they were live.
      if (reply.status === "stopped") {
        channel.onmessage(null);
        channel.onFailure?.();
        return;
      }
      if (reply.status === "sample") {
        sequence = reply.sample.sequence;
        channel.onmessage(reply.sample.value);
      }
    } catch (error) {
      channel.onmessage(null);
      // ArkWeb can deliver the JS timer before a pending sample when the window resumes.
      if (error instanceof HarmonyRequestTimeout) continue;
      channel.onFailure?.();
      void harmonyRequest("stop_monitor", { sessionId, generation }).catch(() => undefined);
      return;
    }
  }
}

const terminalRequests = new Map<unknown, Promise<unknown>>();

/**
 * Keystrokes queue behind each other, so one stalled write must not hold the
 * whole terminal hostage for the default bridge deadline.
 */
const TERMINAL_REQUEST_TIMEOUT = 5_000;

function queueTerminalRequest<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const key = args.sessionId;
  const previous = terminalRequests.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => harmonyRequest<T>(command, args, TERMINAL_REQUEST_TIMEOUT));
  terminalRequests.set(key, next);
  const release = () => {
    if (terminalRequests.get(key) === next) terminalRequests.delete(key);
  };
  void next.then(release, release);
  return next;
}

export function getVersion() {
  return isHarmony ? harmonyRequest<string>("get_version") : tauriVersion();
}

export function readText() {
  // ArkWeb's clipboard API needs a secure context and a user gesture, so the
  // host reads the pasteboard the same way it writes it.
  return isHarmony ? harmonyRequest<string>("clipboard_read") : tauriReadText();
}

export async function writeText(text: string) {
  if (isHarmony) return harmonyRequest<void>("clipboard_write", { text });
  if (isTauri) return tauriWriteText(text);
  return navigator.clipboard.writeText(text);
}
