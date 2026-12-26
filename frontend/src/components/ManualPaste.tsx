import { useState } from "react";
import { tr } from "../lib/i18n";
import { ModalDialog } from "./ModalDialog";

export function ManualPaste({ onCancel, onPaste }: {
  onCancel: () => void;
  onPaste: (text: string) => void;
}) {
  const [text, setText] = useState("");
  return <ModalDialog className="manual-paste" label={tr("手动粘贴")} onCancel={onCancel}>
    <header className="modal-head"><h2>{tr("手动粘贴")}</h2></header>
    <div className="modal-body">
      <p className="credential-desc">{tr("未获得剪贴板读取权限。可在下方手动粘贴或输入文字，也可在系统设置中允许 Farink 读取剪贴板。")}</p>
      <textarea data-initial-focus="" className="input" rows={5} spellCheck={false}
        aria-label={tr("待粘贴的文字")} value={text} onChange={event => setText(event.currentTarget.value)} />
      {/[\r\n]/.test(text) && <p role="alert">{tr("文字中有换行，粘贴后可能立即执行命令。")}</p>}
    </div>
    <footer className="modal-foot">
      <span className="spacer" />
      <button type="button" className="btn ghost small" onClick={onCancel}>{tr("取消")}</button>
      <button type="button" className="btn primary small" disabled={!text}
        onClick={() => onPaste(text)}>{tr("粘贴到终端")}</button>
    </footer>
  </ModalDialog>;
}
