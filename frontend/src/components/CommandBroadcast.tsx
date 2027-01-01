import { tr } from "../lib/i18n.ts";
import { useRef, useState } from "react";
import type { TerminalCommandControl } from "./TerminalTabs";
import type { ToastLevel } from "../lib/types";
import { ModalDialog } from "./ModalDialog";

export type BroadcastTarget = { id: number; title: string; session: string; control: TerminalCommandControl };

export function CommandBroadcast({ host, multiple, targets, onClose, onNotify }: {
  host: string;
  multiple?: boolean;
  targets: BroadcastTarget[];
  onClose: () => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}) {
  const [command, setCommand] = useState("");
  const [selected, setSelected] = useState<number[]>([]);
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const [delivery, setDelivery] = useState<Map<number, string> | null>(null);
  const recipients = targets.filter((target) => selected.includes(target.id));
  const valid = recipients.length >= 2 && command.trim() && !/[\x00-\x1f\x7f]/.test(command);
  const send = async () => {
    if (!review || !valid || sending.current) return;
    if (recipients.some(({ session, control }) => control.promptSession() !== session)) {
      setError(tr("终端已重连、关闭或离开提示符。未发送命令，请关闭后重新选择。"));
      return;
    }
    sending.current = true;
    setDelivery(new Map(recipients.map(({ id }) => [id, tr("发送中…")])));
    const results = await Promise.allSettled(recipients.map(async ({ control }) => {
      const task = control.run(command, false);
      if (!task) throw new Error(tr("终端不可用"));
      await task;
    }));
    const failed = recipients.filter((_, i) => results[i].status === "rejected");
    onNotify(failed.length ? tr("发送失败，请逐个检查 ") + failed.map((t) => t.title).join("、")
      : tr("已向 ") + recipients.length + tr(" 个终端发送命令"), failed.length ? "error" : "success");
    sending.current = false;
    if (failed.length) {
      setDelivery(new Map(recipients.map(({ id }, index) => [id, results[index].status === "fulfilled" ? tr("已发送") : tr("发送失败")])));
    } else onClose();
  };
  return <ModalDialog className="command-broadcast" label={tr("批量发送命令")} onCancel={() => { if (!sending.current) onClose(); }}>
    <header className="modal-head"><h2>{delivery ? tr("命令发送状态") : review ? tr("确认发送到以下终端？") : tr("批量发送命令")}</h2></header>
    <div className="modal-body">
      <p>{host} {multiple ? tr("只发送到勾选且处于提示符的终端。请勿输入密码。") : tr("· 仅限本工作区处于 Shell 提示符的终端。命令会立即执行，请勿输入密码。")}</p>
      {review ? <pre>{command}</pre> : <input className="input" data-initial-focus="" aria-label={tr("单行命令")}
        autoComplete="off" spellCheck={false} maxLength={4096} placeholder={tr("输入单行命令")} value={command}
        onPaste={(event) => {
          if (/[\r\n]/.test(event.clipboardData.getData("text"))) {
            event.preventDefault();
            setError(tr("仅支持单行命令"));
          }
        }} onChange={(event) => { setCommand(event.target.value); setError(""); }} />}
      <div className="batch-list">{(review ? recipients : targets).map(({ id, title }) =>
        <label key={id}>
          {!review && <input type="checkbox" checked={selected.includes(id)} onChange={(event) =>
            setSelected(event.target.checked ? [...selected, id] : selected.filter((i) => i !== id))} />}
          {title} <small>#{id} {delivery?.get(id)}</small>
        </label>)}</div>
      {error && <p role="alert" className="close-error">{error}</p>}
    </div>
    <footer className="modal-foot">
      <button className="btn ghost small" onClick={() => { if (!sending.current) onClose(); }} disabled={sending.current}>{delivery ? tr("完成") : tr("取消")}</button>
      <span className="spacer" />
      {delivery ? <small role="status">{tr("请在对应终端查看执行结果")}</small> : review ? <button className="btn primary small" disabled={!!error} onClick={() => void send()}>
        {tr("确认发送到")} {recipients.length} {tr("个终端")}</button> :
        <button className="btn primary small" disabled={!valid || !!error} onClick={() => setReview(true)}>{tr("核对命令与终端")}</button>}
    </footer>
  </ModalDialog>;
}
