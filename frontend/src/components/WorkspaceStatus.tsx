import { getLanguage } from "../lib/i18n";
import { Icon } from "./Icon";
import "../styles/workspaceStatus.css";

export const DEFAULT_FONT_SIZE = 13;
export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 22;

export function FontControls({ size, change }: { size: number; change: (next: number) => void }) {
  const en = getLanguage() === "en";
  const smaller = en ? "Decrease font size" : "减小字号";
  const larger = en ? "Increase font size" : "增大字号";
  const reset = en ? "Reset font size" : "恢复默认字号";
  return (
    <div className="status-font" role="group" aria-label={en ? "Font size" : "字号"}>
      <button type="button" title={smaller} aria-label={smaller} disabled={size <= MIN_FONT_SIZE}
        onClick={() => change(size - 1)}><Icon name="minus" size={13} /></button>
      <button type="button" title={reset} onClick={() => change(DEFAULT_FONT_SIZE)}>{size}px</button>
      <button type="button" title={larger} aria-label={larger} disabled={size >= MAX_FONT_SIZE}
        onClick={() => change(size + 1)}><Icon name="plus" size={13} /></button>
    </div>
  );
}
