import { tr, useLanguage, getLanguage } from "../lib/i18n.ts";
import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from "react";
import { hasNativeHost, invoke } from "../lib/platform";
import { SUB_METRICS, formatNet, metricVisible, type MonitorBlockId, type MonitorSettings } from "../lib/settings";
import { useWorkspaceMonitor } from "../lib/useWorkspaceMonitor";
import type { MonitorGpuProcess, WorkspaceLink, ToastLevel } from "../lib/types";
import type { SessionStatus } from "./TerminalTabs";
import { errorMessage } from "../lib/error";
import { TrendChart } from "./TrendChart";
import { Icon } from "./Icon";

function formatBytes(value: number) {
  const gb = value / 1024 ** 3;
  return gb >= 1024 ? `${(gb / 1024).toFixed(2)} TB` : `${gb.toFixed(1)} GB`;
}

function formatGb(value: number) {
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

/** 磁盘 IO 的后端单位是 KiB/s。 */
function formatKib(value: number) {
  if (value >= 1024) return `${(value / 1024).toFixed(1)} MB/s`;
  return `${value.toFixed(0)} KB/s`;
}

function groupGpuProcesses(processes: MonitorGpuProcess[]) {
  const groups = new Map<
    number,
    { index: number; name: string; items: MonitorGpuProcess[] }
  >();
  for (const process of processes) {
    const group =
      groups.get(process.gpuIndex) ?? {
        index: process.gpuIndex,
        name: process.gpuName,
        items: [],
      };
    group.items.push(process);
    groups.set(process.gpuIndex, group);
  }
  return [...groups.values()].sort((a, b) => a.index - b.index);
}

/** Disk usage hue: green when mostly free, orange past half, red near full. */
function usageColor(percent: number) {
  const value = Math.max(0, Math.min(100, percent));
  const stops: [number, number][] = [
    [0, 145],
    [50, 35],
    [90, 0],
    [100, 0],
  ];
  let hue = 0;
  for (let index = 1; index < stops.length; index++) {
    if (value <= stops[index][0]) {
      const [from, hueFrom] = stops[index - 1];
      const [to, hueTo] = stops[index];
      hue = hueFrom + ((value - from) / (to - from)) * (hueTo - hueFrom);
      break;
    }
  }
  return `hsl(${hue.toFixed(0)} 80% 58%)`;
}

export function latencyLevel(ms: number) {
  if (ms < 80) return "green";
  if (ms < 150) return "amber";
  if (ms < 300) return "orange";
  return "red";
}

function MonitorReading({ value, unit, tone }: {
  value: number | null;
  unit: "%" | "ms";
  tone?: "green" | "amber" | "orange" | "red";
}) {
  return (
    <div className="mon-block-value mon-reading" data-tone={tone}>
      <span>{value === null ? "—" : value.toFixed(0)}</span>
      <small>{unit}</small>
    </div>
  );
}

interface MonitorPanelProps {
  name: string;
  open: boolean;
  visible: boolean;
  link?: WorkspaceLink | null;
  connectionStatus: SessionStatus;
  monitorSettings: MonitorSettings;
  onAlert: (title: string, body: string) => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}

export const MonitorPanel = memo(function MonitorPanel({
  name, open, visible, link, connectionStatus, monitorSettings, onAlert, onNotify,
}: MonitorPanelProps) {
  useLanguage();
  const sessionId = link?.id ?? null;
  const latencyMs = link?.latencyMs ?? null;
  const latencyHistory = link?.latencyHistory ?? [];
  const hasHostCards = monitorSettings.enabled.some((id) => id !== "latency");
  const { monitor, hasSnapshot, monitorStale, retryMonitor } = useWorkspaceMonitor(
    sessionId, monitorSettings, visible && open && hasHostCards, name, onAlert);
  const [coresOpen, setCoresOpen] = useState(false);
  const [gpuProcOpen, setGpuProcOpen] = useState(false);
  const [gpuProcLoading, setGpuProcLoading] = useState(false);
  const [gpuProcError, setGpuProcError] = useState("");
  const [gpuProcList, setGpuProcList] = useState<MonitorGpuProcess[]>([]);
  const gpuRequest = useRef(0);
  useEffect(() => {
    setGpuProcOpen(false);
    setGpuProcList([]);
    return () => { gpuRequest.current++; };
  }, [sessionId]);

  const loadGpuProcesses = () => {
    if (!sessionId) return;
    const request = ++gpuRequest.current;
    setGpuProcLoading(true);
    setGpuProcError("");
    void invoke<MonitorGpuProcess[]>("list_gpu_processes", { sessionId })
      .then((list) => { if (gpuRequest.current === request) setGpuProcList(list); })
      .catch((error) => {
        if (gpuRequest.current !== request) return;
        const message = errorMessage(error);
        setGpuProcError(message);
        onNotify(tr("读取 GPU 进程失败：{0}", message), "error");
      })
      .finally(() => { if (gpuRequest.current === request) setGpuProcLoading(false); });
  };

  const openGpuProcesses = () => {
    setGpuProcOpen(true);
    loadGpuProcesses();
  };

  useEffect(() => {
    if (!gpuProcOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setGpuProcOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [gpuProcOpen]);

  // Keep the alert subscription alive when the panel is collapsed.
  const [samples, setSamples] = useState(40);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"cpu" | "mem" | "pid">("cpu");
  if (!open) return null;
  const query = search.trim().toLowerCase();
  const processes = monitor.processes.filter((p) =>
    [p.command, p.user, String(p.pid)].some((value) => value.toLowerCase().includes(query))
  ).sort((a, b) => sort === "pid" ? a.pid - b.pid : b[sort] - a[sort] || a.pid - b.pid);
  const memoryUsed = formatBytes(monitor.memoryUsed);

  const diskUsed = monitor.disks.reduce((sum, disk) => sum + disk.used, 0);
  const diskTotal = monitor.disks.reduce((sum, disk) => sum + disk.total, 0);
  const diskFree = Math.max(0, diskTotal - diskUsed);

  const blockNodes: Partial<Record<MonitorBlockId, ReactNode>> = {
    cpu: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot cpu" />
            CPU
          </div>
          <MonitorReading value={monitor.cpu} unit="%" tone={monitor.cpu > monitorSettings.alerts.cpu.value ? "amber" : undefined} />
        </div>
        <div className="mon-block-sub mon-primary-detail">
          <span>{tr("温度")} <b data-tone={monitor.cpuTemp !== null && monitor.cpuTemp > monitorSettings.alerts.temp.value ? "amber" : undefined}>
            {monitor.cpuTemp !== null ? `${monitor.cpuTemp.toFixed(0)}°C` : "—"}
          </b></span>
          <span>{monitor.cores.length === 1 ? tr("1 核") : tr("{0} 核", monitor.cores.length)}</span>
          <span>{tr("负载")} <b>{monitor.load[0].toFixed(2)}</b></span>
          {monitorSettings.enabled.includes("iowait") && <span>{tr("IO 等待")} <b>{(monitor.iowait ?? 0).toFixed(0)}%</b></span>}
        </div>
        <TrendChart title={tr("CPU 使用率")} times={monitor.sampleTimes} values={monitor.cpuHistory.slice(-samples)} color="var(--blue)" />
        <button
          className={`core-toggle ${coresOpen ? "is-open" : ""}`}
          type="button"
          onClick={() => setCoresOpen((value) => !value)}
        >
          <Icon name="chevronRight" size={12} />
          {tr("每核占用")}
        </button>
        {coresOpen && (
          <div className="core-grid">
            {monitor.cores.map((core, index) => (
              <div className="core-item" key={index}>
                <span>C{index}</span>
                <span className="core-bar">
                  <i style={{ width: `${core}%` }} />
                </span>
                <span>{core.toFixed(0)}%</span>
              </div>
            ))}
          </div>
        )}
        {monitorSettings.enabled.includes("hotZones") && (
          <div className="mon-rows">
            {monitor.hotZones.length === 0 && (
              <div className="mon-row">
                <span>{tr("热区")}</span>
                <b>{tr("暂无数据")}</b>
              </div>
            )}
            {monitor.hotZones.slice(0, 4).map((zone, index) => (
              <div className="mon-row" key={`${zone.name}-${index}`}>
                <span className="mono">{zone.name}</span>
                <b style={{ color: usageColor(((zone.temp - 40) / 50) * 100) }}>
                  {zone.temp.toFixed(0)}°C
                </b>
              </div>
            ))}
          </div>
        )}
      </section>
    ),
    memory: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot mem" />
            {tr("内存")}
          </div>
          <MonitorReading value={monitor.memory} unit="%" tone={monitor.memory > monitorSettings.alerts.memory.value ? "amber" : undefined} />
        </div>
        <div className="mon-block-sub mon-primary-detail">
          <span>{tr("已用")} <b>{memoryUsed}</b> / {formatBytes(monitor.memoryTotal)}</span>
        </div>
        <TrendChart title={tr("内存使用率")} times={monitor.sampleTimes} values={monitor.memoryHistory.slice(-samples)} color="var(--green)" />
        {(monitorSettings.enabled.includes("memDetail") ||
          monitorSettings.enabled.includes("swap")) && (
          <div className="mon-rows">
            {monitorSettings.enabled.includes("memDetail") && monitor.memoryDetail && (
              <>
                <div className="mon-row">
                  <span>{tr("缓存")}</span>
                  <b>{formatBytes(monitor.memoryDetail.cached)}</b>
                </div>
                <div className="mon-row">
                  <span>{tr("缓冲")}</span>
                  <b>{formatBytes(monitor.memoryDetail.buffers)}</b>
                </div>
                <div className="mon-row">
                  <span>{tr("可用")}</span>
                  <b>{formatBytes(monitor.memoryDetail.available)}</b>
                </div>
              </>
            )}
            {monitorSettings.enabled.includes("swap") && monitor.swap && (
              <div className="mon-row">
                <span>Swap</span>
                <b>
                  {monitor.swap.total > 0
                    ? `${formatBytes(monitor.swap.used)} / ${formatBytes(monitor.swap.total)}`
                    : tr("未启用")}
                </b>
              </div>
            )}
          </div>
        )}
      </section>
    ),
    gpu:
      monitor.gpus.length > 0 ? (
        <section className="mon-block">
          <div className="mon-block-head">
            <div className="mon-block-title">
              <i className="tag-dot gpu" />
              GPU
            </div>
            <div className="gpu-head-actions">
              <span className="mon-block-count">{monitor.gpus.length === 1 ? tr("1 块") : tr("{0} 块", monitor.gpus.length)}</span>
              <button className="gpu-proc-link" type="button" onClick={openGpuProcesses}>
                {tr("GPU 进程")}
              </button>
            </div>
          </div>
          {monitor.gpus.map((gpu, index) => {
            const vramPercent = (gpu.vramUsed / gpu.vramTotal) * 100;
            // Same ramp as the disk bars: cool below 40 °C, red at 90 °C.
            const tempPercent = ((gpu.temp - 40) / 50) * 100;
            const coreColor = usageColor(gpu.util);
            const vramColor = usageColor(vramPercent);
            const tempColor = usageColor(tempPercent);
            return (
              <div className="gpu-item" key={`${gpu.name}-${index}`}>
                <div className="gpu-head">
                  <span className="gpu-name" title={gpu.name}>
                    <i className="tag-dot gpu" />
                    <span>GPU {index} · {gpu.name}</span>
                  </span>
                  <MonitorReading value={gpu.util} unit="%" tone={gpu.util > monitorSettings.alerts.gpu.value ? "amber" : undefined} />
                </div>

                <div className="gpu-metrics">
                  <div className="gpu-metric">
                    <span>{tr("核心")}</span>
                    <span className="metric-bar">
                      <i style={{ width: `${gpu.util}%`, background: coreColor }} />
                    </span>
                    <span className="metric-value">{gpu.util.toFixed(0)}%</span>
                  </div>
                  <div className="gpu-metric">
                    <span>{tr("显存")}</span>
                    <span className="metric-bar">
                      <i style={{ width: `${vramPercent}%`, background: vramColor }} />
                    </span>
                    <span className="metric-value">
                      {formatGb(gpu.vramUsed)} / {formatGb(gpu.vramTotal)} GB
                    </span>
                  </div>
                  <div className="gpu-metric">
                    <span>{tr("温度")}</span>
                    <span className="metric-bar">
                      <i style={{ width: `${Math.min(Math.max(tempPercent, 0), 100)}%`, background: tempColor }} />
                    </span>
                    <span className="metric-value">{gpu.temp.toFixed(0)}°C</span>
                  </div>
                </div>
                {monitorSettings.enabled.includes("gpuExtra") && (
                  <div className="mon-block-sub">
                    {[
                      gpu.power !== undefined ? `${gpu.power.toFixed(0)} W` : null,
                      gpu.fan !== undefined ? tr("风扇 {0}%", gpu.fan.toFixed(0)) : null,
                      gpu.memTemp !== undefined ? tr("显存 {0}°C", gpu.memTemp.toFixed(0)) : null,
                      gpu.enc !== undefined || gpu.dec !== undefined
                        ? tr("编 {0}% / 解 {1}%", (gpu.enc ?? 0).toFixed(0), (gpu.dec ?? 0).toFixed(0))
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || tr("驱动不提供扩展信息")}
                  </div>
                )}
                <TrendChart title={gpu.name + tr(" 使用率")} times={monitor.sampleTimes} values={monitor.gpuHistory[index]?.slice(-samples) ?? []} color="var(--violet)" max={100} />
              </div>
            );
          })}
        </section>
      ) : null,
    npu: monitor.npus.length > 0 ? (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title"><i className="tag-dot gpu" />{tr("昇腾 NPU")}</div>
          <span className="mon-block-count">{tr("{0} 个芯片", monitor.npus.length)}</span>
        </div>
        {monitor.npus.map((chip) => {
          const memory = chip.memoryUsed !== null && chip.memoryTotal
            ? { percent: chip.memoryUsed / chip.memoryTotal * 100, text: formatGb(chip.memoryUsed / 1024) + " / " + formatGb(chip.memoryTotal / 1024) + " GB" }
            : null;
          const history = monitor.npuHistory[chip.id]?.slice(-samples) ?? [];
          return (
            <div className="gpu-item" key={chip.id}>
              <div className="gpu-head">
                <span className="gpu-name" title={chip.name}><i className="tag-dot gpu" /><span>NPU {chip.id} · {chip.name}</span></span>
                <MonitorReading value={chip.util} unit="%" tone={chip.util !== null && chip.util >= monitorSettings.alerts.npu.value ? "amber" : undefined} />
              </div>
              <div className="gpu-metrics">
                <div className="gpu-metric">
                  <span>{tr("核心")}</span>
                  <span className="metric-bar">{chip.util !== null && <i style={{ width: chip.util + "%", background: usageColor(chip.util) }} />}</span>
                  <span className="metric-value">{chip.util === null ? "—" : chip.util.toFixed(0) + "%"}</span>
                </div>
                <div className="gpu-metric">
                  <span>{tr("内存")}</span>
                  <span className="metric-bar">{memory && <i style={{ width: memory.percent + "%", background: usageColor(memory.percent) }} />}</span>
                  <span className="metric-value">{memory?.text ?? "—"}</span>
                </div>
              </div>
              <div className="mon-block-sub">
                {[chip.health, chip.temp !== null && chip.temp + "°C", chip.power !== null && chip.power + " W"].filter(Boolean).join(" · ")}
              </div>
              {history.length > 0 && <TrendChart title={chip.name + tr(" 使用率")} times={monitor.sampleTimes.slice(-history.length)}
                values={history} color="var(--violet)" max={100} />}
            </div>
          );
        })}
      </section>
    ) : null,
    net: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot net" />
            {tr("网络")}
          </div>
          <div className="net-values">
            <span className="down">
              {tr("↓ 下载")} {formatNet(monitor.netDown, monitorSettings.netUnit)}
            </span>
            <span className="up">
              {tr("↑ 上传")} {formatNet(monitor.netUp, monitorSettings.netUnit)}
            </span>
          </div>
        </div>
        <TrendChart title={tr("网络速率")} times={monitor.sampleTimes} color="var(--amber)" max={1}
          values={monitor.netDownHistory.slice(-samples)} second={monitor.netUpHistory.slice(-samples)}
          format={(v) => formatNet(v, monitorSettings.netUnit)} />
        {monitorSettings.enabled.includes("interfaces") && (
          <div className="mon-rows">
            {monitor.interfaces.length === 0 && (
              <div className="mon-row">
                <span>{tr("网卡")}</span>
                <b>{tr("暂无数据")}</b>
              </div>
            )}
            {monitor.interfaces.slice(0, 5).map((item) => (
              <div className="mon-row" key={item.name}>
                <span className="mono">{item.name}</span>
                <b>
                  ↓ {formatNet(item.downKbps, monitorSettings.netUnit)} · ↑{" "}
                  {formatNet(item.upKbps, monitorSettings.netUnit)}
                </b>
              </div>
            ))}
          </div>
        )}
      </section>
    ),
    disk: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot disk" />
            {tr("磁盘")}
          </div>
          {monitor.disks.length > 0 && (
            <div className="disk-summary">
              {tr("已用")} {formatBytes(diskUsed)} · {formatBytes(diskFree)}
            </div>
          )}
        </div>
        {monitor.disks.map((disk) => {
          const free = Math.max(0, disk.total - disk.used);
          return (
            <div className="disk-row" key={disk.mount}>
              <div className="disk-top">
                <span className="mount">{disk.mount}</span>
                <span className="disk-free">{formatBytes(free)}</span>
              </div>
              <div className="bar">
                <i
                  className="fill disk"
                  style={{ width: `${disk.percent}%`, background: usageColor(disk.percent) }}
                />
              </div>
              <div className="disk-detail">
                {tr("已用")} {formatBytes(disk.used)} / {formatBytes(disk.total)}
              </div>
            </div>
          );
        })}
        {monitor.disks.length === 0 && (
          <div className="mon-block-sub">{tr("暂无磁盘信息")}</div>
        )}
        {monitorSettings.enabled.includes("diskIo") && (
          <div className="mon-rows">
            {monitor.diskIo.length === 0 && (
              <div className="mon-row">
                <span>{tr("磁盘 IO")}</span>
                <b>{tr("暂无数据")}</b>
              </div>
            )}
            {monitor.diskIo.slice(0, 5).map((item) => (
              <div className="mon-row" key={`io-${item.device}`}>
                <span className="mono">{item.device}</span>
                <b>
                  {tr("读")} {formatKib(item.readKbps)} {tr("· 写")} {formatKib(item.writeKbps)} ·{" "}
                  <span style={{ color: usageColor(item.util) }}>{item.util.toFixed(0)}%</span>
                </b>
              </div>
            ))}
          </div>
        )}
        {monitorSettings.enabled.includes("inodes") && (
          <div className="mon-rows">
            {monitor.inodes.length === 0 && (
              <div className="mon-row">
                <span>inode</span>
                <b>{tr("暂无数据")}</b>
              </div>
            )}
            {monitor.inodes.slice(0, 5).map((item) => (
              <div className="mon-row" key={`inode-${item.mount}`}>
                <span className="mono">{item.mount}</span>
                <b style={{ color: usageColor(item.percent) }}>
                  inode {item.percent.toFixed(0)}% · {item.used} {tr("个")}
                </b>
              </div>
            ))}
          </div>
        )}
      </section>
    ),
    latency: sessionId && (
      <section className="mon-block mon-block-latency">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot latency" />
            {tr("SSH 延迟")}
          </div>
          <MonitorReading value={latencyMs} unit="ms" tone={latencyMs === null ? undefined : latencyLevel(latencyMs)} />
        </div>
        <TrendChart title={tr("SSH 延迟")} format={(v) => v.toFixed(0) + " ms"}
          values={latencyHistory.slice(-samples)}
          color="var(--orange)"
          max={Math.max(80, ...latencyHistory) * 1.15}
        />
      </section>
    ),
    processes: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot cpu" />
            {tr("Top 进程")}
          </div>
        </div>
        <div className="mon-proc-filters">
          <input type="search" className="input" aria-label={tr("搜索 Top 进程")} placeholder={tr("名称、用户或 PID")}
            value={search} onChange={(event) => setSearch(event.target.value)} />
          <select className="monitor-select" aria-label={tr("进程排序")} value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
            <option value="cpu">CPU ↓</option><option value="mem">{tr("内存 ↓")}</option><option value="pid">PID ↑</option>
          </select>
        </div>
        <div className="mon-proc-list">
          {processes.length === 0 && (
            <div className="mon-row">
              <span>{query ? tr("无匹配进程") : tr("暂无数据")}</span>
              <b>—</b>
            </div>
          )}
          {processes.map((item) => (
            <div
              className="mon-proc"
              key={item.pid}
              title={tr("{0} · PID {1} · 内存 {2}%", item.user, item.pid, item.mem.toFixed(1))}
            >
              <span className="mon-proc-name">{item.command}</span>
              <span className="mon-proc-user">{item.user}</span>
              <span className="mon-proc-cpu">{sort === "pid" ? item.pid : item[sort].toFixed(1) + "%"}</span>
            </div>
          ))}
        </div>
      </section>
    ),
    connections: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot net" />
            {tr("连接数")}
          </div>
          <div className="mon-block-value">{monitor.connections?.total ?? "—"}</div>
        </div>
        <div className="mon-rows">
          <div className="mon-row">
            <span>{tr("已建立")}</span>
            <b>{monitor.connections?.established ?? "—"}</b>
          </div>
          <div className="mon-row">
            <span>TIME_WAIT</span>
            <b>{monitor.connections?.timeWait ?? "—"}</b>
          </div>
          <div className="mon-row">
            <span>{tr("监听")}</span>
            <b>{monitor.connections?.listen ?? "—"}</b>
          </div>
        </div>
      </section>
    ),
    tcpErrors: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot net" />
            {tr("TCP 错误")}
          </div>
          <div className="mon-block-value">{monitor.tcpErrors?.retrans ?? "—"}</div>
        </div>
        <div className="mon-rows">
          <div className="mon-row">
            <span>{tr("重传段")}</span>
            <b>{monitor.tcpErrors?.retrans ?? "—"}</b>
          </div>
          <div className="mon-row">
            <span>{tr("入方向错误")}</span>
            <b>{monitor.tcpErrors?.inErrs ?? "—"}</b>
          </div>
          <div className="mon-row">
            <span>{tr("本机重置")}</span>
            <b>{monitor.tcpErrors?.outRsts ?? "—"}</b>
          </div>
        </div>
      </section>
    ),
    pressure: (
      <section className="mon-block">
        <div className="mon-block-head">
          <div className="mon-block-title">
            <i className="tag-dot pressure" />
            {tr("压力 PSI")}
          </div>
          <span className="mon-block-count">{tr("10 秒均值")}</span>
        </div>
        <div className="mon-rows">
          <div className="mon-row">
            <span>CPU</span>
            <b>{monitor.pressures ? `${monitor.pressures.cpu.some.toFixed(1)}%` : "—"}</b>
          </div>
          <div className="mon-row">
            <span>{tr("内存")}</span>
            <b>{monitor.pressures ? `${monitor.pressures.memory.some.toFixed(1)}%` : "—"}</b>
          </div>
          <div className="mon-row">
            <span>IO</span>
            <b>{monitor.pressures ? `${monitor.pressures.io.some.toFixed(1)}%` : "—"}</b>
          </div>
        </div>
      </section>
    ),
  };

  return (
    <>
      <aside className={`monitor ${hasSnapshot ? "" : "is-empty"}`}>
        <div className="monitor-head">
          <span>{tr("监控")}</span>
          {hasHostCards && hasSnapshot && <time className="monitor-time" title={tr("上次收到主机采样的时间")}>
            {new Date(monitor.sampleTimes.at(-1)!).toLocaleTimeString(getLanguage(), { hourCycle: "h23" })}
          </time>}
          {hasHostCards && hasSnapshot && !monitorStale && (
            <div className="monitor-range">
              <select className="monitor-select" aria-label={tr("趋势图采样点数")}
                value={samples} onChange={(event) => setSamples(Number(event.target.value))}>
                {[40, 120, 300].map((n) => <option key={n} value={n}>{tr("最近 {0} 次", n)}</option>)}
              </select>
              <Icon name="chevronDown" size={12} />
            </div>
          )}
          {hasHostCards && sessionId && monitorStale && <button className="btn small ghost monitor-retry"
            title={tr("监控数据暂未更新，点击重新采样")} onClick={retryMonitor}><Icon name="refresh" size={12} /> {tr("重试")}</button>}
        </div>

        {monitorSettings.enabled.length === 0 && (
          <div className="monitor-empty">
            <Icon name="activity" size={18} />
            <b>{tr("没有显示监控卡片")}</b>
            <span>{tr("可在「设置 → 监控」中选择要显示的指标。")}</span>
          </div>
        )}

        {monitorSettings.enabled.length > 0 && !hasSnapshot && (hasHostCards || !sessionId) && (
          <div className="monitor-empty">
            <Icon name="activity" size={18} />
            <b>{sessionId && monitorStale ? tr("监控暂时不可用") : connectionStatus === "connected" ? tr("正在读取主机信息") : connectionStatus === "reconnecting" ? tr("等待重连") : tr("等待连接")}</b>
            <span>
              {sessionId && monitorStale ? tr("正在自动重试，也可手动重试") : hasNativeHost ? tr("连接成功后显示监控数据") : tr("请在桌面版 Farink 中连接服务器")}
            </span>
          </div>
        )}

        {hasSnapshot && !monitorStale && hasHostCards &&
          monitorSettings.enabled.every((id) => id === "gpu" || id === "gpuExtra" || id === "npu") &&
          !blockNodes.gpu && !blockNodes.npu && (
          <div className="monitor-empty">
            <Icon name="activity" size={18} />
            <b>{tr("未检测到可用的加速卡")}</b>
            <span>{tr("请确认远程主机可运行 npu-smi info 或 nvidia-smi。")}</span>
          </div>
        )}
        {monitorSettings.order
          .filter((id) => !SUB_METRICS.includes(id) && metricVisible(monitorSettings, id))
          .map((id) => (
            <Fragment key={id}>{blockNodes[id]}</Fragment>
          ))}
      </aside>
      {gpuProcOpen && (
        <div className="overlay">
          <section
            className="modal gpu-proc-modal"
            role="dialog"
            aria-modal="true"
            aria-label={tr("GPU 进程")}
          >
            <header className="modal-head">
              <h2>{tr("GPU 进程")}</h2>
              <button
                className="icon-btn"
                type="button"
                aria-label={tr("关闭")}
                onClick={() => setGpuProcOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </header>
            <div className="modal-body gpu-proc-body">
              {gpuProcLoading ? (
                <div className="preview-empty">{tr("正在读取 GPU 进程…")}</div>
              ) : gpuProcError ? (
                <div className="preview-empty is-error">{tr("读取失败")}</div>
              ) : gpuProcList.length === 0 ? (
                <div className="preview-empty">{tr("暂无 GPU 计算进程")}</div>
              ) : (
                groupGpuProcesses(gpuProcList).map((group) => (
                  <div className="gpu-proc-group" key={group.index}>
                    <div className="gpu-proc-head">
                      GPU {group.index}
                      {group.name ? ` · ${group.name}` : ""}
                    </div>
                    {group.items.map((process) => (
                      <div className="gpu-proc" key={`${group.index}-${process.pid}`}>
                        <div className="gpu-proc-top">
                          <span className="gpu-proc-pid">PID {process.pid}</span>
                          <span className="gpu-proc-user">{process.user}</span>
                          <span className="gpu-proc-mem">
                            {formatBytes(process.usedMemory * 1024 * 1024)}
                          </span>
                        </div>
                        <div className="gpu-proc-cmd">{process.command}</div>
                      </div>
                    ))}
                  </div>
                ))
              )}
            </div>
            <footer className="modal-foot">
              <span className="spacer" />
              <button
                className="btn ghost small"
                type="button"
                disabled={gpuProcLoading}
                onClick={loadGpuProcesses}
              >
                {tr("刷新")}
              </button>
              <button
                className="btn ghost small"
                type="button"
                onClick={() => setGpuProcOpen(false)}
              >
                {tr("关闭")}
              </button>
            </footer>
          </section>
        </div>
      )}
    </>
  );
});
