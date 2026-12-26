import { tr } from "../lib/i18n.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { hasNativeHost, invoke } from "../lib/platform";
import type { AgentStatus, ToastLevel, Tunnel, TunnelStatus } from "../lib/types";
import { sameTunnelEndpoints, TUNNEL_KINDS, tunnelSpec } from "../lib/types";
import { formatSize } from "../lib/fs";
import { errorMessage } from "../lib/error";
import { Icon } from "./Icon";

const POLL_MS = 1500;

const AGENT_STATE: Record<AgentStatus["state"], { label: string; dot: string }> = {
  pending: { get label() { return tr("Agent 转发协商中"); }, dot: "idle" },
  on: { get label() { return tr("Agent 转发已开启"); }, dot: "online" },
  refused: { get label() { return tr("Agent 转发不可用"); }, dot: "error" },
};

interface TunnelPanelProps {
  connectionId: string;
  workspace?: Promise<string>;
  connected: boolean;
  tunnels: Tunnel[];
  /** `-A` asks the server once per connection, so the panel only reports it. */
  agentForward: boolean;
  /** Only the visible panel polls; a hidden view must not keep talking to the backend. */
  active: boolean;
  onNotify: (message: string, level?: ToastLevel) => void;
}

function flagOf(kind: Tunnel["kind"]): string {
  return TUNNEL_KINDS.find((item) => item.id === kind)?.flag ?? "-L";
}

