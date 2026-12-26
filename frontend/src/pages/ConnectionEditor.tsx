import { tr } from "../lib/i18n.ts";
import { useEffect, useMemo, useState, type ClipboardEvent } from "react";
import { classifyProbeFailure, diagnosticReport, type Diagnosis } from "../lib/sessionTools";
import "../styles/sessionTools.css";
import { hasNativeHost, isHarmony, invoke, writeText } from "../lib/platform";
import type {
  AuthMethod,
  Connection,
  JumpPlan,
  ProbeResult,
  ToastLevel,
  Tunnel,
  TunnelKind,
} from "../lib/types";
import { ENVIRONMENTS, TUNNEL_KINDS } from "../lib/types";
import { describeError, logError } from "../lib/error";
import { randomUuid } from "../lib/uuid";
import { looksLikeSshAddress, parseSshAddress } from "../lib/sshAddress";
import { Icon } from "../components/Icon";
import { HostKeyDialog, type HostKeyAlert } from "../components/HostKeyDialog";
import { UnsavedFiles } from "../components/UnsavedFiles";

interface ConnectionEditorProps {
  unsavedFiles?: string[];
  connection: Connection | null;
  connections: Connection[];
  groups: string[];
  onClose: () => void;
  onSave: (connection: Connection, secret?: string) => Promise<void>;
  onSaveAndConnect: (connection: Connection, secret?: string) => Promise<void>;
  template?: Connection;
  transfers?: number;
  onDelete: (connection: Connection) => Promise<void>;
  onNotify: (message: string, level?: ToastLevel) => void;
}

/** Ports stay strings while typing, so clearing a field does not jump to 0. */
interface TunnelDraft {
  id: string;
  name: string;
  kind: TunnelKind;
  listenHost: string;
  listenPort: string;
  destHost: string;
  destPort: string;
  autoStart: boolean;
}

interface Draft {
  note: string;
  name: string;
  sshAlias: string;
  host: string;
  port: string;
  username: string;
  group: string;
  color: string;
  auth: AuthMethod;
  keyName: string;
  /** Undefined until edited; an explicitly empty value clears the stored credential. */
  password?: string;
  proxyJump: string;
  agentForward: boolean;
  keepalive: string;
  tunnels: TunnelDraft[];
}

// HarmonyOS has no ssh-agent, so that method can only fail there; `auto` still
// falls back to keys and the password when the agent is missing.
const authOptions: { key: AuthMethod; label: string }[] = [
  { key: "auto", get label() { return tr("自动"); } },
  { key: "password", get label() { return tr("密码"); } },
  { key: "privateKey", get label() { return tr("私钥"); } },
  ...(isHarmony ? [] : [{ key: "agent" as AuthMethod, label: "Agent" }]),
];

function newTunnel(kind: TunnelKind = "local"): TunnelDraft {
  return {
    id: `tn-${Date.now().toString(36)}-${Math.round(Math.random() * 1e4).toString(36)}`,
    name: "",
    kind,
    listenHost: defaultListenHost(kind),
    listenPort: "",
    destHost: "",
    destPort: "",
    autoStart: false,
  };
}

function fromTunnel(tunnel: Tunnel): TunnelDraft {
  return {
    id: tunnel.id,
    name: tunnel.name,
    kind: tunnel.kind,
    listenHost: tunnel.listenHost,
    listenPort: tunnel.listenPort ? String(tunnel.listenPort) : "",
    destHost: tunnel.destHost,
    destPort: tunnel.destPort ? String(tunnel.destPort) : "",
    autoStart: tunnel.autoStart,
  };
}

function toTunnel(item: TunnelDraft): Tunnel {
  return {
    id: item.id,
    name: item.name.trim(),
    kind: item.kind,
    listenHost: item.listenHost.trim(),
    listenPort: Number(item.listenPort) || 0,
    destHost: item.kind === "socks" ? "" : item.destHost.trim(),
    destPort: item.kind === "socks" ? 0 : Number(item.destPort) || 0,
    autoStart: item.autoStart,
  };
}

function kindLabel(kind: TunnelKind): string {
  return TUNNEL_KINDS.find((item) => item.id === kind)?.label ?? tr("端口转发");
}

