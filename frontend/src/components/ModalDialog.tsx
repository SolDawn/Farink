import { useLayoutEffect, useRef, type ReactNode } from "react";

export function ModalDialog({ className, label, labelledBy, onCancel, children }: {
  className: string;
  label?: string;
  labelledBy?: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const origin = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (origin instanceof HTMLElement && origin.isConnected && document.activeElement === document.body) {
        origin.focus({ preventScroll: true });
      }
    };
  }, []);

  return <dialog ref={ref} className={`modal ${className}`} aria-label={label} aria-labelledby={labelledBy}
    onCancel={(event) => { event.preventDefault(); onCancel(); }}>
    {children}
  </dialog>;
}
