export function sourceIndent(
  text: string, start: number, end: number, unit: string, outdent: boolean,
) {
  if (start === end && !outdent) {
    return { from: start, to: end, insert: unit, start: start + unit.length, end: start + unit.length };
  }
  const from = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const next = text.indexOf("\n", last);
  const to = next === -1 ? text.length : next;
  const lines = text.slice(from, to).split("\n");
  const firstIndent = /^\t|^ +/.exec(lines[0])?.[0].length ?? 0;
  const width = unit === "\t" ? 4 : unit.length;
  const insert = lines.map((line) => {
    if (!outdent) return unit + line;
    if (line[0] === "\t") return line.slice(1);
    const spaces = /^ */.exec(line)![0].length;
    return line.slice(Math.min(spaces, width));
  }).join("\n");
  if (outdent && insert === text.slice(from, to)) return null;
  const newStart = outdent ? Math.max(from, start - Math.min(firstIndent, width)) : start + unit.length;
  return { from, to, insert, start: newStart, end: Math.max(newStart, end + insert.length - (to - from)) };
}
