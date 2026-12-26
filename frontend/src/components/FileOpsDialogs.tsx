import { tr } from "../lib/i18n.ts";
import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { invoke } from "../lib/platform";
import { errorMessage } from "../lib/error";
import type { FsEntry } from "../lib/types";
import { defaultDirectoryFilter, directoryRuleLines, type DirectoryFilter } from "../lib/directoryFilter";

function useEscape(onClose: () => void) {
  // 与其它弹窗一致：Esc 关闭，点遮罩不关。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

export function DirectoryFilterDialog({
  filter,
  onClose,
  onApply,
}: {
  filter: DirectoryFilter;
  onClose: () => void;
  onApply: (filter: DirectoryFilter) => void;
}) {
  useEscape(onClose);
  const [enabled, setEnabled] = useState(filter.enabled);
  const [prefixes, setPrefixes] = useState(filter.prefixes.join("\n"));
  const [allowlist, setAllowlist] = useState(filter.allowlist.join("\n"));

  const reset = () => {
    const defaults = defaultDirectoryFilter();
    setEnabled(defaults.enabled);
    setPrefixes(defaults.prefixes.join("\n"));
    setAllowlist(defaults.allowlist.join("\n"));
  };

  return (
    <div className="overlay">
      <form
        className="modal directory-filter-modal"
        role="dialog"
        aria-modal="true"
        aria-label={tr("目录过滤")}
        onSubmit={(event) => {
          event.preventDefault();
          onApply({
            enabled,
            prefixes: directoryRuleLines(prefixes),
            allowlist: directoryRuleLines(allowlist),
          });
        }}
      >
        <header className="modal-head">
          <h2>{tr("目录过滤")}</h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="modal-body">
          <label className="directory-filter-switch">
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
            {tr("启用目录过滤")}
          </label>
          <label className="field">
            <span className="field-label">{tr("隐藏名称以这些字符开头的项目")}</span>
            <textarea
              className="input mono"
              rows={2}
              spellCheck={false}
              value={prefixes}
              onChange={(event) => setPrefixes(event.target.value)}
            />
            <span className="form-note">{tr("每行一个前缀，适用于文件和文件夹。")}</span>
          </label>
          <label className="field">
            <span className="field-label">{tr("始终显示的名称")}</span>
            <textarea
              className="input mono"
              rows={5}
              spellCheck={false}
              value={allowlist}
              onChange={(event) => setAllowlist(event.target.value)}
            />
            <span className="form-note">{tr("每行一个名称。用 .env.* 这样的写法可保留所有以 .env. 开头的项目。")}</span>
          </label>
        </div>
        <footer className="modal-foot">
          <button className="btn ghost small" type="button" onClick={reset}>{tr("恢复默认")}</button>
          <span className="spacer" />
          <button className="btn ghost small" type="button" onClick={onClose}>{tr("取消")}</button>
          <button className="btn primary small" type="submit">{tr("应用")}</button>
        </footer>
      </form>
    </div>
  );
}

/** 9 个权限位：所有者 / 同组 / 其他 × 读 / 写 / 执行。 */
export function ChmodDialog({
  entry,
  sessionId,
  onClose,
  onApplied,
}: {
  entry: FsEntry;
  sessionId: string;
  onClose: () => void;
  onApplied: () => void;
}) {
  const { name, path } = entry;
  const [mode, setMode] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEscape(() => { if (!saving) onClose(); });
  useEffect(() => {
    let active = true;
    void invoke<number>("read_remote_mode", { sessionId, path }).then(
      (mode) => { if (active) setMode(mode); },
      (reason) => { if (active) setError(errorMessage(reason)); }
    );
    return () => { active = false; };
  }, [sessionId, path]);
  const apply = async () => {
    if (mode === null || saving) return;
    setSaving(true);
    setError("");
    try {
      await invoke("chmod_remote", { sessionId, path, mode });
      onApplied();
    } catch (reason) {
      setError(errorMessage(reason));
      setSaving(false);
    }
  };
  const roles = [tr("所有者"), tr("同组"), tr("其他")];
  const actions = [tr("读"), tr("写"), tr("执行")];

  return (
    <div className="overlay">
      <section className="modal chmod-modal" role="dialog" aria-modal="true" aria-label={tr("修改权限")}>
        <header className="modal-head">
          <h2>{tr("权限 ·")} {name}</h2>
          <button className="icon-btn" type="button" aria-label={tr("关闭")} disabled={saving} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="modal-body">
          <div className="preview-path mono" title={path}>
            {path}
          </div>
          {entry.kind === "link" && <p className="form-note">{tr("修改链接目标的权限。")}</p>}
          {error && <p className="preview-note is-error" role="alert">{error}</p>}
          {mode === null && !error && <p className="form-note" role="status">{tr("正在读取权限…")}</p>}
          {mode !== null && <div className="chmod-grid">
            <div className="chmod-row is-head">
              <span />
              {actions.map((action) => (
                <span key={action}>{action}</span>
              ))}
            </div>
            {roles.map((role, row) => (
              <div className="chmod-row" key={role}>
                <span>{role}</span>
                {[4, 2, 1].map((bit, column) => {
                  const shift = 6 - row * 3;
                  return (
                    <label className="chmod-cell" key={bit}>
                      <input
                        type="checkbox"
                        checked={(mode & (bit << shift)) !== 0}
                        aria-label={role + actions[column]}
                        disabled={saving}
                        onChange={() => setMode(mode ^ (bit << shift))}
                      />
                    </label>
                  );
                })}
              </div>
            ))}
          </div>}
          {mode !== null && <p className="form-note mono">chmod {mode.toString(8).padStart(3, "0")}</p>}
        </div>
        <footer className="modal-foot">
          <span className="spacer" />
          <button className="btn ghost small" type="button" onClick={onClose} disabled={saving}>
            {tr("取消")}
          </button>
          <button className="btn primary small" type="button" disabled={mode === null || saving} onClick={() => void apply()}>
            {saving ? tr("应用中…") : tr("应用")}
          </button>
        </footer>
      </section>
    </div>
  );
}
