import type { IBuffer } from "@xterm/xterm";

const shellPrompts = [
  /^[\w.-]+@[\w.-]+(?::.*| [~/].*)?[#$%>]$/u,
  /^\[[\w.-]+@[\w.-]+(?:\s+[^\]]+)?\][#$%]$/u,
  /^(?:bash|sh|zsh)(?:-\d+(?:\.\d+)*)?[#$%]$/u,
  /^(?:PS )?[A-Za-z]:\\.*>$/u,
];

export function readShellPrompt(buffer: IBuffer) {
  const row = buffer.baseY + buffer.cursorY;
  const line = buffer.getLine(row);
  if (!line || line.translateToString(true, buffer.cursorX).trim()) return null;
  const prefix = line.translateToString(false, 0, buffer.cursorX);
  let text = prefix;
  let current = line;
  for (let previous = row - 1; current.isWrapped && previous >= row - 4; previous--) {
    const wrapped = buffer.getLine(previous);
    if (!wrapped) break;
    text = wrapped.translateToString(false) + text;
    current = wrapped;
  }
  const prompt = text.trim().replace(/^(?:\([^()\r\n]{1,48}\)\s*)+/, "");
  if (!shellPrompts.some((pattern) => pattern.test(prompt))) return null;
  return {
    text: text.trim(),
    key: JSON.stringify([buffer.type, row, buffer.cursorX, text]),
    prefix,
    column: buffer.cursorX,
    wrapped: line.isWrapped,
  };
}

export function readCommandAtPrompt(buffer: IBuffer, prompt: NonNullable<ReturnType<typeof readShellPrompt>>) {
  if (buffer.type !== "normal" || prompt.wrapped || buffer.cursorX < prompt.column) return null;
  const line = buffer.getLine(buffer.baseY + buffer.cursorY);
  if (!line || line.isWrapped || line.translateToString(false, 0, prompt.column) !== prompt.prefix ||
      line.translateToString(true, buffer.cursorX).trim()) return null;
  return line.translateToString(false, prompt.column, buffer.cursorX);
}
