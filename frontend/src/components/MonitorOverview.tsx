import { tr, useLanguage } from "../lib/i18n.ts";
import { useMonitorOverview, useOverviewSubscription } from "../lib/monitorSummary";
import { formatNet, readMonitorSettings } from "../lib/settings";
import type { Connection, WorkspaceLink } from "../lib/types";
import { Icon } from "./Icon";
import { ModalDialog } from "./ModalDialog";
import "../styles/monitorOverview.css";

interface Props {
  sessions: Connection[];
  links: Partial<Record<string, WorkspaceLink | null>>;
  open: (session: Connection) => void;
  close: () => void;
}

function Metric({ label, value }: { label: string; value?: number }) {
  const percent = value != null && Number.isFinite(value) ? Math.round(value) : null;
  return <span className="overview-metric">
    <span>{label}</span><b>{percent === null ? "—" : percent + "%"}</b>
    <span className="overview-track">{percent !== null &&
      <i style={{ width: Math.min(100, Math.max(0, percent)) + "%", background: percent >= 90 ? "var(--amber)" : undefined }} />}</span>
  </span>;
}

function OverviewHost({ host, link, open, unit }: {
  host: Connection; link?: WorkspaceLink | null; open: Props["open"]; unit: ReturnType<typeof readMonitorSettings>["netUnit"];
}) {
  const sample = useMonitorOverview(link?.id ?? "");
  const language = useLanguage();
  return <button type="button" className="overview-host" onClick={() => open(host)} aria-label={tr("打开会话 {0}", host.name)}>
    <span className="overview-head"><strong title={host.name}>{host.name}</strong>
      <span>{link?.latencyMs != null ? link.latencyMs + " ms" : link ? tr("已连接") : link === null ? tr("连接已中断") : tr("连接中…")}</span>
    </span>
    <span className="overview-metrics">
      <Metric label="CPU" value={sample?.cpu} />
      <Metric label={tr("内存")} value={sample?.memory} />
      <Metric label={tr("磁盘")} value={sample?.disk} />
      <Metric label="GPU" value={sample?.gpu} />
      <Metric label="NPU" value={sample?.npu} />
    </span>
    <span className="overview-foot">
      <span>{sample?.down != null && sample.up != null ? "↓ " + formatNet(sample.down, unit) + "   ↑ " + formatNet(sample.up, unit) : "—"}</span>
      <span>{sample ? new Date(sample.time).toLocaleTimeString(language, { hourCycle: "h23" }) : tr("暂无采样")}</span>
    </span>
  </button>;
}

export function MonitorOverview({ sessions, links, open, close }: Props) {
  useOverviewSubscription();
  const unit = readMonitorSettings().netUnit;
  return <ModalDialog className="monitor-overview" label={tr("监控总览")} onCancel={close}>
    <header className="modal-head">
      <h2>{tr("监控总览")} · {sessions.length}</h2>
      <button type="button" className="icon-btn" data-initial-focus="" onClick={close} aria-label={tr("关闭")}><Icon name="close" /></button>
    </header>
    <div className="modal-body">
      <p>{tr("每 15 秒更新。磁盘和加速卡显示最高占用率，点击主机打开会话。")}</p>
      <div className="overview-grid">
        {sessions.map((host) => <OverviewHost key={host.id} host={host} link={links[host.id]} open={open} unit={unit} />)}
        {!sessions.length && <span>{tr("暂无活动会话")}</span>}
      </div>
    </div>
  </ModalDialog>;
}
