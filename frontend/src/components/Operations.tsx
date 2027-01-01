import { useEffect, useRef, useState } from "react";
import { tr } from "../lib/i18n";
import { invoke, writeText } from "../lib/platform";
import { ModalDialog } from "./ModalDialog";
import "../styles/operations.css";

const views = [
  ["overview", "系统概览"], ["containers", "容器"], ["processes", "进程管理"],
  ["journal", "日志"], ["ai", "AI 环境"],
] as const;
type View = typeof views[number][0];
type Action = "start" | "stop" | "restart" | "terminate";
const actions = { start: "启动容器", stop: "停止容器", restart: "重启容器", terminate: "结束进程" } as const;

export function Operations({ sessionId, host }: { sessionId: string; host: string }) {
  const [view, setView] = useState<View>("overview");
  const [environment, setEnvironment] = useState("");
  const [copied, setCopied] = useState("");
  const [path, setPath] = useState("");
  const [source, setSource] = useState({ action: "journal", target: "", name: "" });
  const [watch, setWatch] = useState(false);
  const [query, setQuery] = useState("");
  const [raw, setRaw] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [tick, refresh] = useState(0);
  const [pending, setPending] = useState<{ action: Action; target: string; label: string } | null>(null);
  const [mutating, setMutating] = useState(false);
  const [last, setLast] = useState("");
  const log = useRef<HTMLPreElement>(null);
  const busy = useRef(false);
  const select = (next: View) => {
    setView(next);
    setEnvironment("");
    setCopied("");
    setWatch(false);
    setQuery("");
    setError("");
    setLast("");
    setRaw("");
    refresh(n => n + 1);
  };
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const read = async () => {
      setLoading(true);
      try {
        const value = await invoke<string>("host_operation", {
          sessionId, action: view === "journal" ? source.action : environment ? "packages" : view,
          target: view === "journal" ? source.target : environment, query: "",
        });
        if (!live) return;
        setRaw(value.trimEnd());
        setError("");
        setLast(new Date().toLocaleTimeString());
        if (watch) timer = window.setTimeout(read, 4000);
      } catch {
        if (live) {
          setError(tr("读取失败，请检查远端工具和当前账号权限。"));
          setWatch(false);
        }
      } finally { if (live) setLoading(false); }
    };
    void read();
    return () => { live = false; window.clearTimeout(timer); };
  }, [sessionId, view, source, environment, tick, watch]);
  useEffect(() => {
    if (watch && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [raw, watch]);
  const execute = async () => {
    if (!pending || busy.current) return;
    busy.current = true;
    setMutating(true);
    try {
      await invoke<string>("host_operation", { sessionId, action: pending.action, target: pending.target, query: "" });
      setRaw("");
      refresh(n => n + 1);
    } catch {
      setError(tr("操作未确认，请刷新核对目标状态和权限。"));
    } finally {
      setMutating(false);
      busy.current = false;
      setPending(null);
    }
  };
  const term = query.toLowerCase().trim();
  const lines = raw.split("\n").filter(line => line && line.toLowerCase().includes(term));
  const rows = lines.map(line => line.split("\t"));
  const button = (action: Action, target: string, label: string) =>
    <button className="btn small ghost" disabled={loading || mutating || !!error}
      onClick={() => setPending({ action, target, label })}>{tr(actions[action])}</button>;
  return <section className="host-ops">
    <nav>{views.map(([id, label]) => <button key={id} className="btn small" aria-pressed={view === id}
      onClick={() => select(id)}>{tr(label)}</button>)}</nav>
    <div className="ops-body">
      <div className="ops-tools">
        <h2>{tr(views.find(([id]) => id === view)![1])}</h2>
        <span>{host} · {loading ? tr("读取中…") : last}</span>
        <input type="search" className="input" aria-label={tr("筛选结果")} placeholder={tr("筛选结果")}
          value={query} onChange={e => setQuery(e.target.value)} />
        <button className="btn small" disabled={loading} onClick={() => refresh(n => n + 1)}>{tr("刷新")}</button>
      </div>
      {view === "journal" && <>
        <form className="ops-tools" onSubmit={event => {
          event.preventDefault();
          if (path.startsWith("/")) { setRaw(""); setSource({ action: "log", target: path, name: path }); }
        }}>
          <button type="button" className="btn small" onClick={() => { setRaw(""); setSource({ action: "journal", target: "", name: "" }); }}>{tr("系统日志")}</button>
          <input className="input" aria-label={tr("日志绝对路径")} placeholder="/var/log/…" value={path} onChange={e => setPath(e.target.value)} />
          <button className="btn small" disabled={!path.startsWith("/")}>{tr("打开文件")}</button>
          <label><input type="checkbox" checked={watch} onChange={e => setWatch(e.target.checked)} /> {tr("跟随 · 4 秒")}</label>
        </form>
        <small>{source.name || "journalctl"} · {tr("最近 200 行")}</small>
      </>}
      {environment && <div className="ops-tools"><b>Conda · {environment}</b>
        <button className="btn small" onClick={() => select("ai")}>{tr("返回环境列表")}</button>
        <button className="btn small" onClick={() => {
          void writeText("conda activate " + environment).then(() => setCopied(tr("已复制激活命令")))
            .catch(() => setCopied(tr("复制失败")));
        }}>{tr("复制激活命令")}</button><small role="status">{copied}</small>
      </div>}
      {view === "ai" && !environment && <p>{tr("显示当前 SSH 环境中检测到的驱动、工具和 Python 软件包。")}</p>}
      {view === "processes" && <small>{tr("按 CPU 占用列出前 200 个进程。结束进程会发送 SIGTERM。")}</small>}
      {error && <p role="alert" className="close-error">{error}</p>}
      {!loading && !error && !lines.length && <p>{tr("没有可显示的数据")}</p>}
      {view === "journal" ? <pre className="ops-log" ref={log}>{lines.map((line, i) =>
        <span key={i} data-level={/error|fatal|exception/i.test(line) ? "error" : /warn/i.test(line) ? "warn" : undefined}>{line + "\n"}</span>)}</pre>
      : view === "containers" ? <table><thead><tr><th>Docker</th><th>{tr("镜像")}</th><th>{tr("状态")}</th><th>{tr("操作")}</th></tr></thead>
        <tbody>{rows.map(([id, name, image, state, status]) => <tr key={id}>
          <td>{name}<small>{id.slice(0, 12)}</small></td><td>{image}</td><td>{status}</td>
          <td>{state === "running" ? <>{button("restart", id, name)}{button("stop", id, name)}</> : button("start", id, name)}
            <button className="btn small ghost" onClick={() => {
              setSource({ action: "containerLogs", target: id, name }); select("journal");
            }}>{tr("日志")}</button></td>
        </tr>)}</tbody></table>
      : view === "processes" ? <table><thead><tr><th>PID</th><th>{tr("用户")}</th><th>CPU %</th><th>RAM %</th><th>{tr("进程名")}</th><th /></tr></thead>
        <tbody>{rows.map(([pid, user, cpu, memory, name, start]) => <tr key={pid}>
          <td>{pid}</td><td>{user}</td><td>{cpu}</td><td>{memory}</td><td>{name}</td>
          <td>{Number(pid) > 1 && start && button("terminate", pid + ":" + start, name + " · PID " + pid)}</td>
        </tr>)}</tbody></table>
      : environment ? <pre className="ops-log">{lines.join("\n")}</pre>
      : <dl>{rows.map(([label, value], i) => <div key={i}><dt>{label}</dt><dd>{value ?? "—"}</dd>
          {view === "ai" && label === "Conda" && value && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value) &&
            <button className="btn small" onClick={() => { setEnvironment(value); setRaw(""); setQuery(""); }}>{tr("环境软件包")}</button>}
        </div>)}</dl>}
    </div>
    {pending && <ModalDialog label={tr(actions[pending.action])} className="ops-confirm" onCancel={() => !busy.current && setPending(null)}>
      <header className="modal-head"><h2>{tr(actions[pending.action])}</h2></header>
      <div className="modal-body"><p>{host} · {pending.label}</p>
        <p>{tr("请核对主机和目标。此操作可能影响正在运行的任务。")}</p></div>
      <footer className="modal-foot"><button className="btn" disabled={mutating} onClick={() => setPending(null)}>{tr("取消")}</button>
        <button className="btn danger" disabled={mutating} onClick={() => void execute()}>{tr(actions[pending.action])}</button></footer>
    </ModalDialog>}
  </section>;
}
