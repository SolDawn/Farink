import { useEffect, useRef, useState } from "react";
import { tr } from "../lib/i18n";
import { readPreference, writePreference } from "../lib/preferences";
import { invoke } from "../lib/platform";
import type { MonitorGpu, MonitorGpuProcess, MonitorNpu } from "../lib/types";
import { Icon } from "./Icon";
import { ModalDialog } from "./ModalDialog";
import { TrendChart } from "./TrendChart";

type Accelerator = "GPU" | "NPU";
type Chip = Omit<MonitorNpu, "health"> & { health?: string; extra?: string };

function gpuChip(gpu: MonitorGpu, extended: boolean): Chip {
  // The desktop sampler reports GPU capacity in GB and process memory in MB.
  const valid = gpu.vramTotal > 0 && gpu.vramUsed !== null && gpu.vramUsed >= 0 && gpu.vramUsed <= gpu.vramTotal;
  const power = extended && gpu.power != null ? gpu.power : null;
  const extra = extended ? [
    gpu.fan != null && tr("风扇 {0}%", gpu.fan.toFixed(0)),
    gpu.memTemp != null && tr("显存 {0}°C", gpu.memTemp.toFixed(0)),
    (gpu.enc != null || gpu.dec != null) && tr("编 {0}% / 解 {1}%", gpu.enc?.toFixed(0) ?? "—", gpu.dec?.toFixed(0) ?? "—"),
  ].filter(Boolean).join(" · ") : "";
  return {
    id: String(gpu.index), name: gpu.name || "GPU " + gpu.index, util: gpu.util, temp: gpu.temp, power,
    memoryUsed: valid ? gpu.vramUsed! * 1024 : null, memoryTotal: valid ? gpu.vramTotal * 1024 : null,
    extra: extended && !extra && power === null ? tr("驱动不提供扩展信息") : extra,
  };
}

interface ProcessRow {
  user?: string;
  chipId: string;
  pid: number;
  name: string;
  memoryMb: number | null;
}

const gb = (mb: number) => Number((mb / 1024).toFixed(2)).toString();
const percent = (n: number | null) => n === null ? "—" : Math.round(n) + "%";

function level(value: number | null, limit: number, warning: number, normal: string) {
  if (value === null) return "var(--text-4)";
  return value >= limit ? "var(--red-soft)" : value >= Math.min(warning, limit * 0.9) ? "var(--amber)" : normal;
}

function Meter({ value, color }: { value: number | null; color: string }) {
  return <span className="metric-bar">{value !== null &&
    <i style={{ width: Math.min(value, 100) + "%", background: color }} />}
  </span>;
}

async function loadProcesses(kind: Accelerator, sessionId: string): Promise<ProcessRow[]> {
  if (kind === "NPU") return invoke<ProcessRow[]>("list_npu_processes", { sessionId });
  const processes = await invoke<MonitorGpuProcess[]>("list_gpu_processes", { sessionId });
  return processes.map(p => ({
    chipId: String(p.gpuIndex), pid: p.pid, user: p.user, name: p.command, memoryMb: p.usedMemory,
  }));
}

