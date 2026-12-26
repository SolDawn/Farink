import { tr } from "../lib/i18n.ts";
import { useEffect, useRef, useState } from "react";
import { writeText } from "../lib/platform";
import { Icon } from "./Icon";
import { ModalDialog } from "./ModalDialog";

export interface HostKeyAlert {
  host: string;
  port: number;
  expected?: string;
  actual: string;
  name: string;
}

interface HostKeyDialogProps {
  alert: HostKeyAlert;
  onCancel: () => void;
  onTrust: () => Promise<void>;
  trustLabel?: string;
}

export function HostKeyDialog({ alert, onCancel, onTrust, trustLabel }: HostKeyDialogProps) {
  const [copied, setCopied] = useState("");
  const [busy, setBusy] = useState(false);
  const timer = useRef(0);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = (label: string, value: string) => {
    void writeText(value)
      .then(() => {
        setCopied(label);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(""), 1600);
      })
      .catch(() => undefined);
  };

  const trust = () => {
    setBusy(true);
    void onTrust().finally(() => setBusy(false));
  };

  const row = (label: string, value: string) => (
    <div className="hostkey-row">
      <span className="hostkey-label">{label}</span>
      <code className="hostkey-value">{value}</code>
      <button
        className="icon-btn"
        type="button"
        aria-label={tr("复制{0}", label)}
        onClick={() => copy(label, value)}
      >
        <Icon name={copied === label ? "check" : "copy"} size={14} />
      </button>
    </div>
  );

  return (
    <ModalDialog className="hostkey-modal" label={alert.expected ? tr("主机密钥变更") : tr("确认服务器身份")}
      onCancel={() => { if (!busy) onCancel(); }}>
        <header className="modal-head">
          <h2>
            <Icon name="shield" size={16} />
            {alert.expected ? tr("服务器身份发生变化") : tr("确认服务器身份")}
          </h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onCancel} disabled={busy}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="modal-body">
          <p className="hostkey-lead">
            {alert.expected
              ? tr("「{0}」本次给出的主机密钥与本机记录不一致。服务器重装、更换密钥或中间人攻击都可能导致此变化。", alert.name)
              : tr("首次连接「{0}」，请与管理员核对下面的服务器指纹。", alert.name)}
          </p>
          <p className="hostkey-addr">
            {alert.host}:{alert.port}
          </p>
          {alert.expected && row(tr("已记录"), alert.expected)}
          {row(tr("本次"), alert.actual)}
          <p className="hostkey-note">
            {tr("核实指纹后再信任此服务器。")}
          </p>
        </div>

        <footer className="modal-foot">
          <span className="spacer" />
          <button className="btn ghost small" type="button" data-initial-focus="" onClick={onCancel} disabled={busy}>
            {tr("取消")}
          </button>
          <button className={`btn ${alert.expected ? "danger" : "primary"} small`} type="button" disabled={busy} onClick={trust}>
            {busy ? tr("正在记录…") : trustLabel ?? (alert.expected ? tr("信任并更新") : tr("信任并连接"))}
          </button>
        </footer>
    </ModalDialog>
  );
}
