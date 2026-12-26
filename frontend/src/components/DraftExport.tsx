import { useState } from "react";
import { describeError } from "../lib/error";
import { encodeEditorText } from "../lib/fileDraft";
import { joinPath } from "../lib/fs";
import { tr, useLanguage } from "../lib/i18n";
import { invoke, isHarmony } from "../lib/platform";
import type { LocalRoot, ToastLevel } from "../lib/types";

interface Props {
  sessionId: string | null;
  path: string;
  draft: { text: string; base: { text: string } };
  onSaved?: (path: string) => void;
  onNotify: (text: string, level?: ToastLevel) => void;
}

export function DraftExport({ sessionId, path, draft, onSaved, onNotify }: Props) {
  const en = useLanguage() === "en";
  const [target, setTarget] = useState<"local" | "remote" | null>(null);
  const [directory, setDirectory] = useState("");
  const [name, setName] = useState("");
  const [roots, setRoots] = useState<LocalRoot[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const loadRoots = async (request = false) => {
    setBusy(true);
    setError("");
    try {
      const locations = await invoke<LocalRoot[]>(request ? "authorize_local_roots" : "list_local_roots");
      setRoots(locations);
      const preferred = locations.find((r) => r.kind === "downloads") ?? locations.find((r) => r.kind === "home") ?? locations[0];
      setDirectory(preferred?.path ?? "");
    } catch (e) {
      setError(describeError(e).message);
    } finally { setBusy(false); }
  };
  const open = (next: "local" | "remote") => {
    const index = path.lastIndexOf("/");
    setName(path.slice(index + 1).replace(/(\.[^.]+)?$/, ".draft$1"));
    setDirectory(next === "remote" ? path.slice(0, index) || "/" : "");
    setError("");
    setTarget(next);
    if (next === "local") void loadRoots();
  };
  const save = async () => {
    if (busy || !target || (target === "remote" && !sessionId)) return;
    if (!directory.trim() || !name.trim() || /[\\/\0]/.test(name) || name === "." || name === "..") {
      setError(en ? "Choose a directory and enter a valid file name." : "请选择目录并输入有效的文件名。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const content = encodeEditorText(draft.text, draft.base.text);
      let output = joinPath(directory, name);
      if (target === "remote") {
        await invoke("create_remote_text", { sessionId, path: output, content });
        onSaved?.(output);
      } else {
        output = await invoke<string>("export_draft", { directory, name, content });
      }
      onNotify((en ? "Copy saved. Draft kept in the editor · " : "已另存副本，编辑器仍保留草稿 · ") + output);
      setTarget(null);
    } catch (e) {
      setError(describeError(e).message);
    } finally { setBusy(false); }
  };
  return <div className="file-document-notice draft-export">
    {!target ? <>
      <span>{en ? "Save a copy without overwriting any file" : "另存草稿，不覆盖已有文件"}</span>
      <button type="button" className="btn small" onClick={() => open("local")}>{en ? "Export locally" : "导出到本机"}</button>
      <button type="button" className="btn small" disabled={!sessionId} onClick={() => open("remote")}>{en ? "Save remote copy" : "另存远程副本"}</button>
    </> : <form onSubmit={(e) => { e.preventDefault(); void save(); }} onKeyDown={(e) => {
      if (e.key === "Escape") { e.stopPropagation(); if (!busy) setTarget(null); }
    }}>
      {target === "local" && roots.length > 0 && <select value={directory} disabled={busy}
        aria-label={en ? "Locations" : "常用位置"} onChange={(event) => setDirectory(event.target.value)}>
        {!roots.some((r) => r.path === directory) && <option value={directory}>{en ? "Custom" : "自定义"}</option>}
        {roots.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
      </select>}
      {target === "local" && isHarmony && roots.length < 4 && <button className="btn small" type="button"
        disabled={busy} onClick={() => void loadRoots(true)}>{en ? "Allow folders" : "授权目录"}</button>}
      <input value={directory} disabled={busy} aria-label={en ? "Folder" : "保存目录"} onChange={(e) => setDirectory(e.target.value)} />
      <input value={name} disabled={busy} aria-label={en ? "File name" : "文件名"} onChange={(e) => setName(e.target.value)} />
      <button className="btn ghost small" type="button" disabled={busy} onClick={() => setTarget(null)}>{tr("取消")}</button>
      <button className="btn primary small" type="submit" disabled={busy || !directory || !name || (target === "remote" && !sessionId)}>
        {target === "local" ? en ? "Export locally" : "导出到本机" : en ? "Save remote copy" : "另存远程副本"}
      </button>
      {error && <span role="alert">{error}</span>}
    </form>}
  </div>;
}
