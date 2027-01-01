import { tr, useLanguage } from "../lib/i18n.ts";
import { useMonitorSummary } from "../lib/monitorSummary";
import { SavedWorkspace } from "../components/SavedWorkspace";
import { MonitorOverview } from "../components/MonitorOverview";
import { ConnectionList } from "../components/ConnectionList";
import { HiddenConnections } from "../components/HiddenConnections";
import { ConnectionBatch } from "../components/ConnectionBatch";
import { readPreference, writePreference } from "../lib/preferences";
import { useEffect, useMemo, useState } from "react";
import { isHarmony, writeText } from "../lib/platform";
import type { Connection, ToastLevel, WorkspaceLink } from "../lib/types";
import { sameDestination } from "../lib/workspaceAuth";
import { classifyProbeFailure, diagnosticReport } from "../lib/sessionTools";
import { formatSshEndpoint } from "../lib/sshAddress";
import { Icon } from "../components/Icon";
import { errorMessage, type ErrorInfo } from "../lib/error";

interface ConnectionsPageProps {
  recent: string[];
  onResumeGroup?: (hosts: Connection[]) => void;
  onBroadcast?: () => void;
  panelRequest?: "overview" | "transfers" | null;
  onPanelOpened?: () => void;
  visits?: Record<string, number>;
  onDuplicate: (connection: Connection) => void;
  onBatch: (item: Connection, group: string | null) => Promise<void | "removed" | "hidden" | "jumpHost">;
  connections: Connection[];
  sessions: Connection[];
  links: Partial<Record<string, WorkspaceLink | null>>;
  connectingId: string | null;
  closingIds: ReadonlySet<string>;
  failures: Partial<Record<string, ErrorInfo>>;
  onConnect: (connection: Connection) => void;
  onOpen: (connection: Connection) => void;
  onDisconnect: (connectionId: string) => void;
  onEdit: (connection: Connection) => void;
  onNew: () => void;
  onToggleFavorite: (connection: Connection) => void;
  onRestore?: () => Promise<void>;
  onRefresh?: () => void;
  onMigrate?: () => void;
  sshReadError: string;
  onNotify: (message: string, level?: ToastLevel) => void;
}