function Processes({ sessionId, chips, close, kind }: {
  kind: Accelerator;
  sessionId: string; chips: Chip[]; close: () => void;
}) {
  const gpu = kind === "GPU";
  const title = gpu ? tr("GPU 进程") : tr("NPU 进程");
  const [items, setItems] = useState<ProcessRow[]>([]);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const load = () => {
    const ticket = ++generation.current;
    setLoading(true);
    setFailed(false);
    void loadProcesses(kind, sessionId)
      .then(rows => { if (ticket === generation.current) setItems(rows); })
      .catch(() => { if (ticket === generation.current) setFailed(true); })
      .finally(() => { if (ticket === generation.current) setLoading(false); });
  };
  useEffect(() => {
    load();
    return () => { generation.current++; };
  }, [sessionId, kind]);
  const term = search.trim().toLowerCase();
  const rows = items.filter(item => (!filter || item.chipId === filter) &&
    [item.name, item.user, item.pid, item.chipId].some(value => String(value ?? "").toLowerCase().includes(term)));
  const ids = new Set([...chips.map(c => c.id), ...items.map(p => p.chipId)]);
  return <ModalDialog className="gpu-proc-modal accelerator-dialog" label={title} onCancel={close}>
    <header className="modal-head">
      <h2>{title}</h2>
      <button className="icon-btn" aria-label={tr("关闭")} onClick={close}><Icon name="close" size={16} /></button>
    </header>
    <div className="modal-body gpu-proc-body">
      <div className="accelerator-actions">
        <select data-initial-focus aria-label={gpu ? tr("选择显卡") : tr("选择芯片")} value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="">{gpu ? tr("全部显卡") : tr("全部芯片")}</option>
          {[...ids].map(id => <option key={id} value={id}>{kind} {id}</option>)}
        </select>
        <input className="input" type="search" style={{ flex: 1, minWidth: 0 }} aria-label={tr("搜索进程")}
          placeholder={gpu ? tr("PID、用户或命令") : tr("PID 或进程名")} value={search} onChange={e => setSearch(e.target.value)} />
        <button className="btn small" disabled={loading} onClick={load}>{tr("刷新")}</button>
      </div>
      {loading || failed || !rows.length
        ? <p className="preview-empty" role="status">{loading
          ? gpu ? tr("正在读取 GPU 进程…") : tr("正在读取 NPU 进程…")
          : failed
            ? gpu ? tr("读取失败，请检查 nvidia-smi 的输出和访问权限。") : tr("读取失败，请检查 npu-smi info 的输出和访问权限。")
            : term ? tr("没有匹配的进程") : gpu ? tr("暂无 GPU 计算进程") : tr("暂无 NPU 进程")}</p>
        : <table className="accelerator-processes">
          <thead><tr><th>{kind}</th><th>PID</th>{gpu && <th>{tr("用户")}</th>}<th>{gpu ? tr("命令") : tr("进程名")}</th><th>{tr("显存")} (MB)</th></tr></thead>
          <tbody>{rows.map((p, i) => <tr key={p.chipId + ":" + p.pid + ":" + i}>
            <td>{p.chipId}</td><td>{p.pid}</td>{gpu && <td>{p.user || "—"}</td>}<td title={p.name}>{p.name || "—"}</td><td>{p.memoryMb ?? "—"}</td>
          </tr>)}</tbody>
        </table>}
    </div>
  </ModalDialog>;
}

type PanelProps = {
  compact?: boolean;
  hostId?: string;
  memoryLimit?: number;
  tempLimit?: number;
  history: Record<string, number[]>; times: number[]; sessionId: string | null; threshold: number;
} & ({ kind: "GPU"; chips: MonitorGpu[]; extended: boolean } | { kind: "NPU"; chips: MonitorNpu[] });

