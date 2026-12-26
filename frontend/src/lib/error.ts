import { getLanguage } from "./i18n.ts";
import { english } from "./en.ts";

// Match only known application messages. Keep diagnostics and server text verbatim.
function localizeError(message: string, jumpHost?: string) {
  if (getLanguage() !== "en") return message;
  const prefix = jumpHost && message.startsWith(`跳板机 ${jumpHost}：`) ? `跳板机 ${jumpHost}：` : "";
  const key = message.slice(prefix.length);
  if (!Object.hasOwn(english, key)) return message;
  return (prefix ? `Jump host ${jumpHost}: ` : "") + english[key as keyof typeof english];
}

/** The structured error returned by the Rust commands. */
export interface ErrorInfo {
  code: string;
  /** Short copy for the UI. */
  message: string;
  /** Raw cause; only for 详情 disclosure and the console. */
  detail: string;
  host?: string;
  port?: number;
  expected?: string;
  actual?: string;
  jumpHost?: string;
}

export function describeError(error: unknown): ErrorInfo {
  if (error && typeof error === "object" && typeof (error as ErrorInfo).message === "string") {
    const info = error as ErrorInfo;
    return { ...info, code: info.code || "unknown", message: localizeError(info.message, info.jumpHost), detail: info.detail || info.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: "unknown", message: localizeError(message), detail: message };
}

/** Show a short message and log the cause for debugging. */
export function errorMessage(error: unknown): string {
  const info = describeError(error);
  logError(info);
  return info.message;
}

export function logError(info: ErrorInfo): void {
  if (info.detail !== info.message) console.warn("[farink]", info.code, info.detail);
}
