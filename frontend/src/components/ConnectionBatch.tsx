import { tr } from "../lib/i18n.ts";
import { useState } from "react";
import type { Connection } from "../lib/types";
import { errorMessage } from "../lib/error";
import { ModalDialog } from "./ModalDialog";

export function ConnectionBatch({ items, groups, onApply, onResult, onClose }: {
  items: Connection[]; groups: string[];
  onApply: (item: Connection, group: string | null) => Promise<void | "removed" | "hidden" | "jumpHost">;
  onResult?: (message: string, level: "success") => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(new Set<string>());
  const [group, setGroup] = useState("");
  const [confirm, setConfirm] = useState<Connection[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const targets = items.filter((item) => selected.has(item.id));
  const apply = async (batch: Connection[], destination: string | null) => {
    if (!batch.length || busy) return;
    setBusy(true);
    const errors: string[] = [];
    const counts = { removed: 0, hidden: 0, jumpHost: 0 };
    const failed = new Set<string>();
    // OpenSSH config is shared by all rows. Serialize writes and retain failures.
    for (const item of batch) {
      try {
        const result = await onApply(item, destination);
        if (result) counts[result]++;
      }
      catch (error) { errors.push(item.name + " · " + errorMessage(error)); failed.add(item.id); }
    }
    if (destination === null && failed.size < batch.length) {
      onResult?.(tr("已删除 {0} 项，隐藏外部连接 {1} 项、跳板机 {2} 项", counts.removed, counts.hidden, counts.jumpHost), "success");
    }
    setProblems(errors);
    setSelected(failed);
    setBusy(false);
    setConfirm(null);
    if (!errors.length) onClose();
  };
  return <ModalDialog className="connection-batch" label={tr("批量管理连接")}
    onCancel={() => { if (!busy) { if (confirm) setConfirm(null); else onClose(); } }}>
    <header className="modal-head"><h2>{confirm ? tr("确认移除以下连接？") : tr("批量管理连接")}</h2></header>
    <div className="modal-body">
      {confirm ? <p role="alert">{tr("将删除无依赖的 Farink 托管配置。外部连接和仍被引用的跳板机只会隐藏，可从首页恢复。除跳板机外，相关已记住的凭据将清除。")}</p>
        : <p>{tr("仅列出筛选结果中未打开的可编辑连接。已选择")} {targets.length} {tr("项。")}</p>}
      {problems.map((text, i) => <p key={i} className="close-error" role="alert">{text}</p>)}
      {!confirm && <button type="button" className="btn small ghost" disabled={busy} onClick={() =>
        setSelected(new Set(targets.length === items.length ? [] : items.map((item) => item.id)))}>
        {targets.length === items.length ? tr("取消全选") : tr("全选")}</button>}
      <div className="batch-list">{(confirm ?? items).map((item) =>
        <label key={item.id}>
          {!confirm && <input type="checkbox" disabled={busy} checked={selected.has(item.id)} onChange={(event) => {
            const next = new Set(selected);
            if (event.target.checked) next.add(item.id); else next.delete(item.id);
            setSelected(next);
          }}/>}
          <span>{item.name}</span><small>{item.username}@{item.host}:{item.port} · {item.group}</small>
        </label>)}</div>
      {!confirm && <><input className="input" aria-label={tr("目标分组")} placeholder={tr("选择或输入目标分组")} disabled={busy}
        list="batch-groups" maxLength={64} value={group} onChange={(event) => setGroup(event.target.value)} />
        <datalist id="batch-groups">{groups.map((name) => <option value={name} key={name} />)}</datalist></>}
    </div>
    <footer className="modal-foot">
      <button className="btn ghost small" type="button" data-initial-focus="" disabled={busy}
        onClick={() => confirm ? setConfirm(null) : onClose()}>{confirm ? tr("返回") : tr("关闭")}</button>
      <span className="spacer" />
      {confirm ? <button className="btn danger small" disabled={busy} onClick={() => void apply(confirm, null)}>
        {busy ? tr("正在移除…") : tr("确认移除 ") + confirm.length + tr(" 项")}</button>
        : <><button className="btn danger small" disabled={busy || !targets.length} onClick={() => setConfirm(targets)}>{tr("移除…")}</button>
          <button className="btn primary small" disabled={busy || !targets.length || !group.trim()}
            onClick={() => void apply(targets, group.trim())}>{busy ? tr("处理中…") : tr("移动到分组")}</button></>}
    </footer>
  </ModalDialog>;
}
