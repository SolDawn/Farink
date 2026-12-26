export function formatSize(value: number) {
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(1)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

/** Joins a path using the separator the parent already uses (POSIX or Windows). */
export function joinPath(dir: string, name: string) {
  if (dir.endsWith("/") || dir.endsWith("\\")) return `${dir}${name}`;
  const separator = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return `${dir}${separator}${name}`;
}

/** Parent of a POSIX or Windows path. */
export function parentPath(path: string) {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (index < 0) return null;
  if (index === 0) return path.slice(0, 1);
  const parent = path.slice(0, index);
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}
