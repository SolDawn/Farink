import { tr, useLanguage, getLanguage } from "../lib/i18n.ts";
import { readPreference, writePreference } from "../lib/preferences";
import { memo, useState, type ReactNode } from "react";
import { hasNativeHost } from "../lib/platform";
import { MONITOR_BLOCKS, SUB_METRICS, formatNet, metricVisible, type MonitorBlockId, type MonitorSettings } from "../lib/settings";
import { useWorkspaceMonitor } from "../lib/useWorkspaceMonitor";
import type { WorkspaceLink, ToastLevel } from "../lib/types";
import type { SessionStatus } from "./TerminalTabs";
import { AcceleratorPanel } from "./AcceleratorPanel";
import { TrendChart } from "./TrendChart";
import { Icon } from "./Icon";

function formatBytes(value: number) {
  const gb = value / 1024 ** 3;
  return gb >= 1024 ? `${(gb / 1024).toFixed(2)} TB` : `${gb.toFixed(1)} GB`;
}

/** 磁盘 IO 的后端单位是 KiB/s。 */
function formatKib(value: number) {
  if (value >= 1024) return `${(value / 1024).toFixed(1)} MB/s`;
  return `${value.toFixed(0)} KB/s`;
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
  hostId?: string;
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
  hostId, name, open, visible, link, connectionStatus, monitorSettings, onAlert,
}: MonitorPanelProps) {
  useLanguage();
  const foldKey = "farink.fold." + (hostId ?? name);
  const [folded, setFolded] = useState(() => new Set(readPreference(foldKey)?.split(",").filter(Boolean)));
  const sessionId = link?.id ?? null;
  const latencyMs = link?.latencyMs ?? null;
  const latencyHistory = link?.latencyHistory ?? [];
  const hasHostCards = monitorSettings.enabled.some((id) => id !== "latency");
  const { monitor, hasSnapshot, monitorStale, retryMonitor } = useWorkspaceMonitor(
    sessionId, monitorSettings, visible && open && hasHostCards, name, onAlert);
  const [coresOpen, setCoresOpen] = useState(false);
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
    gpu: monitor.gpus.length > 0 ? (
      <AcceleratorPanel compact={folded.has("gpu")} hostId={hostId} kind="GPU" key={"gpu-" + sessionId} sessionId={sessionId} chips={monitor.gpus}
        extended={monitorSettings.enabled.includes("gpuExtra")} history={monitor.gpuHistory}
        times={monitor.sampleTimes.slice(-samples)} threshold={monitorSettings.alerts.gpu.value}
        memoryLimit={monitorSettings.alerts.gpuMemory?.value} tempLimit={monitorSettings.alerts.gpuTemp?.value} />
    ) : null,
    npu: monitor.npus.length > 0 ? (
      <AcceleratorPanel compact={folded.has("npu")} hostId={hostId} kind="NPU" key={"npu-" + sessionId} sessionId={sessionId} chips={monitor.npus} history={monitor.npuHistory}
        times={monitor.sampleTimes.slice(-samples)} threshold={monitorSettings.alerts.npu.value}
        memoryLimit={monitorSettings.alerts.npuMemory?.value} tempLimit={monitorSettings.alerts.npuTemp?.value} />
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
          .map(id => {
            if (!blockNodes[id]) return null;
            const closed = folded.has(id);
            const label = MONITOR_BLOCKS.find(item => item.id === id)?.label ?? id;
            return <div className="monitor-fold" key={id}>
              <button type="button" className="monitor-toggle" aria-expanded={!closed}
                aria-label={closed && (id === "gpu" || id === "npu") ? undefined : label} onClick={() => {
                  const next = new Set(folded);
                  if (closed) next.delete(id); else next.add(id);
                  setFolded(next);
                  writePreference(foldKey, [...next].join(","));
                }}><Icon name={closed ? "chevronRight" : "chevronDown"} size={13} />{closed && (id === "gpu" || id === "npu" ? blockNodes[id] : label)}</button>
              {!closed && blockNodes[id]}
            </div>;
          })}
      </aside>
    </>
  );
});