export function AcceleratorPanel(props: PanelProps) {
  const { kind, history, times, sessionId, threshold } = props;
  const gpu = kind === "GPU";
  const chips: Chip[] = props.kind === "GPU" ? props.chips.map(c => gpuChip(c, props.extended)) : props.chips;
  const key = props.hostId ? "farink.chips." + props.hostId + "." + kind : null;
  const [expanded, updateExpanded] = useState<Set<string>>(() => {
    const saved = key && readPreference(key);
    if (saved) return new Set(saved.split(",").filter(Boolean));
    return new Set(chips.length <= 2 ? chips.map(c => c.id) : []);
  });
  const setExpanded = (ids: Set<string>) => {
    updateExpanded(ids);
    if (key) writePreference(key, [...ids].join(",") || ",");
  };
  const summary = (values: (number | null)[], unit: string, mode: "mean" | "sum" | "max") => {
    const numbers = values.filter((v): v is number => v != null && Number.isFinite(v));
    if (!numbers.length) return "—";
    const sum = numbers.reduce((a, b) => a + b, 0);
    const value = mode === "max" ? Math.max(...numbers) : mode === "mean" ? sum / numbers.length : sum;
    return Math.round(value) + unit + (numbers.length < chips.length ? " (" + numbers.length + "/" + chips.length + ")" : "");
  };
  const [processes, setProcesses] = useState(false);
  const allOpen = chips.every(c => expanded.has(c.id));
  const validMemory = (c: Chip) => c.memoryUsed !== null && c.memoryTotal !== null &&
    Number.isFinite(c.memoryTotal) && c.memoryTotal > 0 && c.memoryUsed >= 0 && c.memoryUsed <= c.memoryTotal;
  const known = chips.filter(validMemory);
  const hbm = known.filter(c => c.hbm);
  const pool = hbm.length ? hbm : known;
  const used = pool.reduce((sum, c) => sum + c.memoryUsed!, 0);
  const total = pool.reduce((sum, c) => sum + c.memoryTotal!, 0);
  const ratio = total ? used / total * 100 : null;
  const memoryColor = (value: number | null) => level(value, props.memoryLimit ?? 95, 85, "var(--green)");
  const tempColor = (value: number | null) => level(value, props.tempLimit ?? 85, 70, "var(--text-2)");
  const coreColor = (value: number | null) => value === null ? "var(--text-4)" :
    value >= threshold ? "var(--amber)" : "var(--blue)";
  const temperatures = chips.flatMap(c => c.temp == null ? [] : [c.temp]);
  const avg = summary(chips.map(c => c.util), "%", "mean");
  const peak = chips.reduce<Chip | undefined>((best, c) =>
    c.util !== null && c.util > (best?.util ?? -1) ? c : best, undefined);
  const maxTemp = temperatures.length ? Math.max(...temperatures) : null;
  const memoryLabel = gpu ? tr("显存") : hbm.length ? tr("HBM 显存") : tr("设备内存");
  const memoryRatio = (c: Chip) => validMemory(c) ? c.memoryUsed! / c.memoryTotal! * 100 : null;
  if (props.compact) return <span className="chip-mini">
    <span className="chip-mini-head"><b>{kind} × {chips.length}</b>
      <span style={{ color: tempColor(maxTemp) }}>{tr("最高温度")} {maxTemp === null ? "—" : maxTemp + "°C"}</span>
    </span>
    <span className="chip-mini-grid" style={{ gridTemplateColumns: "repeat(" + Math.min(chips.length, 8) + ", minmax(0, 1fr))" }}>
      {chips.map(c => {
        const mem = memoryRatio(c);
        return <span key={c.id} title={kind + " " + c.id + " · " + tr("核心") + " " + percent(c.util) + " · " + tr("内存") + " " + percent(mem) + (c.temp === null ? "" : " · " + c.temp + "°C")}>

          <span className="chip-mini-pair">
            <i style={{ height: percent(c.util ?? 0), background: "var(--blue)" }} />
            <i style={{ height: percent(mem ?? 0), background: memoryColor(mem) }} />
          </span>
          <span style={{ color: tempColor(c.temp) }}>{c.id}</span>
        </span>;
      })}
    </span>
    <span className="chip-mini-head">
      <span style={{ color: "var(--blue)" }}>{tr("平均利用率")} {avg}</span>
      <span style={{ color: memoryColor(ratio) }}>{memoryLabel} {percent(ratio)}{pool.length < chips.length && " · " + tr("已统计 {0}/{1}", pool.length, chips.length)}</span>
    </span>
  </span>;
  const model = chips.every(c => c.name === chips[0].name) ? chips[0].name : "";
  return <section className="mon-block accelerator-panel">
    <div className="mon-block-head">
      <div className="mon-block-title"><i className="tag-dot gpu" />{gpu ? "NVIDIA GPU" : tr("昇腾 NPU")}</div>
      <button className="gpu-proc-link" disabled={!sessionId} onClick={() => setProcesses(true)}>{gpu ? tr("GPU 进程") : tr("NPU 进程")}</button>
    </div>
    <div className="accelerator-actions">
      <span>{model && model + " · "}{gpu ? tr("{0} 块", chips.length) : tr("{0} 个芯片", chips.length)}</span>
      <button className="gpu-proc-link" onClick={() => setExpanded(new Set(allOpen ? [] : chips.map(c => c.id)))}>
        {allOpen ? tr("全部收起") : tr("全部展开")}
      </button>
    </div>
    <div className="chip-summary">
      <span>{tr("平均利用率")}<b style={{ color: "var(--blue)" }}>{avg}</b></span>
      {chips.some(c => c.power != null)
        ? <span>{tr("总功耗")}<b>{summary(chips.map(c => c.power), " W", "sum")}</b></span>
        : <span>{tr("最高利用率")}<b style={{ color: coreColor(peak?.util ?? null) }}>{peak ? percent(peak.util) + " · #" + peak.id : "—"}</b></span>}
      <span>{tr("最高温度")}<b style={{ color: tempColor(temperatures.length ? Math.max(...temperatures) : null) }}>{summary(chips.map(c => c.temp), "°C", "max")}</b></span>
    </div>
    <div className="accelerator-pool">
      <div className="accelerator-actions">
        <span>{gpu ? tr("显存总览") : hbm.length ? tr("HBM 显存") : tr("设备内存")}</span>
        <strong style={{ color: memoryColor(ratio) }}>{percent(ratio)}</strong>
      </div>
      <Meter value={ratio} color={memoryColor(ratio)} />
      <div className="accelerator-actions">
        <span>{total ? gb(used) + " / " + gb(total) + " GB" : "—"}</span>
        {pool.length < chips.length ? <span>{tr("已统计 {0}/{1}", pool.length, chips.length)}</span>
          : <span>{tr("可用 {0} GB", gb(total - used))}</span>}
      </div>
    </div>
    <div className="accelerator-row accelerator-label"><span>{kind}</span><span>{tr("核心")}</span><span>{gpu || hbm.length === chips.length ? tr("显存") : tr("内存")}</span><span>{tr("温度")}</span></div>
    {chips.map(c => {
      const open = expanded.has(c.id);
      const data = open && times.length ? history[c.id]?.slice(-times.length) ?? [] : [];
      const mem = memoryRatio(c);
      return <div key={c.id} className="accelerator-chip">
        <button className="accelerator-row" aria-expanded={open} aria-label={kind + " " + c.id + " " + c.name}
          onClick={() => {
            const next = new Set(expanded);
            if (open) next.delete(c.id); else next.add(c.id);
            setExpanded(next);
          }}>
          <span title={c.health} data-tone={c.health && c.health !== "OK" ? "amber" : undefined}><Icon name={open ? "chevronDown" : "chevronRight"} size={12} />{c.id}</span>
          <span style={{ color: coreColor(c.util) }}>{percent(c.util)}<Meter value={c.util} color={coreColor(c.util)} /></span>
          <span style={{ color: memoryColor(mem) }} title={mem === null ? undefined : gb(c.memoryUsed!) + " / " + gb(c.memoryTotal!) + " GB"}>
            {percent(mem)}<Meter value={mem} color={memoryColor(mem)} />
          </span>
          <span style={{ color: tempColor(c.temp) }}>{c.temp === null ? "—" : c.temp + "°C"}</span>
        </button>
        {!open && c.health && c.health !== "OK" && <div className="accelerator-warning" data-tone="amber">{c.health}</div>}
        {open && <div className="accelerator-detail">
          <div className="accelerator-actions"><b>{c.name}</b><span>{[c.health, c.power !== null && Math.round(c.power) + " W"].filter(Boolean).join(" · ")}</span></div>
          {c.extra && <div className="mon-block-sub">{c.extra}</div>}
          <div className="accelerator-actions"><span>{gpu ? tr("显存") : c.hbm ? tr("HBM 显存") : tr("设备内存")}</span>
            <span style={{ color: memoryColor(mem) }}>{mem === null ? "—" : percent(mem) + " · " + gb(c.memoryUsed!) + " / " + gb(c.memoryTotal!) + " GB"}</span>
          </div>
          <Meter value={mem} color={memoryColor(mem)} />
          {data.length > 0 && <TrendChart title={kind + " " + c.id + tr(" 使用率")} times={times.slice(-data.length)}
            values={data} color="var(--blue)" max={100} />}
        </div>}
      </div>;
    })}
    {processes && sessionId && <Processes key={sessionId} kind={kind} sessionId={sessionId} chips={chips} close={() => setProcesses(false)} />}
  </section>;
}
