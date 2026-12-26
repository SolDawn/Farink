import { useState } from "react";
import { tr } from "../lib/i18n";
import { isHarmony } from "../lib/platform";
import { parameters, renderTemplate, type TerminalLog } from "../lib/sessionTools";
import type { Snippet } from "../lib/snippets";
import { ModalDialog } from "./ModalDialog";
import "../styles/sessionTools.css";

export function TemplateDialog({ snippet, onRun, onCancel }: {
  snippet: Snippet;
  onRun: (command: string) => void;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(new Map<string, string>());
  const names = parameters(snippet.command);
  const command = renderTemplate(snippet.command, values);
  return <ModalDialog className="session-tools-modal" label={snippet.name} onCancel={onCancel}>
    <header className="modal-head"><h2>{snippet.name}</h2></header>
    <div className="modal-body">
      <p className="form-note">{tr("请核对命令，不要填入密码或令牌。命令可能被终端或远端历史记录保存。")}</p>
      {names.length === 0 && <p role="alert">{tr("请检查参数格式，最多 12 个参数。")}</p>}
      {names.map((name, index) => <label key={name} className="field">
        <span className="field-label">{name}</span>
        <input className="input mono" autoComplete="off" spellCheck={false} maxLength={1024}
          data-initial-focus={index === 0 ? "" : undefined} value={values.get(name) ?? ""}
          onChange={(event) => setValues(new Map(values).set(name, event.target.value))} />
      </label>)}
      <pre aria-label={tr("完整命令预览")}>{command ?? snippet.command}</pre>
    </div>
    <footer className="modal-foot">
      <button type="button" className="btn small" onClick={onCancel}>{tr("取消")}</button>
      <button type="button" className="btn primary small" disabled={!command} onClick={() => command && onRun(command)}>
        {tr("当前终端运行")}
      </button>
    </footer>
  </ModalDialog>;
}

export interface Recording {
  tabId: number;
  log: TerminalLog;
  stopped: boolean;
}

export function SessionTools({ current, recording, recordingTitle, onStart, onStop, onSave, onDiscard, onTmux, onCancel }: {
  current: string;
  recording: Recording | null;
  recordingTitle?: string;
  onStart: () => void;
  onStop: () => void;
  onSave: () => Promise<void>;
  onDiscard: () => void;
  onTmux: () => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return <ModalDialog className="session-tools-modal" label={tr("终端工具")} onCancel={() => !busy && onCancel()}>
    <header className="modal-head"><h2>{tr("终端工具")}</h2></header>
    <div className="modal-body">
      <div className="session-tool">
        <strong>{tr("本地终端日志")} · {recordingTitle ?? current}</strong>
        <p>{tr("仅记录开启后的终端输出，可能包含敏感信息。内存中保留最近约 100 万字符，关闭会话前请手动保存。")}</p>
        <p>{isHarmony ? tr("保存时选择文件位置。") : tr("保存到主目录下的 Documents/Farink 文件夹。")}</p>
        {recording?.stopped && <p role="status">{recording.log.truncated ? tr("已停止，较早的输出已截断。") : tr("已停止记录。")}</p>}
        <div className="session-tool-buttons">
          {recording ? <>
            <button type="button" className="btn small danger" disabled={busy} onClick={onDiscard}>{tr("丢弃日志")}</button>
            {recording.stopped ? <button type="button" className="btn small primary" disabled={busy || !recording.log.text()}
              onClick={async () => {
                setBusy(true);
                try { await onSave(); } finally { setBusy(false); }
              }}>{tr("保存日志")}</button> :
              <button type="button" className="btn small primary" onClick={onStop}>{tr("停止记录")}</button>}
          </> : <button type="button" className="btn small" disabled={!current} onClick={onStart}>{tr("开始记录")}</button>}
        </div>
      </div>
      <div className="session-tool">
        <strong>{tr("断线恢复")} · tmux</strong>
        <p>{tr("在新标签中启动 tmux。同一标签重连时会尝试恢复会话。关闭标签后远端进程可能继续运行，使用 exit 结束。")}</p>
        <p>{tr("需要远端安装 tmux，否则进入普通终端。此标签不启用 Shell 集成。")}</p>
        <div className="session-tool-buttons">
          <button type="button" className="btn small" disabled={busy} onClick={onTmux}>{tr("新建 tmux 终端")}</button>
        </div>
      </div>
    </div>
    <footer className="modal-foot">
      <button type="button" className="btn small" disabled={busy} onClick={onCancel}>{tr("关闭")}</button>
    </footer>
  </ModalDialog>;
}