/** 与后端 tunnel::validate 同规则的本地校验，返回第一处问题。 */
function tunnelProblem(item: TunnelDraft): string | null {
  const label = item.name.trim() || kindLabel(item.kind);
  const listen = Number(item.listenPort);
  if (item.kind !== "remote" && (!listen || listen < 1 || listen > 65535)) {
    return tr("「{0}」需要 1 到 65535 之间的监听端口", label);
  }
  if (item.kind === "remote" && !item.listenHost.trim()) {
    return tr("「{0}」缺少服务器监听地址", label);
  }
  if (item.kind !== "socks") {
    const dest = Number(item.destPort);
    if (!item.destHost.trim() || !dest || dest < 1 || dest > 65535) {
      return tr("「{0}」需要填写目标地址和端口", label);
    }
  }
  return null;
}

/** `ssh` 命令行回显，没填完的部分用省略号。 */
function draftSpec(item: TunnelDraft): string {
  const fallback = item.kind === "remote" ? "*" : "127.0.0.1";
  const listen = `${item.listenHost.trim() || fallback}:${item.listenPort || "…"}`;
  if (item.kind === "socks") return `-D ${listen}`;
  const flag = item.kind === "local" ? "-L" : "-R";
  return `${flag} ${listen}:${item.destHost.trim() || "…"}:${item.destPort || "…"}`;
}

/** 新建时的默认监听地址：远程转发由服务器选，其余只对本机开放。 */
function defaultListenHost(kind: TunnelKind): string {
  return kind === "remote" ? "*" : "127.0.0.1";
}

