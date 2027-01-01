/// <reference types="vite/client" />
import shellHooks from "./commandRecordHooks.sh?raw";

const PREFIX = "\x1b]777;Farink;";
const MAX_MARKER = 8192;
export const MAX_RECORDS = 60;
export const MAX_RECORD_OUTPUT = 64 * 1024;

export type CommandMarker =
  | { type: "ready" }
  | { type: "start"; command: string | null }
  | { type: "finish"; code: number };

export interface CommandRecord {
  id: number;
  command: string | null;
  state: "running" | "finished" | "ended";
  startedAt?: number;
  duration: number | null;
  code: number | null;
  output: string;
  truncated: boolean;
}

function shellQuote(text: string) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

// Send one printable command to readline/ZLE. printf decodes the newlines
// on the remote side after the line editor has accepted the command.
export const COMMAND_RECORD_SETUP = ` eval "$(printf '%b' ${shellQuote(
  shellHooks.trim().replaceAll("\\", "\\\\").replaceAll("\r\n", "\n").replaceAll("\n", "\\n")
)})"\r`;

function decodeMarker(payload: string): CommandMarker | null {
  if (payload === "R") return { type: "ready" };
  if (payload.startsWith("C;")) {
    try {
      const bytes = Uint8Array.from(atob(payload.slice(2)), (byte) => byte.charCodeAt(0));
      return { type: "start", command: new TextDecoder().decode(bytes) || null };
    } catch {
      return null;
    }
  }
  if (/^D;\d{1,3}$/.test(payload)) {
    return { type: "finish", code: Number(payload.slice(2)) };
  }
  return null;
}

/** OSC markers and their associated text are delivered in PTY stream order. */
export class CommandRecordStream {
  private pending = "";

  write(data: string, text: (data: string) => void, marker: (event: CommandMarker) => void) {
    let input = this.pending + data;
    this.pending = "";

    while (input) {
      const start = input.indexOf(PREFIX);
      if (start < 0) {
        // Keep only the suffix that could become a marker in the next packet.
        let partial = Math.min(input.length, PREFIX.length - 1);
        while (partial > 0 && !PREFIX.startsWith(input.slice(-partial))) partial--;
        if (partial > 0) this.pending = input.slice(-partial);
        const content = input.slice(0, input.length - partial);
        if (content) text(content);
        return;
      }
      if (start > 0) text(input.slice(0, start));
      input = input.slice(start);
      const end = input.indexOf("\x07", PREFIX.length);
      const nested = input.indexOf(PREFIX, PREFIX.length);
      if (nested >= 0 && (end < 0 || nested < end)) {
        text(input.slice(0, nested));
        input = input.slice(nested);
        continue;
      }
      if (end < 0 && input.length <= MAX_MARKER) {
        this.pending = input;
        return;
      }
      if (end < 0 || end > MAX_MARKER) {
        text(PREFIX);
        input = input.slice(PREFIX.length);
        continue;
      }
      const event = decodeMarker(input.slice(PREFIX.length, end));
      if (event) marker(event);
      else text(input.slice(0, end + 1));
      input = input.slice(end + 1);
    }
  }

  flush(text: (data: string) => void) {
    if (this.pending) text(this.pending);
    this.pending = "";
  }
}

export function plainCommandOutput(data: string) {
  return data
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[ -/]*[0-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
