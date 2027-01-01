import { useEffect, useState } from "react";
import { invoke } from "../lib/platform";
import { tr } from "../lib/i18n";
import type { FileContent } from "../lib/types";
import { ModalDialog } from "./ModalDialog";

interface Line { kind: "added" | "removed" | "same"; text: string }

export function compareLines(before: string, after: string) {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  const left = a.slice(start, a.length - end), right = b.slice(start, b.length - end);
  const n = left.length, m = right.length;
  if (n + m > 5000 || n * m > 4_000_000) throw new Error("limit");
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i][j] = left[i] === right[j] ? 1 + lcs[i + 1][j + 1] : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const lines: Line[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && left[i] === right[j]) {
      lines.push({ kind: "same", text: left[i++] });
      j++;
    } else if (j === m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) {
      lines.push({ kind: "removed", text: left[i++] });
    } else lines.push({ kind: "added", text: right[j++] });
  }
  return { start: start + 1, lines };
}

export function FileComparison({ sessionId, paths, close }: { sessionId: string; paths: string[]; close: () => void }) {
  const [result, setResult] = useState<ReturnType<typeof compareLines>>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setError("");
    void Promise.all(paths.map(path => invoke<FileContent>("read_remote_file", { sessionId, path, maxBytes: 524288 })))
      .then(([a, b]) => {
        if (!active) return;
        if ([a, b].some(file => file.truncated || file.lossy || file.binary || file.size > 524288)) {
          setError(tr("仅支持不超过 512 KB 的完整 UTF-8 文本。"));
        } else setResult(compareLines(a.text, b.text));
      }).catch(() => { if (active) setError(tr("读取失败或差异范围过大，请选择较小的文件。")); });
    return () => { active = false; };
  }, [sessionId, paths]);
  return <ModalDialog className="file-diff" label={tr("对比文件")} onCancel={close}>
    <header className="modal-head"><h2>{tr("对比文件")}</h2>
      <button className="btn small" onClick={close}>{tr("关闭")}</button></header>
    <div className="modal-body">
      <small>{tr("比较远端已保存的内容")}</small>
      <pre className="removed">− {paths[0]}</pre><pre className="added">+ {paths[1]}</pre>
      {error || (!result ? tr("读取中…") : !result.lines.length ? tr("文件内容相同") :
        <><small>{tr("差异从第 {0} 行开始", result.start)}</small>
          <pre>{result.lines.map(({ kind, text }, i) => <span key={i} className={kind}>
            {kind === "added" ? "+ " : kind === "removed" ? "− " : "  "}{text}
          </span>)}</pre></>)}
    </div>
  </ModalDialog>;
}
