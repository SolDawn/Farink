import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

// The directory uses fixed-height rows, including placeholder rows. Offscreen
// entries remain in the selection model, but only the focus owner stays mounted.
const height = 32;
const overscan = 10;
export function useDirectoryWindow<T extends { entry?: { path: string } }>(
  rows: T[], container: RefObject<HTMLDivElement | null>,
  nodes: RefObject<Map<string, HTMLDivElement>>, tabStop: string | null | undefined,
  reveal: { path: string; align?: "start" } | null, levelPath?: string,
) {
  const [range, setRange] = useState({ top: 0, count: 24 });
  const pending = useRef<string | null>(null);
  const positions = useMemo(() => {
    const index = new Map<string, number>();
    rows.forEach((row, i) => { if (row.entry) index.set(row.entry.path, i); });
    return index;
  }, [rows]);
  const measure = useCallback(() => {
    const el = container.current;
    if (!el) return;
    const top = Math.floor(el.scrollTop / height);
    const count = Math.ceil((el.clientHeight || 768) / height) + 1;
    setRange((last) => last.top === top && last.count === count ? last : { top, count });
  }, [container]);
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    measure();
    return () => resize.disconnect();
  }, [container, measure]);

  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    el.style.removeProperty("--tree-home-padding");
    const pos = reveal ? positions.get(reveal.path) : undefined;
    if (levelPath) el.scrollTop = 0;
    if (pos !== undefined) {
      const offset = pos * height;
      if (reveal?.align === "start") {
        const padding = Math.max(0, el.clientHeight - (rows.length - pos) * height);
        el.style.setProperty("--tree-home-padding", padding + "px");
        el.scrollTop = offset;
      } else if (offset < el.scrollTop) el.scrollTop = offset;
      else if (offset + height > el.scrollTop + el.clientHeight) el.scrollTop = offset + height - el.clientHeight;
    }
    measure();
    // Child listings can change under the pointer. Only explicit navigation
    // should reposition the user, never an expand, filter or refresh.
  }, [reveal, levelPath, container, measure]);

  const start = Math.max(0, Math.min(range.top, rows.length - range.count) - overscan);
  const end = Math.min(rows.length, start + range.count + 2 * overscan);
  const indices = Array.from({ length: end - start }, (_, i) => i + start);
  const pinned = tabStop ? positions.get(tabStop) : undefined;
  if (pinned !== undefined && pinned < start) indices.unshift(pinned);
  if (pinned !== undefined && pinned >= end) indices.push(pinned);
  const visible = indices.map((i, j) => ({
    row: rows[i], gap: (i - (j === 0 ? 0 : indices[j - 1] + 1)) * height,
  }));
  const trailing = (rows.length - (indices.at(-1) ?? -1) - 1) * height;
  const focusEntry = (path: string) => {
    const el = container.current;
    const pos = positions.get(path);
    if (!el || pos === undefined) return;
    const node = nodes.current.get(path);
    if (node) { node.focus(); return; }
    pending.current = path;
    el.scrollTop = Math.max(0, pos * height - el.clientHeight / 2);
    measure();
  };
  useLayoutEffect(() => {
    if (!pending.current) return;
    const node = nodes.current.get(pending.current);
    pending.current = null;
    node?.focus();
  });
  return { visible, trailing, focusEntry, measure };
}
