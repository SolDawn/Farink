import { tr } from "../lib/i18n.ts";
import { useState } from "react";
import { Icon } from "./Icon";
import { ModalDialog } from "./ModalDialog";

interface CredentialDialogProps {
  address: string;
  kind: string;
  /** 询问的是跳板机而不是目标主机。 */
  hop?: boolean;
  rejected?: boolean;
  onCancel: () => void;
  onSubmit: (secret: string, remember: boolean) => void;
}

export function CredentialDialog({
  address,
  kind,
  hop,
  rejected,
  onCancel,
  onSubmit,
}: CredentialDialogProps) {
  const [value, setValue] = useState("");
  const [remember, setRemember] = useState(true);
  const passphrase = kind === "passphrase";

  const submit = () => {
    if (!value) return;
    onSubmit(value, remember);
  };

  return (
    <ModalDialog className="credential-modal" labelledBy="credential-title" onCancel={onCancel}>
        <header className="modal-head">
          <h2 id="credential-title">
            {hop ? tr("跳板机 · {0}", passphrase ? tr("输入私钥口令") : tr("输入登录密码"))
              : passphrase ? tr("输入私钥口令") : tr("输入登录密码")}
          </h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onCancel}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="modal-body">
          <p className="credential-desc">
            {hop ? tr("跳板机 ") : ""}
            {address} {tr("需要")}
            {passphrase ? tr("私钥口令") : tr("密码")}{tr("才能连接。")}
          </p>
          {rejected && <p className="credential-desc" role="alert">{tr("凭据未通过验证，请重新输入。")}</p>}
          <label className="field">
            <span className="field-label">{passphrase ? tr("私钥口令") : tr("登录密码")}</span>
            <input
              className="input"
              type="password"
              value={value}
              data-initial-focus=""
              placeholder="••••••••"
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) submit();
              }}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            <span>{tr("保存到系统凭据管理器，下次自动登录")}</span>
          </label>
        </div>

        <footer className="modal-foot">
          <span className="spacer" />
          <button className="btn ghost small" type="button" onClick={onCancel}>
            {tr("取消")}
          </button>
          <button className="btn primary small" type="button" disabled={!value} onClick={submit}>
            {tr("连接")}
          </button>
        </footer>
    </ModalDialog>
  );
}
