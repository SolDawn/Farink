import { useState } from "react";
import { readPreference, writePreference } from "../lib/preferences";
import { tr } from "../lib/i18n";
import type { Connection } from "../lib/types";
import { ModalDialog } from "./ModalDialog";

const key = "farink.workspace.group";
function savedIds(): string[] {
  try {
    const ids: unknown = JSON.parse(readPreference(key) ?? "[]");
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string"))] : [];
  } catch { return []; }
}

export function SavedWorkspace({ sessions, connections, restore }: {
  sessions: Connection[]; connections: Connection[]; restore: (hosts: Connection[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(savedIds);
  const [selected, setSelected] = useState(saved);
  const hosts = saved.flatMap(id => connections.filter(c => c.id === id));
  const active = new Set(sessions.map(c => c.id));
  const pending = hosts.filter(c => selected.includes(c.id) && !active.has(c.id));
  if (!sessions.length && !saved.length) return null;
  return <>
    <button className="btn small" onClick={() => { setSelected(saved); setOpen(true); }}>{tr("工作区")}</button>
    {open && <ModalDialog className="command-broadcast" label={tr("恢复工作区")} onCancel={() => setOpen(false)}>
      <header className="modal-head"><h2>{tr("恢复工作区")}</h2></header>
      <div className="modal-body">
        <p>{tr("按顺序连接勾选的主机。终端布局使用每台主机最近保存的状态，不会重放命令。")}</p>
        <div className="batch-list">{hosts.map(c => <label key={c.id}>
          <input type="checkbox" disabled={active.has(c.id)} checked={selected.includes(c.id)}
            onChange={e => setSelected(e.target.checked ? [...selected, c.id] : selected.filter(id => id !== c.id))} />
          {c.name} · {c.username}@{c.host}:{c.port} {active.has(c.id) && tr("已连接")}
        </label>)}</div>
        <p>{tr("保存当前主机列表将替换上次记录。")}</p>
        <button className="btn small" disabled={!sessions.length} onClick={() => {
          const ids = sessions.map(c => c.id);
          writePreference(key, JSON.stringify(ids)); setSaved(ids); setSelected(ids);
        }}>{tr("保存当前主机列表")} ({sessions.length})</button>
        {saved.length > 0 && <button className="btn small ghost" onClick={() => {
          writePreference(key, null); setSaved([]); setSelected([]);
        }}>{tr("清除记录")}</button>}
      </div>
      <footer className="modal-foot">
        <button className="btn ghost" onClick={() => setOpen(false)}>{tr("关闭")}</button>
        <button className="btn primary" disabled={!pending.length} onClick={() => {
          setOpen(false); restore(pending);
        }}>{tr("恢复工作区")} ({pending.length})</button>
      </footer>
    </ModalDialog>}
  </>;
}
