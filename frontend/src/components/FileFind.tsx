import { tr } from "../lib/i18n.ts";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "./Icon";

type TextRun = { node: Text; end: number };
type TextGroup = { text: string; runs: TextRun[]; offset: number };
const BLOCKS = "p,h1,h2,h3,h4,h5,h6,li,td,th,pre";
const MATCHES = "file-find-matches";
const CURRENT = "file-find-current";

function textGroups(root: HTMLElement) {
  const groups: TextGroup[] = [];
  for (const element of root.querySelectorAll<HTMLElement>("[data-file-find]")) {
    if (!element.getClientRects().length) continue;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let block: Element | null = null;
    let group: TextGroup | undefined;
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const nextBlock = element.dataset.fileFind === "blocks"
        ? node.parentElement?.closest(BLOCKS) ?? element : element;
      if (!group || block !== nextBlock) {
        block = nextBlock;
        group = { text: "", runs: [], offset: Number(element.dataset.fileOffset ?? 0) };
        groups.push(group);
      }
      group.text += node.data;
      group.runs.push({ node, end: group.text.length });
    }
  }
  return groups;
}

function makeRange(group: TextGroup, from: number, to: number) {
  const point = (offset: number) => {
    let low = 0;
    let high = group.runs.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (group.runs[mid].end < offset) low = mid + 1;
      else high = mid;
    }
    return [group.runs[low].node, offset - (group.runs[low - 1]?.end ?? 0)] as const;
  };
  const range = document.createRange();
  range.setStart(...point(from));
  range.setEnd(...point(to));
  return range;
}

function revealRange(range: Range, root: HTMLElement) {
  const element = range.startContainer.parentElement;
  const editor = element?.closest(".file-source")?.querySelector("textarea");
  for (let node = element; node && node !== root; node = node.parentElement) {
    const scroller = node.matches(".file-source") ? editor : node;
    if (!scroller) continue;
    const { overflowX, overflowY } = getComputedStyle(scroller);
    const bounds = scroller.getBoundingClientRect();
    const match = range.getBoundingClientRect();
    if (/(auto|scroll)/.test(overflowY) && (match.top < bounds.top + 6 || match.bottom > bounds.bottom - 6)) {
      scroller.scrollTop += match.top - bounds.top - (scroller.clientHeight - match.height) / 2;
    }
    if (/(auto|scroll)/.test(overflowX) && (match.left < bounds.left + 6 || match.right > bounds.right - 6)) {
      scroller.scrollLeft += match.left - bounds.left - Math.min(24, scroller.clientWidth / 4);
    }
  }
}

