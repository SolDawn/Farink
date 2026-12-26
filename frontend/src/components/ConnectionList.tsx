import { tr } from "../lib/i18n.ts";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePointerDrag } from "../lib/pointerDrag";
import { readPreference, writePreference } from "../lib/preferences";
import type { Connection } from "../lib/types";
import { Icon } from "./Icon";

function readNames(key: string) {
  try {
    const value = JSON.parse(readPreference(key) ?? "[]");
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
  } catch { return []; }
}

export function ConnectionList({ items, cards, grouped, variableHeight, children }: {
  items: Connection[];
  cards: boolean;
  grouped: boolean;
  variableHeight: boolean;
  children: (item: Connection) => ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(() => new Set(readNames("farink.collapsed")));
  const [order, setOrder] = useState(() => readNames("farink.groupOrder"));
  const startDrag = usePointerDrag();
  const ignoreClick = useRef(false);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const groupAt = (event: PointerEvent) =>
    document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-group-name]")?.dataset.groupName;
  const viewport = useRef<HTMLDivElement>(null);
  const [firstRow, setFirstRow] = useState(0);
  const [width, setWidth] = useState(0);
  // Card rows include a 10 px gap. Specify the grid count and height here so
  // the spacer math stays consistent across WebView scrollbar implementations.
  const rowHeight = cards ? 182 : 59;
  const columns = cards ? Math.max(1, Math.floor((width + 7) / 300)) : 1;
  const [height, setHeight] = useState(640);
  const virtual = !grouped && !variableHeight && items.length > 100;
  const groups = useMemo(() => {
    const map = new Map<string, Connection[]>();
    if (!grouped) return [];
    for (const item of items) {
      const rows = map.get(item.group) ?? [];
      rows.push(item);
      map.set(item.group, rows);
    }
    const rank = new Map(order.map((name, i) => [name, i]));
    return [...map].sort(([a], [b]) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
  }, [items, grouped, order]);
  const move = (from: string, to: string) => {
    if (from === to) return;
    const names = groups.map(([name]) => name);
    const start = names.indexOf(from);
    const end = names.indexOf(to);
    if (start < 0 || end < 0) return;
    names.splice(start, 1);
    names.splice(end, 0, from);
    const visible = new Set(names);
    const rest = order.filter((name) => !visible.has(name));
    const next = [...names, ...rest];
    setOrder(next);
    writePreference("farink.groupOrder", JSON.stringify(next));
  };
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!virtual || !el) return;
    const measure = () => {
      setHeight(el.clientHeight || 640);
      setWidth(el.clientWidth);
      setFirstRow(Math.floor(el.scrollTop / rowHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [virtual, rowHeight]);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
    setFirstRow(0);
  }, [items.length, cards, grouped]);
  const first = virtual ? Math.max(0, firstRow - 6) * columns : 0;
  const end = virtual ? Math.min(items.length, (firstRow + Math.ceil(height / rowHeight) + 7) * columns) : items.length;
  const layout = cards ? "connection-cards" : "connection-rows";
  return <div className={"conn-list" + (virtual ? " is-windowed" : "")} ref={viewport}
    onScroll={(event) => { if (virtual) setFirstRow(Math.floor(event.currentTarget.scrollTop / rowHeight)); }}
    onKeyDown={(event) => {
      if (!virtual || !["Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      const row = (event.target as HTMLElement).closest(".conn-card");
      if (!row?.parentElement) return;
      const index = first + Array.from(row.parentElement.children).indexOf(row);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : Math.min(items.length - 1, Math.max(0, index + (event.key === "ArrowUp" ? -columns : columns)));
      event.preventDefault();
      const el = event.currentTarget;
      const y = Math.floor(next / columns) * rowHeight;
      if (y < el.scrollTop || y + rowHeight > el.scrollTop + height) {
        el.scrollTop = y - (height - rowHeight) / 2;
        setFirstRow(Math.floor(el.scrollTop / rowHeight));
      }
      requestAnimationFrame(() => el.querySelector<HTMLButtonElement>('[data-row-id="' + CSS.escape(items[next].id) + '"] .conn-name')?.focus());
    }}>
    {grouped ? groups.map(([name, rows], index) => <section key={name}>
      <button className="connection-group-head" type="button" data-group-name={name} data-drag-over={dragOver === name || undefined}
        aria-expanded={!collapsed.has(name)} title={tr("点击折叠，拖动或按 Alt + ↑ / ↓ 调整顺序")}
        onPointerDown={(event) => {
          ignoreClick.current = false;
          startDrag(event, (pointer) => {
            ignoreClick.current = true;
            setDragOver(groupAt(pointer) ?? null);
          }, (pointer) => {
            setDragOver(null);
            const target = pointer && groupAt(pointer);
            if (target != null) move(name, target);
          });
        }}
        onKeyDown={(event) => {
          if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          const target = groups[index + (event.key === "ArrowUp" ? -1 : 1)];
          if (target) move(name, target[0]);
        }}
        onClick={(event) => {
          if (event.detail && ignoreClick.current) return;
          const next = new Set(collapsed);
          if (next.has(name)) next.delete(name); else next.add(name);
          setCollapsed(next);
          writePreference("farink.collapsed", JSON.stringify([...next]));
        }}>
        <Icon name={collapsed.has(name) ? "chevronRight" : "chevronDown"} size={14} />
        {name || tr("未分组")} <small>{rows.length}</small>
      </button>
      {!collapsed.has(name) && <div className={layout}>{rows.map(children)}</div>}
    </section>) : <div className={layout} style={virtual ? {
      gridTemplateColumns: cards ? `repeat(${columns}, minmax(0, 1fr))` : undefined,
      gridAutoRows: cards ? rowHeight - 10 : undefined,
      paddingTop: (first / columns) * rowHeight + (cards ? 10 : 0),
      paddingBottom: Math.ceil((items.length - end) / columns) * rowHeight + (cards ? 12 : 0),
    } : undefined}>{items.slice(first, end).map(children)}</div>}
  </div>;
}
