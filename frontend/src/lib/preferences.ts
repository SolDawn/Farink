// Only for non-critical UI preferences. Transfer records, drafts and user
// content have their own failure handling and must not use this fallback.
let failed = false;
export function preferencesUnavailable() {
  return failed;
}
function reportFailure() {
  if (failed) return;
  failed = true;
  if (typeof window !== "undefined" && window.dispatchEvent) {
    queueMicrotask(() => window.dispatchEvent(new Event("farink-preference-error")));
  }
}

export function readPreference(key: string) {
  try { return window.localStorage.getItem(key); }
  catch { reportFailure(); return null; }
}
export function writePreference(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { reportFailure(); }
}

export function uploadExclusions() {
  const value = readPreference("farink.uploadExclusions") ?? "";
  return [...new Set(value.slice(0, 512).split(/[,，]/).map((rule) => rule.trim()).filter(Boolean))];
}
