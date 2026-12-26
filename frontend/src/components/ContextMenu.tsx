import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Icon, type IconName } from "./Icon";

interface MenuItem {
  id?: string | number;
  label: string;
  title?: string;
  icon?: IconName;
  current?: boolean;
  status?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  shortcut?: string;
}

interface MenuCommand extends MenuItem {
  onSelect: () => void;
  children?: never;
}

export type MenuAction = MenuCommand | (MenuItem & { children: MenuCommand[]; onSelect?: never });

interface ContextMenuProps {
  x: number;
  y: number;
  actions: MenuAction[];
  onClose: () => void;
  focusOnOpen?: boolean;
  onReturnFocus?: () => void;
  label?: string;
  className?: string;
  alignEnd?: boolean;
}

function moveFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
  if (buttons.length === 0) return;
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  const next = index < 0 ? (step === 1 ? 0 : buttons.length - 1) : (index + step + buttons.length) % buttons.length;
  buttons[next]?.focus();
  event.preventDefault();
}

export function ContextMenu({ x, y, actions, onClose, focusOnOpen, onReturnFocus, label, className, alignEnd }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x, y });
  const [submenuPosition, setSubmenuPosition] = useState({ x, y });
  const [submenu, setSubmenu] = useState<{ label: string; anchor: HTMLButtonElement; focus: boolean } | null>(null);
  const submenuActions = submenu && actions.find((action) => action.label === submenu.label)?.children;

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    setPosition({
      x: Math.max(4, Math.min(alignEnd ? x - node.offsetWidth : x, window.innerWidth - node.offsetWidth - 6)),
      y: Math.max(4, Math.min(y, window.innerHeight - node.offsetHeight - 6)),
    });
  }, [x, y, actions.length, alignEnd]);

  useLayoutEffect(() => {
    if (!submenu || !ref.current || !submenuRef.current) return;
    const menuRight = position.x + ref.current.offsetWidth;
    const rowTop = position.y + submenu.anchor.offsetTop;
    const child = submenuRef.current;
    const left = menuRight + child.offsetWidth <= window.innerWidth - 5
      ? menuRight - 1
      : position.x - child.offsetWidth + 1;
    setSubmenuPosition({
      x: Math.max(4, left),
      y: Math.max(4, Math.min(rowTop - 5, window.innerHeight - child.offsetHeight - 6)),
    });
    if (submenu.focus) child.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  }, [submenu, position]);

  useLayoutEffect(() => {
    if (!focusOnOpen) return;
    const menu = ref.current;
    const selected = menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]:enabled');
    const first = menu?.querySelector<HTMLButtonElement>("button:enabled");
    (selected ?? first)?.focus({ preventScroll: true });
    if (menu && selected && selected.offsetTop + selected.offsetHeight > menu.clientHeight) {
      menu.scrollTop = selected.offsetTop + selected.offsetHeight - menu.clientHeight + 4;
    }
  }, [focusOnOpen]);

  useEffect(() => {
    const close = () => onClose();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
        onReturnFocus?.();
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose, onReturnFocus]);

  const renderItems = (items: MenuAction[], main: boolean) => items.map((action, index) => {
    if (action.separator) return <div className="ctx-sep" role="separator" key={`sep-${index}`} />;
    const expanded = action.children ? submenu?.label === action.label : undefined;
    const openSubmenu = (anchor: HTMLButtonElement, focus: boolean) =>
      setSubmenu({ label: action.label, anchor, focus });
    return (
      <button
        key={action.id ?? action.label}
        className={`ctx-item ${action.danger ? "is-danger" : ""}`}
        type="button"
        role={action.current === undefined ? "menuitem" : "menuitemradio"}
        aria-checked={action.current}
        title={action.title}
        disabled={action.disabled}
        aria-haspopup={action.children ? "menu" : undefined}
        aria-expanded={expanded}
        aria-keyshortcuts={action.shortcut}
        onPointerEnter={main ? (event) => {
          if (action.children && !action.disabled) {
            if (!expanded) openSubmenu(event.currentTarget, false);
          } else {
            setSubmenu(null);
          }
        } : undefined}
        onFocus={main ? (event) => {
          if (submenu?.anchor !== event.currentTarget) setSubmenu(null);
        } : undefined}
        onKeyDown={action.children ? (event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            openSubmenu(event.currentTarget, true);
          }
        } : undefined}
        onClick={(event) => {
          if (action.children) {
            openSubmenu(event.currentTarget, true);
          } else {
            onClose();
            onReturnFocus?.();
            action.onSelect();
          }
        }}
      >
        <span className="ctx-icon">
          {action.icon && <Icon name={action.icon} size={13} />}
        </span>
        <span className="ctx-item-label">{action.label}</span>
        {action.status && <span className="ctx-trailing ctx-item-status">{action.status}</span>}
        {action.shortcut && (
          <kbd className="ctx-trailing ctx-shortcut" aria-hidden="true">
            {action.shortcut.replace("Control", "Ctrl").replace("Meta+", "⌘")}
          </kbd>
        )}
        {action.children && <Icon name="chevronRight" size={13} className="ctx-trailing" />}
      </button>
    );
  });

  return (
    <>
      <div
        ref={ref}
        className={className ? `ctx-menu ${className}` : "ctx-menu"}
        style={{ left: position.x, top: position.y }}
        role="menu"
        aria-label={label}
        onMouseDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={moveFocus}
      >
        {renderItems(actions, true)}
      </div>
      {submenu && submenuActions && (
        <div
          ref={submenuRef}
          className="ctx-menu ctx-submenu"
          style={{ left: submenuPosition.x, top: submenuPosition.y }}
          role="menu"
          aria-label={submenu.label}
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "Escape") {
              event.preventDefault();
              submenu.anchor.focus({ preventScroll: true });
              setSubmenu(null);
              return;
            }
            moveFocus(event);
          }}
        >
          {renderItems(submenuActions, false)}
        </div>
      )}
    </>
  );
}
