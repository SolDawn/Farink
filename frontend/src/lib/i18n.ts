import { useSyncExternalStore } from "react";
import { english } from "./en.ts";
import { readPreference, writePreference } from "./preferences.ts";

export type Language = "zh-CN" | "en";
const key = "farink.language";
const listeners = new Set<() => void>();
let language: Language = typeof window !== "undefined" && readPreference(key) === "en" ? "en" : "zh-CN";
if (typeof document !== "undefined") document.documentElement.lang = language;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getLanguage() {
  return language;
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, getLanguage, getLanguage);
}

export function setLanguage(next: Language) {
  if (language === next) return;
  language = next;
  document.documentElement.lang = language;
  writePreference(key, language);
  for (const listener of listeners) listener();
}

// Only app-owned strings are looked up. Host data and terminal output are never scanned.
export function tr(key: keyof typeof english, ...args: unknown[]): string {
  const pattern = language === "en" ? english[key] : key;
  return args.length ? pattern.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) : pattern;
}
