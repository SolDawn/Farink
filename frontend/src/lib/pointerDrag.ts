import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

/** Tracks app drags independently of the webview's native file drop handler. */
export function usePointerDrag() {
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  return (
    event: ReactPointerEvent<HTMLElement>,
    onMove: (event: PointerEvent) => void,
    onEnd: (event: PointerEvent | null) => void,
  ) => {
    if (event.button !== 0 || !event.isPrimary) return;
    cancel.current?.();
    const { clientX, clientY, pointerId, currentTarget: target } = event;
    let dragging = false;

    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancelled);
      window.removeEventListener("blur", abort);
      window.removeEventListener("keydown", keydown);
      target.removeEventListener("lostpointercapture", cancelled);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      cancel.current = null;
    };
    const abort = () => {
      cleanup();
      if (dragging) onEnd(null);
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(next.clientX - clientX, next.clientY - clientY) < 5) return;
        dragging = true;
        target.setPointerCapture(pointerId);
      }
      onMove(next);
    };
    const up = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      cleanup();
      if (dragging) onEnd(next);
    };
    const cancelled = (next: PointerEvent) => {
      if (next.pointerId === pointerId) abort();
    };
    const keydown = (next: KeyboardEvent) => {
      if (next.key !== "Escape") return;
      if (dragging) next.preventDefault();
      abort();
    };

    cancel.current = abort;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancelled);
    window.addEventListener("blur", abort);
    window.addEventListener("keydown", keydown);
    target.addEventListener("lostpointercapture", cancelled);
  };
}
