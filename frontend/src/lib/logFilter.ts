export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = typeof LOG_LEVELS[number];

function normalizeLevel(value: unknown) {
  if (typeof value !== "string") return "";
  const level = value.trim().toLowerCase();
  if (level === "warning") return "warn";
  if (level === "critical" || level === "panic") return "fatal";
  return level;
}

export function filterLog(text: string, query: string, level: LogLevel | "", jsonl: boolean) {
  const search = query.toLowerCase();
  const lines = text.split("\n");
  const terminated = lines.at(-1) === "";
  if (terminated) lines.pop();
  const filtered = lines.filter((line) => {
    if (search && !line.toLowerCase().includes(search)) return false;
    if (!level) return true;
    if (jsonl) {
      try {
        const record = JSON.parse(line);
        return normalizeLevel(record?.level ?? record?.severity) === level;
      } catch {
        return false;
      }
    }
    const tag = /(?:^|[\s[|])(fatal|critical|panic|error|warn(?:ing)?|info|debug|trace)(?=$|[\s\]:|])/i.exec(line)?.[1];
    return normalizeLevel(tag) === level;
  });
  return { text: filtered.join("\n") + (terminated && filtered.length ? "\n" : ""), count: filtered.length, total: lines.length };
}
