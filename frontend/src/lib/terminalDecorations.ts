import type { IBufferCell, IBufferLine, IMarker, Terminal } from "@xterm/xterm";
import type { ResolvedTheme } from "./settings";
import type { TerminalColors } from "./terminalColors";
import { makeHighlighter, type HighlightSpan } from "./terminalHighlight.ts";

interface PaintedRow {
  marker: IMarker;
  spans: HighlightSpan[];
}

interface TextRow {
  line: IBufferLine;
  offset: number;
  end: number;
}

const MAX_DECORATIONS = 384;
const MAX_PER_ROW = 16;

// The matcher uses UTF-16 offsets. A terminal cell can contain several code units
// (combining characters) or cover two columns (CJK). Never restyle remote colors.
function cellSpans({ line, offset, end }: TextRow, cell: IBufferCell, matches: HighlightSpan[], limit: number) {
  const spans: HighlightSpan[] = [];
  let i = 0;
  for (let x = 0; x < line.length && offset < end; x++) {
    while (i < matches.length && offset >= matches[i].end) i++;
    if (i >= matches.length || !line.getCell(x, cell)) break;
    const width = cell.getWidth();
    if (!width) continue;
    const next = offset + (cell.getChars().length || 1);
    const match = matches[i];
    if (offset >= match.start && next <= match.end && cell.isFgDefault() && cell.isBgDefault() &&
        !cell.isInverse() && !cell.isInvisible()) {
      const last = spans.at(-1);
      if (last && last.end === x && last.color === match.color) last.end += width;
      else if (spans.length < limit) spans.push({ start: x, end: x + width, color: match.color });
      else break;
    }
    offset = next;
  }
  return spans;
}

function sameSpans(a: HighlightSpan[], b: HighlightSpan[]) {
  return a.length === b.length && a.every(({ start, end, color }, i) =>
    start === b[i].start && end === b[i].end && color === b[i].color);
}

export function decorateTerminal(term: Terminal, colors: TerminalColors, theme: ResolvedTheme, sensitive: () => boolean) {
  if (!colors.enabled) return;
  const highlight = makeHighlighter(colors, theme);
  let painted: PaintedRow[] = [];
  let frame: number | undefined;
  let previous = -Infinity;
  let scrolls = 0;

  function clear() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    scrolls = 0;
    for (const entry of painted) entry.marker.dispose();
    painted = [];
  }

  function draw(now: number) {
    // A write burst may trigger hundreds of scroll/parse events. Never listen
    // to onRender here: adding decorations itself requests a new xterm render.
    const interval = scrolls >= term.rows ? 96 : 32;
    if (now - previous < interval) {
      frame = requestAnimationFrame(draw);
      return;
    }
    frame = undefined;
    scrolls = 0;
    previous = now;
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return clear();
    const top = buffer.viewportY;
    const bottom = Math.min(top + term.rows, buffer.length);
    const cursor = buffer.baseY + buffer.cursorY;
    const cell = buffer.getNullCell();
    const old = new Map<number, PaintedRow>();
    for (const entry of painted) {
      const row = entry.marker.line;
      if (row < top || row >= bottom || old.has(row)) entry.marker.dispose();
      else old.set(row, entry);
    }
    painted = [];
    let remaining = MAX_DECORATIONS;
    // Spend the budget on the latest output first so a dense table cannot
    // push the prompt out of the highlighted region. Include wrap context.
    let end = bottom;
    while (end < bottom + 4 && buffer.getLine(end)?.isWrapped) end++;
    while (end > top && remaining > 0) {
      let first = end - 1;
      while (first > 0 && end - first < 8 && buffer.getLine(first)?.isWrapped) first--;
      const last = end;
      end = first;
      if (first <= cursor && last > cursor && sensitive()) continue;
      const rows: TextRow[] = [];
      let text = "";
      for (let y = first; y < last && text.length <= 4096; y++) {
        const line = buffer.getLine(y);
        if (!line) break;
        // xterm may pad a wrapped cursor row with empty cells after a resize.
        const offset = text.length;
        text += line.translateToString(true);
        rows.push({ line, offset, end: text.length });
      }
      if (!text) continue;
      const matches = highlight(text);
      if (!matches.length) continue;
      for (let i = 0; i < rows.length && remaining; i++) {
        const row = first + i;
        if (row < top || row >= bottom) continue;
        const spans = cellSpans(rows[i], cell, matches, Math.min(MAX_PER_ROW, remaining));
        if (!spans.length) continue;
        remaining -= spans.length;
        const cached = old.get(row);
        old.delete(row);
        if (cached && sameSpans(cached.spans, spans)) {
          painted.push(cached);
          continue;
        }
        cached?.marker.dispose();
        const marker = term.registerMarker(row - cursor);
        if (!marker) continue;
        painted.push({ marker, spans });
        for (const { start, end, color } of spans) {
          term.registerDecoration({ marker, x: start, width: end - start, foregroundColor: color, layer: "bottom" });
        }
      }
    }
    for (const entry of old.values()) entry.marker.dispose();
  }

  function queue() {
    if (frame === undefined && term.buffer.active.type === "normal") frame = requestAnimationFrame(draw);
  }

  const subscriptions = [
    term.onWriteParsed(queue), term.onResize(queue), term.onScroll(() => { scrolls++; queue(); }),
    term.buffer.onBufferChange(() => { clear(); queue(); }),
  ];
  queue();
  return () => {
    for (const subscription of subscriptions) subscription.dispose();
    clear();
  };
}