/** 跳板机字段里的逗号分隔列表。 */
function jumpTokens(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function toggleJump(value: string, token: string): string {
  const tokens = jumpTokens(value);
  const next = tokens.includes(token)
    ? tokens.filter((item) => item !== token)
    : [...tokens, token];
  return next.join(",");
}

function toDraft(connection: Connection | null): Draft {
  const auth = connection?.auth ?? "privateKey";
  return {
    note: connection?.note ?? "",
    name: connection?.name ?? "",
    sshAlias: connection?.sshAlias ?? "",
    host: connection?.host ?? "",
    port: String(connection?.port ?? 22),
    username: connection?.username ?? "",
    group: connection?.group ?? tr("默认"),
    color: connection?.color ?? "",
    auth: isHarmony && auth === "agent" ? "auto" : auth,
    keyName: connection?.keyName ?? (auth === "auto" ? "" : "id_ed25519"),
    proxyJump: connection?.proxyJump ?? "",
    agentForward: connection?.agentForward ?? false,
    keepalive: String(connection?.keepalive ?? 30),
    tunnels: (connection?.tunnels ?? []).map(fromTunnel),
  };
}

export function ConnectionEditor({
  template,
  connection,
  unsavedFiles,
  connections,
  groups,
  onClose,
  onSave,
  onSaveAndConnect,
  transfers = 0,
  onDelete,
  onNotify,
}: ConnectionEditorProps) {
  const [draft, setDraft] = useState<Draft>(() => {
    if (!template) return toDraft(connection);
    const draft = toDraft(template);
    return { ...draft, name: template.name + tr(" 副本"), sshAlias: "", agentForward: false,
      tunnels: draft.tunnels.map((rule) => ({ ...rule, id: "tn-" + randomUuid(), autoStart: false })) };
  });
  const [storedPassword, setStoredPassword] = useState("");
  const accountChanged = connection && (draft.host.trim() !== connection.host ||
    Number(draft.port) !== connection.port || draft.username.trim() !== connection.username ||
    draft.proxyJump.trim() !== (connection.proxyJump ?? ""));
  const displayedPassword = draft.password ?? (accountChanged ? "" : storedPassword);
  const [advanced, setAdvanced] = useState(
    () =>
      Boolean(connection?.proxyJump) ||
      Boolean(connection?.agentForward) ||
      (connection?.tunnels.length ?? 0) > 0
  );
  const [automaticName, setAutomaticName] = useState(!connection && !template);
  const [diagnosis, setDiagnosis] = useState<{ state: Diagnosis; latency?: number } | null>(null);
  useEffect(() => { setDiagnosis(null); }, [draft]);
  const report = diagnosis && diagnosticReport(diagnosis.state, !!draft.proxyJump.trim(), diagnosis.latency);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newId] = useState(() => "cn-" + randomUuid());
  const [testState, setTestState] = useState<"" | "ok" | "bad">("");
  const [testHostKey, setTestHostKey] = useState<{
    alert: HostKeyAlert;
    connection: Connection;
    secret: string | null;
  } | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [plan, setPlan] = useState<JumpPlan | null>(null);
  const [pastedAddress, setPastedAddress] = useState("");

  const peers = useMemo(
    () => connections.filter((item) => item.id !== connection?.id),
    [connections, connection]
  );

  useEffect(() => {
    if (!connection || !hasNativeHost) return;
    let cancelled = false;
    void invoke<string | null>("get_secret", { connectionId: connection.id })
      .then((stored) => {
        if (!cancelled) setStoredPassword(stored ?? "");
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [connection?.id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !testHostKey) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, testHostKey]);

  const patch = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setTestState("");
    if (key === "host" || key === "username" || key === "port") setPastedAddress("");
    if (key === "name") setAutomaticName(!String(value).trim());
    setDraft((current) => ({
      ...current, [key]: value,
      ...(key === "host" && automaticName ? { name: String(value).trim() } : {}),
    }));
  };

  const pasteAddress = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text/plain");
    const address = parseSshAddress(text);
    if (!address) {
      if (looksLikeSshAddress(text)) {
        event.preventDefault();
        setPastedAddress(tr("无法识别 SSH 地址，请检查格式，或手动填写主机、用户名和端口。"));
      }
      return;
    }
    event.preventDefault();
    setTestState("");
    setPlan(null);
    setDraft((current) => ({
      ...current,
      name: automaticName || !current.name.trim() ? address.host : current.name,
      host: address.host,
      username: address.username ?? current.username,
      port: address.port === undefined ? connection ? current.port : "22" : String(address.port),
    }));
    setPastedAddress(address.hasOtherArguments
      ? tr("已填入连接地址。命令中的其他参数请在表单中确认。")
      : tr("已填入连接地址，请核对后保存。"));
  };

  const collect = (): Connection | null => {
    if (!draft.host.trim() || !draft.username.trim()) return null;
    const port = Number(draft.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      id: connection?.id ?? newId,
      sshAlias: draft.sshAlias.trim() || undefined,
      name: draft.name.trim() || draft.host.trim(),
      host: draft.host.trim(),
      port,
      username: draft.username.trim(),
      group: draft.group.trim() || tr("默认"),
      color: draft.color,
      auth: draft.auth,
      keyName: draft.auth === "privateKey" || draft.auth === "auto" ? draft.keyName.trim() || undefined : undefined,
      identityFiles: draft.auth === "privateKey" || draft.auth === "auto"
        ? (connection?.identityFiles ?? []).slice(draft.keyName.trim() === connection?.keyName ? 0 : 1)
        : undefined,
      sshConfigIssue: connection?.sshConfigIssue,
      sshPasswordAllowed: draft.auth === connection?.auth ? connection.sshPasswordAllowed : undefined,
      sshAgentAllowed: draft.auth === connection?.auth ? connection.sshAgentAllowed : undefined,
      sshDefaultKeys: draft.auth === connection?.auth ? connection.sshDefaultKeys : undefined,
      status: connection?.status ?? "idle",
      lastUsed: connection?.lastUsed ?? tr("尚未连接"),
      note: draft.note.trim() || undefined,
      favorite: connection?.favorite ?? false,
      system: accountChanged ? undefined : connection?.system,
      proxyJump: draft.proxyJump.trim() || undefined,
      agentForward: draft.agentForward,
      keepalive: draft.keepalive === "" ? 30 : Number(draft.keepalive),
      tunnels: draft.tunnels.map(toTunnel),
    };
  };

  const build = (): Connection | null => {
    if (Number(draft.keepalive) > 0xffffffff) {
      onNotify(tr("Keepalive 需要是 0 到 4294967295 之间的秒数"), "warn");
      setAdvanced(true);
      return null;
    }
    const problem = draft.tunnels.map(tunnelProblem).find(Boolean);
    if (problem) {
      onNotify(problem, "warn");
      setAdvanced(true);
      return null;
    }
    const next = collect();
    if (!next) {
      onNotify(
        !draft.host.trim() || !draft.username.trim()
          ? tr("请填写主机和用户名")
          : tr("端口需要是 1 到 65535 之间的数字"),
        "warn"
      );
      return null;
    }
    return next;
  };

  const patchTunnel = (index: number, value: Partial<TunnelDraft>) => {
    setTestState("");
    setDraft((current) => ({
      ...current,
      tunnels: current.tunnels.map((item, position) =>
        position === index ? { ...item, ...value } : item
      ),
    }));
  };

  const addTunnel = () => {
    setAdvanced(true);
    setDraft((current) => ({ ...current, tunnels: [...current.tunnels, newTunnel()] }));
  };

  const removeTunnel = (index: number) => {
    setDraft((current) => ({
      ...current,
      tunnels: current.tunnels.filter((_, position) => position !== index),
    }));
  };

  // 干跑跳板链：展示真正的拨号顺序，并提前点出还缺凭据的跳板机。
  useEffect(() => {
    if (!hasNativeHost || !draft.proxyJump.trim()) {
      setPlan(null);
      return;
    }
    const next = collect();
    if (!next) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void invoke<JumpPlan>("probe_jump_chain", { connection: next })
        .then((result) => {
          if (!cancelled) setPlan(result);
        })
        .catch(() => {
          if (!cancelled) setPlan(null);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [draft.proxyJump, draft.name, draft.host, draft.port, draft.username, draft.auth, draft.keyName, connection]);

  const save = async (connectAfter: boolean) => {
    const next = build();
    if (!next || saving) return;
    const secret = draft.auth === "agent" ? undefined : draft.password ?? (accountChanged ? "" : undefined);
    setSaving(true);
    try {
      if (connectAfter) await onSaveAndConnect(next, secret);
      else await onSave(next, secret);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async (next: Connection, secret: string | null) => {
    setTesting(true);
    setTestState("");
    try {
      if (next.proxyJump) {
        setDiagnosis({ state: "route" });
        const route = await invoke<JumpPlan>("probe_jump_chain", { connection: next });
        setPlan(route);
        if (route.error) {
          setDiagnosis({ state: "routeError" });
          setTestState("bad");
          onNotify(route.error, "warn");
          return;
        }
      }
      setDiagnosis({ state: "connecting" });
      const result = await invoke<ProbeResult>("test_connection", { connection: next, secret });
      if (result.secretKind) {
        if (secret && !next.proxyJump) {
          // After a rejected login the server may ask for the same secret again.
          setDiagnosis({ state: "auth" });
          setTestState("bad");
          onNotify(tr("身份验证失败，请检查用户名和凭据。"), "error");
          return;
        }
        setDiagnosis({ state: "credentials" });
        onNotify(result.error ?? tr("需要输入密码或私钥口令"), "warn");
        return;
      }
      if (!result.ok) {
        const message = result.error ?? tr("未知错误");
        setDiagnosis({ state: classifyProbeFailure(result.errorDetail ?? message) });
        logError({ code: "ssh", message, detail: result.errorDetail ?? message });
        setTestState("bad");
        onNotify(tr("连接测试失败：{0}", message), "error");
        return;
      }
      setDiagnosis({ state: "ok", latency: result.latency });
      setTestState("ok");
      onNotify(
        tr("连接成功 · {0} ms{1}", result.latency ?? 0, result.hops ? tr(" · 经 {0} 级跳板", result.hops) : ""),
        "success"
      );
    } catch (error) {
      const info = describeError(error);
      if ((info.code === "hostKeyUnknown" || info.code === "hostKeyChanged") &&
          info.host && typeof info.port === "number" && info.actual) {
        setDiagnosis({ state: "trust" });
        setTestHostKey({
          alert: {
            host: info.host,
            port: info.port,
            expected: typeof info.expected === "string" ? info.expected : undefined,
            actual: info.actual,
            name: info.host === next.host && info.port === next.port ? next.name : tr("跳板机 {0}", info.host),
          },
          connection: next,
          secret,
        });
        return;
      }
      setDiagnosis({ state: classifyProbeFailure(info.detail) });
      logError(info);
      setTestState("bad");
      onNotify(tr("连接测试失败：{0}", info.message), "error");
    } finally {
      setTesting(false);
    }
  };

  const test = () => {
    const next = build();
    if (!next) return;
    if (!hasNativeHost) {
      onNotify(tr("请在桌面版 Farink 中测试连接"), "warn");
      return;
    }
    void runTest(next, draft.auth === "agent" ? null : displayedPassword || null);
  };

  const trustAndTest = async () => {
    if (!testHostKey) return;
    const { alert, connection, secret } = testHostKey;
    try {
      await invoke("trust_host_key", { host: alert.host, port: alert.port, fingerprint: alert.actual });
    } catch (error) {
      const info = describeError(error);
      logError(info);
      onNotify(tr("记录主机密钥失败：{0}", info.message), "error");
      return;
    }
    setTestHostKey(null);
    await runTest(connection, secret);
  };

  return (
    <>
    <div className="overlay" inert={!!testHostKey}>
      <section className="modal connection-editor-modal" role="dialog" aria-modal="true" aria-label={tr("连接配置")}>
        <header className="modal-head">
          <h2>{connection ? tr("编辑连接") : tr("新建连接")}</h2>
          {connection && (
            <button
              className="icon-btn modal-delete"
              type="button"
              aria-label={tr("删除连接")}
              disabled={saving}
              onClick={() => setConfirmDelete((value) => !value)}
            >
              <Icon name="trash" size={15} />
            </button>
          )}
          <button className="icon-btn" type="button" aria-label={tr("关闭")} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="modal-body" inert={testing}>
          {confirmDelete && connection && (
            <div className="settings-inline-actions">
              <div>{tr("移除「")}{connection.name}{tr("」？将删除无依赖的 Farink 托管配置。外部连接和仍被引用的跳板机只会隐藏，可从首页恢复。除跳板机外，相关已记住的凭据将清除。")}{transfers > 0 && <>{tr("将中断")} {transfers} {tr("个传输任务，合并覆盖目录和压缩任务需要重新开始。")}</>}{!!unsavedFiles?.length && <>{tr("移除将放弃草稿。")}<UnsavedFiles paths={unsavedFiles} /></>}</div>
              <button className="btn ghost small" type="button" onClick={() => setConfirmDelete(false)}>{tr("取消")}</button>
              <button className="btn danger small" type="button" disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  try { await onDelete(connection); } finally { setSaving(false); }
                }}>{tr("移除连接")}</button>
            </div>
          )}
          {connection?.sshConfigIssue && (
            <p className="form-note">{tr("当前配置使用了 Farink 尚不支持的选项：")}{connection.sshConfigIssue}{tr("。")}</p>
          )}
          <label className="field">
            <span className="field-label">{tr("名称")}</span>
            <input
              className="input"
              value={draft.name}
              placeholder={draft.host.trim() || tr("留空时使用主机地址")}
              onChange={(event) => patch("name", event.target.value)}
              autoFocus={!!connection}
            />
          </label>

          <div className="form-row">
            <label className="field">
              <span className="field-label">{tr("主机")}</span>
              <input
                className="input mono"
                value={draft.host}
                placeholder="192.168.1.10"
                aria-describedby="ssh-paste-hint"
                autoFocus={!connection}
                onPaste={pasteAddress}
                onChange={(event) => patch("host", event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">{tr("端口")}</span>
              <input
                className="input mono"
                value={draft.port}
                inputMode="numeric"
                placeholder="22"
                onChange={(event) => patch("port", event.target.value.replace(/[^0-9]/g, ""))}
              />
            </label>
          </div>
          <p className="form-note" id="ssh-paste-hint" aria-live="polite">
            {pastedAddress || tr("主机栏可粘贴 ssh 命令或 ssh:// 地址。")}
          </p>

          <div className="form-row equal">
            <label className="field">
              <span className="field-label">{tr("用户名")}</span>
              <input
                className="input mono"
                value={draft.username}
                placeholder="root"
                onChange={(event) => patch("username", event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">{tr("分组")}</span>
              <input
                className="input"
                value={draft.group}
                placeholder={tr("默认")}
                list="farink-groups"
                onChange={(event) => patch("group", event.target.value)}
              />
              <datalist id="farink-groups">
                {groups.map((group) => (
                  <option key={group} value={group} />
                ))}
              </datalist>
            </label>
            <label className="field">
              <span className="field-label">{tr("环境色标")}</span>
              <div className="segmented env-picker">
                {ENVIRONMENTS.map((item) => (
                  <button
                    key={item.id || "none"}
                    type="button"
                    aria-pressed={draft.color === item.id}
                    className={draft.color === item.id ? "is-active" : ""}
                    onClick={() => patch("color", item.id)}
                  >
                    {item.id && <i className={`env-dot ${item.id}`} />}
                    {item.label}
                  </button>
                ))}
              </div>
            </label>
          </div>

          <div className="field">
            <span className="field-label">{tr("认证方式")}</span>
            <div className="segmented" role="tablist">
              {authOptions.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  role="tab"
                  aria-selected={draft.auth === option.key}
                  className={draft.auth === option.key ? "is-active" : ""}
                  onClick={() => patch("auth", option.key)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          {draft.auth === "password" && (
            <label className="field">
              <span className="field-label">{tr("密码")}</span>
              <span className="input-affix">
                <input
                  className="input"
                  type={showSecret ? "text" : "password"}
                  value={displayedPassword}
                  placeholder="••••••••"
                  onChange={(event) => patch("password", event.target.value)}
                />
                <button
                  className="input-eye"
                  type="button"
                  tabIndex={-1}
                  aria-label={showSecret ? tr("隐藏密码") : tr("显示密码")}
                  onClick={() => setShowSecret((value) => !value)}
                >
                  <Icon name={showSecret ? "eyeOff" : "eye"} size={14} />
                </button>
              </span>
              <span className="form-note">
                <Icon name="lock" size={12} />
                {tr("保存后写入系统凭据管理器，不会存进配置文件。")}
              </span>
            </label>
          )}

          {(draft.auth === "privateKey" || draft.auth === "auto") && (
            <>
              <label className="field">
                <span className="field-label">{tr("私钥路径")}</span>
                <input
                  className="input mono"
                  value={draft.keyName}
                  placeholder="~/.ssh/id_ed25519"
                  onChange={(event) => patch("keyName", event.target.value)}
                />
              </label>
              {isHarmony && (
                <button className="btn ghost small" type="button" onClick={async () => {
                  try {
                    const name = await invoke<string | null>("import_private_key");
                    if (name) patch("keyName", name);
                  } catch (error) {
                    onNotify(tr("导入私钥失败：{0}", describeError(error).message), "error");
                  }
                }}>{tr("选择私钥文件")}</button>
              )}
              <label className="field">
                <span className="field-label">{draft.auth === "auto" ? tr("密码或私钥口令（可选）") : tr("私钥口令（可选）")}</span>
                <span className="input-affix">
                  <input
                    className="input"
                    type={showSecret ? "text" : "password"}
                    value={displayedPassword}
                    placeholder={tr("私钥没有口令时留空")}
                    onChange={(event) => patch("password", event.target.value)}
                  />
                  <button
                    className="input-eye"
                    type="button"
                    tabIndex={-1}
                    aria-label={showSecret ? tr("隐藏口令") : tr("显示口令")}
                    onClick={() => setShowSecret((value) => !value)}
                  >
                    <Icon name={showSecret ? "eyeOff" : "eye"} size={14} />
                  </button>
                </span>
              </label>
            </>
          )}

          {draft.auth === "agent" && (
            <p className="form-note">
              <Icon name="shield" size={12} />
              {tr("使用 ssh-agent 中已加载的 SSH 密钥登录。")}
            </p>
          )}

          <label className="field">
            <span className="field-label">{tr("备注与标签")}</span>
            <input className="input" placeholder={tr("例如 #生产 #数据库，请勿填写密码")} maxLength={256}
              value={draft.note} onChange={(event) => patch("note", event.target.value)} />
          </label>
          {template && <p className="form-note">{tr("副本使用新的连接标识，不复制密码。转发自动启动和 Agent 转发默认关闭。")}</p>}

          <button
            className={`advanced-toggle ${advanced ? "is-open" : ""}`}
            type="button"
            onClick={() => setAdvanced((value) => !value)}
          >
            <Icon name="chevronRight" size={12} />
            {tr("高级选项")}
          </button>

          {advanced && (
            <div className="advanced-box">
              <label className="field">
                <span className="field-label">{tr("命令行连接名")}</span>
                <input
                  className="input mono"
                  value={draft.sshAlias}
                  readOnly={!!connection?.sshAlias}
                  placeholder={tr("自动生成（可选）")}
                  aria-describedby="ssh-alias-hint"
                  onChange={(event) => patch("sshAlias", event.target.value)}
                />
                <small id="ssh-alias-hint" className="form-note">
                  {isHarmony
                    ? tr("用于跳板机引用，留空时自动生成。")
                    : connection?.sshAlias
                    ? <>{tr("在命令行运行")} <code>ssh {connection.sshAlias}</code> {tr("即可连接。")}</>
                    : tr("留空时自动生成，用于命令行里的 ssh 连接。")}
                </small>
              </label>
              <div className="field">
                <span className="field-label">{tr("跳板机")}</span>
                <input
                  className="input mono"
                  value={draft.proxyJump}
                  placeholder={tr("user@jump-host:22，多级用逗号分隔")}
                  onChange={(event) => patch("proxyJump", event.target.value)}
                />
                {peers.length > 0 && (
                  <div className="chip-row">
                    {peers.map((peer) => {
                      const alias = peer.sshAlias ?? peer.name;
                      const on = jumpTokens(draft.proxyJump).includes(alias);
                      return (
                        <button
                          key={peer.id}
                          type="button"
                          className={`chip ${on ? "is-on" : ""}`}
                          onClick={() => patch("proxyJump", toggleJump(draft.proxyJump, alias))}
                        >
                          {peer.name}
                        </button>
                      );
                    })}
                  </div>
                )}
                {plan?.error && <p className="chain-error">{plan.error}</p>}
                {plan && !plan.error && plan.hops.length > 0 && (
                  <div className="jump-chain">
                    {plan.hops.map((hop, index) => (
                      <span
                        key={`${hop.address}-${index}`}
                        className={`chain-hop ${hop.ready ? "" : "is-warn"}`}
                        title={hop.ready ? hop.address : tr("{0} · 尚未保存凭据", hop.address)}
                      >
                        <i>{index + 1}</i>
                        {hop.name}
                      </span>
                    ))}
                    <span className="chain-target">{draft.name.trim() || tr("目标")}</span>
                  </div>
                )}
              </div>
              <label className="field">
                <span className="field-label">{tr("Keepalive（秒）")}</span>
                <input
                  className="input mono"
                  value={draft.keepalive}
                  inputMode="numeric"
                  onChange={(event) => patch("keepalive", event.target.value.replace(/[^0-9]/g, ""))}
                />
              </label>

              <div className="field">
                <span className="field-label">{tr("Agent 转发")}</span>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.agentForward}
                      onChange={(event) => patch("agentForward", event.target.checked)}
                  />
                  {tr("允许远端使用本机身份（-A）")}
                </label>
                <p className="form-note">
                  <Icon name="shield" size={12} />
                  {tr("远端程序可用本连接的私钥和 ssh-agent 里的密钥登录其它主机，只能签名，不能增删。")}
                </p>
              </div>

              <div className="field">
                <span className="field-label">{tr("端口转发")}</span>
                {draft.tunnels.length > 0 && (
                  <div className="tun-list">
                    {draft.tunnels.map((item, index) => (
                      <TunnelRow
                        key={item.id}
                        item={item}
                        onChange={(value) => patchTunnel(index, value)}
                        onRemove={() => removeTunnel(index)}
                      />
                    ))}
                  </div>
                )}
                <button className="btn ghost small tun-add" type="button" onClick={addTunnel}>
                  <Icon name="plus" size={13} />
                  {tr("添加转发")}
                </button>
              </div>
            </div>
          )}
        </div>

        {report && <div className="session-diagnostics">
          <span role="status">{report}</span>
          {!testing && <button className="btn small" type="button" onClick={async () => {
            try {
              await writeText("Farink · SSH\n" + report);
              onNotify(tr("已复制脱敏诊断结果"), "success");
            } catch { onNotify(tr("复制失败"), "error"); }
          }}><Icon name="copy" size={12} />{tr("复制脱敏结果")}</button>}
        </div>}
        <footer className="modal-foot">
          <button
            className={`btn ghost small ${
              testState === "ok" ? "is-ok" : testState === "bad" ? "is-bad" : ""
            }`}
            type="button"
            onClick={test}
            disabled={testing || saving}
          >
            {testing ? tr("测试中…") : tr("测试连接")}
          </button>
          <span className="spacer" />
          <button className="btn ghost small" type="button" onClick={onClose}>
            {tr("取消")}
          </button>
          <button className="btn small" type="button" disabled={saving || testing} onClick={() => void save(false)}>
            {tr("保存")}
          </button>
          <button className="btn primary small" type="button" disabled={saving || testing} onClick={() => void save(true)}>
            {tr("保存并连接")}
          </button>
        </footer>
      </section>
    </div>
    {testHostKey && (
      <HostKeyDialog
        alert={testHostKey.alert}
        onCancel={() => setTestHostKey(null)}
        onTrust={trustAndTest}
        trustLabel={tr("信任并测试")}
      />
    )}
    </>
  );
}

interface TunnelRowProps {
  item: TunnelDraft;
  onChange: (value: Partial<TunnelDraft>) => void;
  onRemove: () => void;
}

const digits = (value: string) => value.replace(/[^0-9]/g, "");

function TunnelRow({ item, onChange, onRemove }: TunnelRowProps) {
  const isRemote = item.kind === "remote";
  const isSocks = item.kind === "socks";
  const listId = `farink-listen-${item.id}`;

  return (
    <div className="tun-item">
      <div className="field">
        <span className="field-label">{tr("转发类型")}</span>
        <div className="segmented" role="tablist">
          {TUNNEL_KINDS.map((kind) => (
            <button
              key={kind.id}
              type="button"
              role="tab"
              title={kind.hint}
              aria-selected={item.kind === kind.id}
              className={item.kind === kind.id ? "is-active" : ""}
              onClick={() => onChange({ kind: kind.id })}
            >
              {kind.flag} {kind.label}
            </button>
          ))}
        </div>
      </div>

      <label className="field">
        <span className="field-label">{tr("名称")}</span>
        <input
          className="input"
          value={item.name}
          placeholder={tr("可选，例如「公司内网数据库」")}
          onChange={(event) => onChange({ name: event.target.value })}
        />
      </label>

      <div className="tun-grid">
        <label className="field">
          <span className="field-label">{isRemote ? tr("服务器监听地址") : tr("本机监听地址")}</span>
          <input
            className="input mono"
            value={item.listenHost}
            list={listId}
            placeholder={isRemote ? tr("localhost 或 *") : tr("127.0.0.1 或 0.0.0.0")}
            onChange={(event) => onChange({ listenHost: event.target.value })}
          />
          <datalist id={listId}>
            {isRemote ? (
              <>
                <option value="localhost" />
                <option value="*" />
              </>
            ) : (
              <>
                <option value="127.0.0.1" />
                <option value="0.0.0.0" />
              </>
            )}
          </datalist>
        </label>
        <label className="field">
          <span className="field-label">{isRemote ? tr("服务器端口") : tr("本机端口")}</span>
          <input
            className="input mono"
            inputMode="numeric"
            value={item.listenPort}
            placeholder={isRemote ? tr("0 自动选择") : "8080"}
            onChange={(event) => onChange({ listenPort: digits(event.target.value) })}
          />
        </label>

        {!isSocks && (
          <>
            <label className="field">
              <span className="field-label">{isRemote ? tr("本机目标地址") : tr("远程目标地址")}</span>
              <input
                className="input mono"
                value={item.destHost}
                placeholder={isRemote ? "127.0.0.1" : tr("127.0.0.1 或内网主机")}
                onChange={(event) => onChange({ destHost: event.target.value })}
              />
            </label>
            <label className="field">
              <span className="field-label">{tr("目标端口")}</span>
              <input
                className="input mono"
                inputMode="numeric"
                value={item.destPort}
                placeholder="3306"
                onChange={(event) => onChange({ destPort: digits(event.target.value) })}
              />
            </label>
          </>
        )}
      </div>

      <div className="tun-foot">
        <label className="tun-auto">
          <input
            type="checkbox"
            checked={item.autoStart}
            onChange={(event) => onChange({ autoStart: event.target.checked })}
          />
          {tr("连接时自动启动")}
        </label>
        <span className="tun-spec mono">{draftSpec(item)}</span>
        <button
          className="icon-btn tun-remove"
          type="button"
          aria-label={tr("删除这条转发")}
          onClick={onRemove}
        >
          <Icon name="trash" size={14} />
        </button>
      </div>
    </div>
  );
}
