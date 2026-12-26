import type { FileContent } from "./types.ts";

export const FULL_TEXT_LIMIT = 4 * 1024 * 1024;

export function editableText(file: FileContent) {
  return !file.truncated && !file.lossy && !file.binary;
}

export function editorText(raw: string) {
  return raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

// The browser textarea uses LF. Keep the BOM and the server's line endings on write,
// including untouched lines on either side of an edit in a mixed-ending file.
export function encodeEditorText(source: string, original: string) {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (!original.includes("\r")) return bom + source;
  const endings = original.match(/\r\n|\r|\n/g)!;
  if (endings.every((value) => value === endings[0])) return bom + source.replace(/\n/g, endings[0]);
  const before = editorText(original).split("\n");
  const after = source.split("\n");
  let prefix = 0;
  let tail = 0;
  const overlap = Math.min(before.length, after.length);
  while (prefix < overlap && before[prefix] === after[prefix]) prefix++;
  while (tail < overlap - prefix && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const result = [bom];
  for (let line = 0; line < after.length; line++) {
    result.push(after[line]);
    if (line === after.length - 1) break;
    const aligned = line >= after.length - tail ? line + before.length - after.length : line;
    result.push(endings[aligned] ?? endings[Math.max(0, prefix - 1)] ?? "\n");
  }
  return result.join("");
}

export interface FileDraft {
  base: FileContent;
  original: string;
  text: string;
  remote: FileContent | null;
}

export function freshDraft(file: FileContent): FileDraft {
  const original = editorText(file.text);
  return { base: file, original, text: original, remote: null };
}

// A re-read can arrive after a reconnect, a failed write or a manual refresh.
export function receiveFile(current: FileDraft | null, file: FileContent): FileDraft {
  if (!current || current.text === current.original) return freshDraft(file);
  if (editableText(file)) {
    if (file.text === current.base.text) return { ...current, base: file, remote: null };
    if (file.text === encodeEditorText(current.text, current.base.text)) return freshDraft(file);
  }
  return { ...current, remote: file };
}