export function ConnectionsPage({
  panelRequest, onPanelOpened, onBroadcast, onResumeGroup,
  connections,
  sessions,
  links,
  connectingId,
  closingIds,
  failures,
  onConnect,
  onOpen,
  onDisconnect,
  onEdit,
  onNew,
  recent, visits = {}, onDuplicate, onBatch,
  onToggleFavorite,
  onRefresh, onRestore,
  onMigrate,
  sshReadError,
  onNotify,
}: ConnectionsPageProps) {
  const language = useLanguage();
  const [cards, setCards] = useState(() => readPreference("farink.connectionView") === "cards");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState(() => readPreference("farink.connectionSort") || "favorite");
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  useEffect(() => {
    if (panelRequest === "transfers") setOverviewOpen(false);
    if (panelRequest === "overview") {
      setOverviewOpen(sessions.length > 0);
      onPanelOpened?.();
    }
  }, [panelRequest]);
  const [batch, setBatch] = useState(false);
  const live = useMemo(() => new Map(sessions.map((item) => [item.id, item])), [sessions]);
  const [group, setGroup] = useState("");
  const refreshLabel = isHarmony ? tr("重新读取本机连接") : tr("重新读取 OpenSSH 配置");
  const [onlyFavorite, setOnlyFavorite] = useState(false);

  const copyFailure = (connection: Connection, failure: ErrorInfo) => {
    const state = failure.code === "hostKeyUnknown" || failure.code === "hostKeyChanged"
      ? "trust" : classifyProbeFailure(failure.detail || failure.message);
    void writeText("Farink · SSH\n" + diagnosticReport(state, !!connection.proxyJump, undefined, false))
      .then(() => onNotify(tr("已复制脱敏诊断结果"), "success"))
      .catch((error) => onNotify(tr("复制失败：{0}", errorMessage(error)), "error"));
  };

  const groups = useMemo(() => Array.from(new Set(connections.map((item) => item.group).filter(Boolean))), [connections]);
  const selectedGroup = groups.includes(group) ? group : "";
  const hasFavorites = connections.some((item) => item.favorite);

  const nameOrder = useMemo(() => new Intl.Collator(language, { numeric: true }), [language]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const order = new Map(recent.map((id, i) => [id, i]));
    return connections
      .filter((item) => {
        if (onlyFavorite && !item.favorite) return false;
        if (selectedGroup && item.group !== selectedGroup) return false;
        if (!q) return true;
        return `${item.name} ${item.host} ${item.username} ${item.group} ${item.note ?? ""} ${item.sshAlias ?? ""} ${item.port}`
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => {
        if (sort === "recent") return (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity);
        if (sort === "name") return nameOrder.compare(a.name, b.name);
        if (sort === "group") return nameOrder.compare(a.group, b.group) || nameOrder.compare(a.name, b.name);
        return Number(b.favorite) - Number(a.favorite);
      });
  }, [connections, selectedGroup, onlyFavorite, query, recent, sort, nameOrder]);

  const editable = visible.filter((item) =>
    !live.has(item.id) && item.id !== connectingId && item.sshAlias && !item.sshConfigIssue);

  const copyAddress = async (host: string) => {
    try {
      await writeText(host);
      onNotify(tr("已复制地址"), "success");
    } catch (error) {
      onNotify(tr("复制地址失败：{0}", errorMessage(error)), "error");
    }
  };

  const renderAddress = ({ host, port, name }: Connection) => {
    const address = formatSshEndpoint(host, port);
    return (
      <span className="home-address">
        <span className="home-address-text" title={address}>{address}</span>
        <button
          className="home-copy-address"
          type="button"
          title={tr("复制地址")}
          aria-label={tr("复制 {0} 的地址", name)}
          onClick={(event) => {
            event.stopPropagation();
            void copyAddress(host);
          }}
        >
          <Icon name="copy" size={13} />
        </button>
      </span>
    );
  };

  return (
    <div className="home">
      <div className="home-inner">
        <header className="home-head">
          <div>
            <h1>{tr("连接")}</h1>
            <p>{connections.length ? tr("{0} 台主机 · {1} 个分组 · {2} 个活动会话", connections.length, groups.length, sessions.length) : isHarmony ? tr("在本机创建连接，或从备份导入配置。") : tr("新建 SSH 连接，或从 OpenSSH 配置中读取主机。")}</p>
          </div>
          <div className="home-ssh-actions">
            {onMigrate && <button className="btn ghost" type="button" onClick={onMigrate}>{tr("迁移旧连接")}</button>}
            {onResumeGroup && <SavedWorkspace sessions={sessions} connections={connections} restore={onResumeGroup} />}
            {sessions.length > 1 && onBroadcast && <button className="btn small" type="button"
              onClick={onBroadcast}>{tr("同步输入")}</button>}
            {onRestore && <button className="btn small ghost" onClick={() => setHiddenOpen(true)}>{tr("已隐藏")}</button>}
            {onRestore && hiddenOpen && <HiddenConnections reload={onRestore} close={() => setHiddenOpen(false)} />}
            {onRefresh && (
              <button className="icon-btn" type="button" title={refreshLabel}
                aria-label={refreshLabel} onClick={onRefresh}>
                <Icon name="refresh" size={15} />
              </button>
            )}
            <button className="btn primary" type="button" onClick={onNew}>
              <Icon name="plus" size={14} />
              {tr("新建连接")}
            </button>
          </div>
        </header>
        {sshReadError && <p className="ssh-read-error" role="status">{isHarmony ? tr("读取本机连接失败：") : tr("读取 OpenSSH 配置失败：")}{sshReadError}</p>}

        <div className="home-toolbar">
          <label className="home-search">
            <Icon name="search" size={15} />
            <input
              id="conn-search"
              type="search"
              value={query}
              placeholder={tr("搜索名称、地址、分组或标签")}
              onChange={(event) => setQuery(event.target.value)}
              aria-label={tr("搜索连接")}
            />
          </label>

          <label className="group-filter">
            <select
              value={selectedGroup}
              onChange={(event) => setGroup(event.target.value)}
              aria-label={tr("按分组筛选")}
            >
              <option value="">{tr("全部分组")}</option>
              {groups.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
            <Icon name="chevronDown" size={13} />
          </label>

          <label className="group-filter">
            <select aria-label={tr("连接排序")} value={sort} onChange={(event) => {
              setSort(event.target.value);
              writePreference("farink.connectionSort", event.target.value);
            }}>
              <option value="favorite">{tr("收藏优先")}</option>
              <option value="recent">{tr("最近使用")}</option>
              <option value="name">{tr("名称排序")}</option>
              <option value="group">{tr("按组展示")}</option>
            </select>
            <Icon name="chevronDown" size={13} />
          </label>
          <button type="button" className="btn small ghost" disabled={!editable.length} onClick={() => setBatch(true)}>{tr("批量管理")}</button>
          {batch && <ConnectionBatch items={editable}
            groups={groups} onApply={onBatch} onResult={onNotify} onClose={() => setBatch(false)} />}

          {(hasFavorites || onlyFavorite) && (
            <button
              className={`fav-filter ${onlyFavorite ? "is-on" : ""}`}
              type="button"
              aria-pressed={onlyFavorite}
              onClick={() => setOnlyFavorite((current) => !current)}
            >
              <Icon name="star" size={14} className={onlyFavorite ? "is-filled" : ""} />
              {tr("只看收藏")}
            </button>
          )}
        </div>

        <div className="home-grid">
          <section className="connections-pane">
            <div className="list-label">
              <span>{tr("连接 ·")} {visible.length} / {connections.length}</span>
              <div className="view-switch" role="group" aria-label={tr("连接视图")}>
                {(["list", "grid"] as const).map((icon) => {
                  const value = icon === "grid";
                  const title = value ? tr("卡片视图") : tr("列表视图");
                  return <button type="button" key={icon} title={title} aria-label={title} aria-pressed={cards === value}
                    onClick={() => { setCards(value); writePreference("farink.connectionView", value ? "cards" : "list"); }}>
                    <Icon name={icon} size={14} /></button>;
                })}
              </div>
            </div>

            {visible.length > 0 ? (
              <ConnectionList items={visible} cards={cards} grouped={sort === "group" && !selectedGroup && !query.trim()}
                variableHeight={visible.some((item) => !!failures[item.id])}>
                {(connection) => {
                  const visit = visits[connection.id] ? new Date(visits[connection.id]) : null;
                  const tags = connection.note?.match(/#[^\s#，,]+/g);
                  const current = live.get(connection.id);
                  const isOpen = !!current && sameDestination(current, connection);
                  const isConnecting = connectingId === connection.id;
                  const failure = !isConnecting && !isOpen ? failures[connection.id] : undefined;
                  return (
                    <div className="conn-card" data-row-id={connection.id} key={connection.id}>
                      <div
                        className={`conn-row ${isConnecting ? "is-connecting" : ""}`}
                        onClick={() => {
                          if (isConnecting) return;
                          if (isOpen) onOpen(connection);
                          else onConnect(connection);
                        }}
                      >
                        <span className="conn-main">
                          <button
                            className="conn-name"
                            type="button"
                            title={connection.note ? connection.name + " · " + connection.note : connection.name}
                            aria-label={`${isOpen ? tr("打开") : tr("连接")} ${connection.name}`}
                            disabled={isConnecting}
                          >
                            {connection.color && (
                              <i className={`env-dot ${connection.color}`} title={tr("环境色标")} />
                            )}
                            {connection.name}
                          </button>
                          <span className="conn-addr">
                            <span className="conn-meta-item" title={connection.username}>
                              <span className="conn-meta-label">{tr("用户")}</span>
                              <span className="conn-meta-value">{connection.username}</span>
                            </span>
                            <span className="conn-meta-item conn-meta-address">
                              <span className="conn-meta-label">{tr("地址")}</span>
                              {renderAddress(connection)}
                            </span>
                            {connection.system?.os && (
                              <span className="conn-meta-item" title={connection.system.os}>
                                <span className="conn-meta-label">{tr("系统")}</span>
                                <span className="conn-meta-value">{connection.system.os}</span>
                              </span>
                            )}
                          </span>
                        </span>
                        {cards && !!tags?.length && <span className="conn-tags">
                          {Array.from(new Set(tags)).slice(0, 3).map((tag) => <button key={tag} type="button" onClick={(event) => {
                            event.stopPropagation();
                            setQuery(tag);
                          }}>{tag}</button>)}
                        </span>}
                        <span className="conn-group" title={connection.group}>{connection.group}</span>
                        <span className="conn-last" title={visit ? tr("上次访问 ") + visit.toLocaleString(language) : undefined}>
                          {isConnecting ? (
                            <span className="conn-connecting">{tr("连接中…")}</span>
                          ) : isOpen ? (
                            links[connection.id] === null
                              ? <span>{tr("已断开")}</span>
                              : links[connection.id] ? <span className="conn-open">{tr("已连接")}</span> : <span>{tr("连接中…")}</span>
                          ) : failure ? (
                            <span className="conn-failed">{tr("连接失败")}</span>
                          ) : (
                            visit ? visit.toDateString() === new Date().toDateString()
                              ? visit.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12: false })
                              : visit.toLocaleDateString(language, { month: "2-digit", day: "2-digit" })
                              : connection.lastUsed
                          )}
                        </span>
                        <span className="conn-actions">
                          <button
                            className={`row-fav ${connection.favorite ? "is-on" : ""}`}
                            type="button"
                            aria-label={`${connection.favorite ? tr("取消收藏") : tr("收藏")} ${connection.name}`}
                            aria-pressed={connection.favorite}
                            onClick={(event) => {
                              event.stopPropagation();
                              onToggleFavorite(connection);
                            }}
                          >
                            <Icon name="star" size={14} className={connection.favorite ? "is-filled" : ""} />
                          </button>
                          <button className="row-edit" type="button" title={tr("复制连接配置")} aria-label={tr("复制连接 {0}", connection.name)}
                            onClick={(event) => { event.stopPropagation(); onDuplicate(connection); }}>
                            <Icon name="copy" size={14} />
                          </button>
                          <button
                            className="row-edit"
                            type="button"
                            aria-label={tr("编辑 {0}", connection.name)}
                            onClick={(event) => {
                              event.stopPropagation();
                              onEdit(connection);
                            }}
                          >
                            <Icon name="edit" size={14} />
                          </button>
                          <Icon name="arrowRight" size={15} className="conn-arrow" />
                        </span>
                      </div>
                      {failure && (
                        <div className="conn-failure">
                          <p role="status">{failure.message}</p>
                          <div className="conn-failure-actions">
                            <button className="btn ghost small" type="button" disabled={connectingId !== null}
                              aria-label={tr("重试连接 {0}", connection.name)} onClick={() => onConnect(connection)}>
                              <Icon name="refresh" size={12} /> {tr("重试")}
                            </button>
                            <button className="btn ghost small" type="button" onClick={() => onEdit(connection)}>
                              {tr("编辑连接")}
                            </button>
                            <button className="btn ghost small" type="button" onClick={() => copyFailure(connection, failure)}>
                              <Icon name="copy" size={12} /> {tr("复制脱敏结果")}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                }}
              </ConnectionList>
            ) : (
              <div className="empty">
                <Icon name={connections.length === 0 ? "server" : "search"} size={20} />
                <b>{connections.length === 0 ? tr("还没有保存的连接") : tr("没有匹配的连接")}</b>
                <span>
                  {connections.length === 0
                    ? tr("输入主机和用户名，或将 ssh user@host 粘贴到主机栏。")
                    : onlyFavorite
                      ? tr("点卡片右侧的星标可以收藏常用主机。")
                      : tr("换个名称、地址或分组试试。")}
                </span>
                {!connections.length && <>
                  <span>{tr("首次连接时，请向服务器管理员核对主机指纹。")}</span>
                  <span>{isHarmony
                    ? tr("可在新建连接时导入私钥，或使用密码登录。")
                    : tr("已有主机？可从 ~/.ssh/config 重新读取连接。")}</span>
                </>}
                {connections.length ? <button className="btn small ghost" onClick={() => {
                  setQuery(""); setGroup(""); setOnlyFavorite(false);
                }}>{tr("清除筛选")}</button> : <button className="btn small primary" onClick={onNew}>{tr("创建第一个连接")}</button>}
              </div>
            )}
          </section>

          <aside className="session-pane">
            <div className="list-label">
              <span>{tr("活动会话")} · {sessions.length}</span>
              {sessions.length > 0 && <button className="btn small" type="button" onClick={() => setOverviewOpen(true)}>
                <Icon name="activity" size={14} />{tr("监控总览")}
              </button>}
            </div>
            {overviewOpen && <MonitorOverview sessions={sessions} links={links} close={() => setOverviewOpen(false)}
              open={(session) => { setOverviewOpen(false); onOpen(session); }} />}

            {sessions.length > 0 ? (
              <div className="session-list">
                {sessions.map((session) => (
                  <div
                    key={session.id}
                    className="session-item"
                    onClick={() => onOpen(session)}
                  >
                    <div className="session-top">
                      <button className="session-name" type="button" title={session.name} aria-label={tr("打开会话 {0}", session.name)}>
                        {session.name}
                      </button>
                      <button
                        className="btn danger small"
                        type="button"
                        disabled={closingIds.has(session.id)}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDisconnect(session.id);
                        }}
                      >
                        {closingIds.has(session.id) ? tr("正在断开…") : tr("断开")}
                      </button>
                    </div>
                    <span className="session-addr">
                      <span className="conn-meta-value" title={session.username}>{session.username}@</span>
                      {renderAddress(session)}
                    </span>
                    <SessionSummary link={links[session.id]} />
                  </div>
                ))}
              </div>
            ) : (
              <div className="session-empty">
                <Icon name="terminal" size={18} />
                <b>{tr("暂无活动会话")}</b>
                <span>{tr("从左侧连接主机，会话会出现在这里。")}</span>
              </div>
            )}
          </aside>
        </div>

        <p className="home-foot">{tr("连接配置保存在本机，不经过任何服务器。")}</p>
      </div>
    </div>
  );
}

function SessionSummary({ link }: { link?: WorkspaceLink | null }) {
  const usage = useMonitorSummary(link?.id ?? "");
  const latency = link?.latencyMs != null ? link.latencyMs + " ms" : "";
  const text = link ? [usage, latency].filter(Boolean).join(" · ") : link === null ? tr("连接已中断") : tr("连接中…");
  return text ? <span className="session-summary">{text}</span> : null;
}