export function useFileFind(root: RefObject<HTMLElement | null>, active: boolean, surface: string, logicalText?: string) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [requested, setRequested] = useState({ index: 0 });
  const [result, setResult] = useState({ count: 0, index: 0, offset: -1 });
  const locate = useRef(true);
  const input = useRef<HTMLInputElement>(null);
  // Walking the rendered text costs as much as the search itself, so it only
  // runs again when the document actually changed.
  const groupsRef = useRef<{ scope: HTMLElement; groups: TextGroup[] } | null>(null);

  const show = useCallback(() => {
    setOpen(true);
    input.current?.focus();
    input.current?.select();
  }, []);
  useLayoutEffect(() => {
    if (open && active) input.current?.focus({ preventScroll: true });
  }, [open, active]);
  useLayoutEffect(() => { locate.current = true; }, [query, requested, surface]);

  useLayoutEffect(() => {
    const scope = root.current;
    if (!scope || !open || !active || !query) {
      setResult({ count: 0, index: 0, offset: -1 });
      return;
    }
    const regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    let frame = 0;
    let selected: Range | undefined;
    const readGroups = () => {
      if (groupsRef.current?.scope !== scope) groupsRef.current = { scope, groups: textGroups(scope) };
      return groupsRef.current.groups;
    };
    const update = () => {
      const groups = readGroups();
      const searchable = logicalText === undefined ? groups : [{ text: logicalText, runs: [], offset: 0 }];
      const matches = searchable.map((group) => {
        const positions: number[] = [];
        regex.lastIndex = 0;
        for (let match = regex.exec(group.text); match; match = regex.exec(group.text)) positions.push(match.index);
        return positions;
      });
      const count = matches.reduce((total, positions) => total + positions.length, 0);
      const index = Math.min(requested.index, Math.max(0, count - 1));
      let relative = index;
      const groupIndex = matches.findIndex((positions) => {
        if (relative < positions.length) return true;
        relative -= positions.length;
        return false;
      });
      const offset = groupIndex === -1 ? -1 : matches[groupIndex][relative];
      setResult((previous) => {
        const nextOffset = logicalText === undefined ? -1 : offset;
        return previous.count === count && previous.index === index && previous.offset === nextOffset
          ? previous : { count, index, offset: nextOffset };
      });

      const ranges: Range[] = [];
      let current: Range | undefined;
      if (logicalText === undefined) {
        for (let i = 0; i < groups.length && ranges.length < 300; i++) {
          for (const start of matches[i]) {
            ranges.push(makeRange(groups[i], start, start + query.length));
            if (ranges.length === 300) break;
          }
        }
        if (groupIndex !== -1) current = makeRange(groups[groupIndex], offset, offset + query.length);
      } else {
        for (const group of groups) {
          if (offset >= group.offset && offset + query.length <= group.offset + group.text.length) {
            current = makeRange(group, offset - group.offset, offset - group.offset + query.length);
          }
          if (ranges.length >= 300) continue;
          regex.lastIndex = 0;
          for (let match = regex.exec(group.text); match && ranges.length < 300; match = regex.exec(group.text)) {
            ranges.push(makeRange(group, match.index, match.index + query.length));
          }
        }
      }
      if (typeof Highlight === "function" && CSS.highlights) {
        CSS.highlights.set(MATCHES, new Highlight(...ranges));
        const highlighted = new Highlight(...(current ? [current] : []));
        highlighted.priority = 1;
        CSS.highlights.set(CURRENT, highlighted);
      }
      if (current && locate.current) {
        locate.current = false;
        revealRange(current, scope);
        if (typeof Highlight !== "function" || !CSS.highlights) {
          const editor = current.startContainer.parentElement?.closest(".file-source")?.querySelector("textarea");
          if (editor) {
            editor.setSelectionRange(offset, offset + query.length);
          } else {
            const selection = document.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(current);
            selected = current;
          }
        }
      }
    };
    update();
    // The walk skips anything without a box, so a scroll can change which
    // groups exist without mutating a node.
    const forget = () => { groupsRef.current = null; };
    const observer = new MutationObserver((records) => {
      if (!records.some(({ target }) => (target instanceof Element ? target : target.parentElement)?.closest(".file-document-body"))) return;
      forget();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    observer.observe(scope, { childList: true, characterData: true, subtree: true });
    scope.addEventListener("scroll", forget, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      scope.removeEventListener("scroll", forget, { capture: true });
      cancelAnimationFrame(frame);
      CSS.highlights?.delete(MATCHES);
      CSS.highlights?.delete(CURRENT);
      const selection = document.getSelection();
      if (selected && selection?.rangeCount && selection.getRangeAt(0) === selected) selection.removeAllRanges();
    };
  }, [root, active, open, query, requested, surface, logicalText]);

  return {
    open, query, result, input, show, requested,
    close: () => setOpen(false),
    change: (value: string) => { setQuery(value); setRequested({ index: 0 }); },
    step: (delta: number) => {
      if (!result.count) return;
      locate.current = true;
      setRequested({ index: (result.index + delta + result.count) % result.count });
    },
  };
}

export function FileFindBar({ find, scope, onClose }: {
  find: ReturnType<typeof useFileFind>;
  scope: string;
  onClose: () => void;
}) {
  return <div className="file-find" role="search" aria-label={tr("在文件中查找")}>
    <input ref={find.input} type="search" value={find.query} placeholder={tr("查找内容")} aria-label={tr("查找内容")}
      onChange={(event) => find.change(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        find.step(event.shiftKey ? -1 : 1);
      }} />
    <span role="status">{find.query && (find.result.count ? `${find.result.index + 1} / ${find.result.count}` : tr("无匹配"))}</span>
    <span className="file-find-scope" title={scope}>{scope}</span>
    <button type="button" className="icon-btn small" aria-label={tr("上一个匹配")} title={tr("上一个匹配 (Shift+Enter)")}
      disabled={!find.result.count} onClick={() => find.step(-1)}><Icon name="chevronUp" size={14} /></button>
    <button type="button" className="icon-btn small" aria-label={tr("下一个匹配")} title={tr("下一个匹配 (Enter)")}
      disabled={!find.result.count} onClick={() => find.step(1)}><Icon name="chevronDown" size={14} /></button>
    <button type="button" className="icon-btn small" aria-label={tr("关闭查找")} title={tr("关闭查找 (Esc)")}
      onClick={onClose}><Icon name="close" size={14} /></button>
  </div>;
}
