import { tr } from "../lib/i18n.ts";
import { useEffect, useState } from "react";
import { invoke } from "../lib/platform";
import { errorMessage } from "../lib/error";
import type { Connection } from "../lib/types";
import { ModalDialog } from "./ModalDialog";

export function HiddenConnections({ reload, close }: { reload: () => Promise<void>; close: () => void }) {
  const [items, setItems] = useState<Connection[]>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void invoke<Connection[]>("list_hidden_connections").then(
      (result) => { if (active) setItems(result); },
      (reason) => { if (active) setError(errorMessage(reason)); },
    );
    return () => { active = false; };
  }, [attempt]);
  const restore = async (original: Connection) => {
    setBusy(original.id);
    setError("");
    try {
      await invoke("restore_connection", { original });
      setItems((current) => current?.filter((item) => item.id !== original.id));
      await reload();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally { setBusy(""); }
  };
  return <ModalDialog className="connection-batch" label={tr("已隐藏的连接")} onCancel={() => !busy && close()}>
    <header className="modal-head"><h2>{tr("已隐藏的连接")}</h2></header>
    <div className="modal-body">
      <p>{tr("恢复后，连接将重新显示在首页。已清除的凭据需要重新输入。")}</p>
      {error && <p className="close-error" role="alert">{error}</p>}
      {!error && !items?.length && <p role="status">{items ? tr("暂无隐藏的连接") : tr("正在读取配置…")}</p>}
      <div className="batch-list">{items?.map((item) => <div key={item.id} className="restore-item">
        <span>{item.name}<small>{item.username}@{item.host}:{item.port}</small></span>
        <button className="btn small ghost" disabled={!!busy} onClick={() => void restore(item)}>
          {busy === item.id ? tr("恢复中…") : tr("恢复")}</button>
      </div>)}</div>
    </div>
    <footer className="modal-foot">
      <button className="btn small ghost" disabled={!!busy} onClick={() => setAttempt((n) => n + 1)}>{tr("重新读取")}</button>
      <span className="spacer" />
      <button className="btn small primary" data-initial-focus="" disabled={!!busy} onClick={close}>{tr("完成")}</button>
    </footer>
  </ModalDialog>;
}