export function TunnelPanel({
  connectionId,
  workspace,
  connected,
  tunnels,
  agentForward,
  active,
  onNotify,
}: TunnelPanelProps) {
  const [statuses, setStatuses] = useState<Record<string, TunnelStatus>>({});
  const [agent, setAgent] = useState<AgentStatus | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const inFlight = useRef(false);
  const mutation = useRef(0);
  const changing = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    if (!hasNativeHost || !workspace || !connected || inFlight.current) return;
    const generation = mutation.current;
    inFlight.current = true;
    try {
      const scope = { connectionId, workspaceId: await workspace };
      const list = await invoke<TunnelStatus[]>("list_tunnels", scope);
      if (generation !== mutation.current) return;
      const next: Record<string, TunnelStatus> = {};
      for (const status of list) next[status.id] = status;
      setStatuses(next);
      setLoadError("");
      if (agentForward) {
        setAgent(await invoke<AgentStatus | null>("agent_status", scope));
      }
    } catch (error) {
      // A dropped read keeps the last snapshot; the next tick retries.
      setLoadError(errorMessage(error));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [connectionId, workspace, connected, agentForward]);

  useEffect(() => {
    if (!active) return;
    if (!hasNativeHost || !workspace || !connected) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, refresh, connected, workspace]);

  const toggle = async (tunnel: Tunnel, restart = false) => {
    if (!workspace || !connected || changing.current.has(tunnel.id)) return;
    const running = statuses[tunnel.id]?.state === "running";
    changing.current.add(tunnel.id);
    mutation.current++;
    setBusy(new Set(changing.current));
    let action = running ? tr("停止") : tr("启动");
    try {
      const scope = { connectionId, tunnelId: tunnel.id, workspaceId: await workspace };
      if (running) {
        const stopped = await invoke<TunnelStatus>("stop_tunnel", scope);
        setStatuses((current) => ({ ...current, [tunnel.id]: stopped }));
        if (!restart) return;
        action = tr("重新启动");
      }
      const started = await invoke<TunnelStatus>("start_tunnel", scope);
      setStatuses((current) => ({ ...current, [tunnel.id]: started }));
      const label = tunnel.name.trim() || tr("{0} 转发", flagOf(tunnel.kind));
      onNotify(tr("{0}已启动", label), "success");
    } catch (error) {
      onNotify(tr("{0}失败：{1}", action, errorMessage(error)), "error");
    } finally {
      changing.current.delete(tunnel.id);
      mutation.current++;
      setBusy(new Set(changing.current));
      if (active) void refresh();
    }
  };

  const rows = tunnels.map((tunnel) => ({ tunnel, status: statuses[tunnel.id] }));
  const runningCount = rows.filter((row) => row.status?.state === "running").length;

  return (
    <section className="tunnel-view" aria-label={tr("端口转发")}>
      {tunnels.length > 0 && (
        <div className="tunnel-summary">
          <span>
            {runningCount} / {tunnels.length} {tr("运行中")}
          </span>
        </div>
      )}

      {loadError && tunnels.length > 0 && (
        <div className="tunnel-load-error" role="alert">{tr("读取转发状态失败：")}{loadError}</div>
      )}

      {agentForward && agent && (
        <div className="agent-row">
          <span className={`dot ${AGENT_STATE[agent.state].dot}`} />
          <span className="agent-state">{AGENT_STATE[agent.state].label}</span>
          {agent.state === "on" && (
            <>
              {agent.identities > 0 && <span>{tr("可用私钥")} {agent.identities}</span>}
              {agent.localAgent && <span>{tr("本机 ssh-agent")}</span>}
              <span className="agent-signed mono">{tr("已签名")} {agent.signed} {tr("次")}</span>
            </>
          )}
          {agent.error && <span className="agent-error">{agent.error}</span>}
        </div>
      )}

      {tunnels.length === 0 ? (
        <div className="tunnel-empty">
          <Icon name="globe" size={20} />
          <b>{tr("这条连接还没有端口转发")}</b>
          <span>
            {tr("在连接编辑器的「高级选项 → 端口转发」里添加本地转发 -L、远程转发 -R 或 SOCKS5 代理 -D。")}
          </span>
        </div>
      ) : (
        <div className="tunnel-list">
          {rows.map(({ tunnel, status }) => {
            const state = status?.state ?? "stopped";
            const isRunning = state === "running";
              const live = isRunning && status?.definition ? status.definition : tunnel;
              const changed = !sameTunnelEndpoints(live, tunnel);
            return (
              <div
                key={tunnel.id}
                className={`tunnel-row ${isRunning ? "is-running" : ""} ${
                  state === "error" ? "is-error" : ""
                }`}
              >
                <div className="tunnel-main">
                  <div className="tunnel-top">
                    <span
                      className={`dot ${isRunning ? "online" : state === "error" ? "error" : "offline"}`}
                    />
                    <span className="tunnel-flag">{flagOf(live.kind)}</span>
                    <span className="tunnel-name">{tunnel.name || tr("未命名转发")}</span>
                    <span className="tunnel-spec mono" title={tunnelSpec(live)}>{tunnelSpec(live)}</span>
                    {tunnel.autoStart && <span className="tunnel-auto">{tr("连接时启动")}</span>}
                  </div>
                  <div className="tunnel-stats">
                    {isRunning ? (
                      <>
                        <span className="tunnel-bound mono">
                          {status?.bound ? tr("监听 {0}", status.bound) : tr("未绑定")}
                        </span>
                        <span>{tr("活跃")} {status?.active ?? 0}</span>
                        <span>{tr("累计")} {status?.served ?? 0}</span>
                        {(status?.failed ?? 0) > 0 && (
                          <span className="is-warn">{tr("失败")} {status?.failed ?? 0}</span>
                        )}
                        <span className="tunnel-traffic">↑ {formatSize(status?.bytesUp ?? 0)}</span>
                        <span className="tunnel-traffic">↓ {formatSize(status?.bytesDown ?? 0)}</span>
                      </>
                    ) : (
                      <span className="tunnel-idle">
                        {loading && !status ? tr("读取中…") : state === "error" ? tr("启动失败") : tr("已停止")}
                      </span>
                    )}
                  </div>
                  {changed && <div className="tunnel-stats" role="status">
                    <span className="is-warn">{tr("仍在使用原配置。重启会中断此隧道的现有连接。")}</span>
                    <span className="mono">{tr("新配置")} {tunnelSpec(tunnel)}</span>
                    <button className="btn ghost small" type="button" disabled={busy.has(tunnel.id) || !connected}
                      onClick={() => void toggle(tunnel, true)}>{tr("重启并应用")}</button>
                  </div>}
                  {status?.error && <div className="tunnel-error">{status.error}</div>}
                </div>

                <button
                  className={`btn small ${isRunning ? "ghost" : "primary"}`}
                  type="button"
                  disabled={busy.has(tunnel.id) || !hasNativeHost || !workspace || !connected}
                  onClick={() => toggle(tunnel)}
                >
                  {busy.has(tunnel.id) ? tr("处理中…") : isRunning ? tr("停止") : tr("启动")}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
