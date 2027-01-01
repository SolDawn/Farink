import { tr } from "./i18n.ts";
import type { Channel } from "./platform";

export type AuthMethod = "auto" | "password" | "privateKey" | "agent";

export type ToastLevel = "info" | "success" | "warn" | "error";

export type ConnectionStatus = "online" | "idle" | "offline";

export interface Connection {
  id: string;
  sshAlias?: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  keyName?: string;
  identityFiles?: string[];
  sshPasswordAllowed?: boolean;
  sshAgentAllowed?: boolean;
  sshDefaultKeys?: boolean;
  sshConfigIssue?: string;
  group: string;
  /** 环境色标：green / blue / amber / red，空为无。 */
  color: string;
  favorite: boolean;
  status: ConnectionStatus;
  lastUsed: string;
  note?: string;
  proxyJump?: string;
  keepalive: number;
  system?: SystemInfo;
  tunnels: Tunnel[];
  /** `-A`：把 Farink 能签名的身份借给远端程序用。 */
  agentForward: boolean;
}

export interface SshMigrationEntry {
  id: string;
  name: string;
  alias: string;
  conflict?: string | null;
}

/** `-L` 本地、`-R` 远程、`-D` SOCKS5 代理。 */
export type TunnelKind = "local" | "remote" | "socks";

export interface Tunnel {
  id: string;
  name: string;
  kind: TunnelKind;
  /** `127.0.0.1` 只允许本机，`0.0.0.0` / `*` 允许局域网或服务器所有网卡。 */
  listenHost: string;
  listenPort: number;
  /** SOCKS 留空：目标地址由每个请求自己给出。 */
  destHost: string;
  destPort: number;
  /** 建立连接时自动启动。 */
  autoStart: boolean;
}

export interface TunnelStatus {
  id: string;
  definition: Tunnel;
  state: "stopped" | "running" | "error";
  bound?: string;
  active: number;
  served: number;
  failed: number;
  bytesUp: number;
  bytesDown: number;
  error?: string;
}

export const TUNNEL_KINDS: { id: TunnelKind; label: string; flag: string; hint: string }[] = [
  {
    id: "local",
    get label() { return tr("本地转发"); },
    flag: "-L",
    get hint() { return tr("本机端口 → 经 SSH 访问的远程地址"); },
  },
  {
    id: "remote",
    get label() { return tr("远程转发"); },
    flag: "-R",
    get hint() { return tr("服务器端口 → 经 SSH 访问的本机地址"); },
  },
  { id: "socks", get label() { return tr("SOCKS 代理"); }, flag: "-D", get hint() { return tr("本机 SOCKS5，地址由请求决定"); } },
];

export function sameTunnelEndpoints(a: Tunnel, b: Tunnel) {
  return a.kind === b.kind && a.listenHost === b.listenHost && a.listenPort === b.listenPort &&
    (a.kind === "socks" || (a.destHost === b.destHost && a.destPort === b.destPort));
}

/** `ssh` 命令行里等价的写法，用于编辑器与隧道面板的回显。 */
export function tunnelSpec(tunnel: Tunnel): string {
  // 空地址对本地转发与 SOCKS 表示 127.0.0.1，只有远程转发才落到所有网卡。
  const fallback = tunnel.kind === "remote" ? "*" : "127.0.0.1";
  const listen = `${tunnel.listenHost || fallback}:${tunnel.listenPort}`;
  if (tunnel.kind === "socks") return `-D ${listen}`;
  return `${tunnel.kind === "local" ? "-L" : "-R"} ${listen}:${tunnel.destHost}:${tunnel.destPort}`;
}

/**
 * Live state of `-A` on one connection, read from the transport that already
 * carries it.
 */
export interface AgentStatus {
  /** `pending` 协商中、`on` 已开启、`refused` 被服务器拒绝。 */
  state: "pending" | "on" | "refused";
  /** Farink 存有私钥、可以直接签名的身份数。 */
  identities: number;
  /** 本机 ssh-agent 是否也通过这条通道提供密钥。 */
  localAgent: boolean;
  /** 已经交给远端的签名次数。 */
  signed: number;
  error?: string;
}

/** 本机 `~/.ssh` 里的一对密钥，按公钥描述。 */
export type KeyKind = "ed25519" | "ecdsaP384" | "rsa3072";

export interface KeyInfo {
  /** 文件主干名，也就是连接里「私钥」填的那个名字。 */
  name: string;
  /** 线上算法名，如 `ssh-ed25519`。 */
  algorithm: string;
  comment: string;
  fingerprint: string;
  /** 需要写进服务器 `authorized_keys` 的那一行。 */
  publicKey: string;
  path: string;
  /** 私钥文件本身是否带口令。 */
  protected: boolean;
}

/**
 * 可生成的密钥类型，`file` 沿用 OpenSSH 的默认文件名，连接编辑器的私钥字段
 * 直接填这个名字即可。
 */
/** 连接卡片与工作区标题上的环境色标。 */
export const ENVIRONMENTS: { id: string; label: string }[] = [
  { id: "", get label() { return tr("无"); } },
  { id: "green", get label() { return tr("开发"); } },
  { id: "blue", get label() { return tr("测试"); } },
  { id: "amber", get label() { return tr("预发"); } },
  { id: "red", get label() { return tr("生产"); } },
];

export const KEY_KINDS: { id: KeyKind; label: string; file: string; hint: string }[] = [
  { id: "ed25519", label: "Ed25519", file: "id_ed25519", get hint() { return tr("最短最快，日常首选"); } },
  { id: "ecdsaP384", label: "ECDSA P-384", file: "id_ecdsa", get hint() { return tr("老客户端的折中选择"); } },
  { id: "rsa3072", label: "RSA 3072", file: "id_rsa", get hint() { return tr("只认 RSA 的旧设备"); } },
];

/** 远程搜索命中的一条结果。 */
export interface SearchHit {
  path: string;
  kind: "dir" | "file";
}

export interface SystemInfo {
  os: string;
  kernel: string;
  arch: string;
  hostname: string;
}

export interface FsEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "link" | "special";
  size: number;
  modified: number | null;
}

export interface DirListing {
  path: string;
  parent: string | null;
  entries: FsEntry[];
}

export interface RemoteProperties {
  kind: "dir" | "file" | "link";
  size: number;
  files: number;
  dirs: number;
  permissions: string | null;
  owner: string | null;
  group: string | null;
  modified: number | null;
  accessed: number | null;
  linkTarget: string | null;
}

export interface LocalRoot {
  name: string;
  path: string;
  kind: string;
}

export interface TransferProgress {
  transferred: number;
  total: number;
  bytesPerSecond: number;
  directory?: { scanned: number; completed: number; scanning: boolean };
  done: boolean;
}

export interface CompressedArchive {
  path: string;
  name: string;
  size: number;
}

export interface FileContent {
  path: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  lossy: boolean;
  text: string;
}

export interface ProbeResult {
  ok: boolean;
  secretKind?: string;
  latency?: number;
  /** 跳板级数，仅在经由跳板机时返回。 */
  hops?: number;
  error?: string;
  errorDetail?: string;
}

/** One hop of a resolved jump chain, in dial order. */
export interface JumpHop {
  name: string;
  address: string;
  saved: boolean;
  ready: boolean;
}

export interface JumpPlan {
  hops: JumpHop[];
  error?: string;
}

export interface DiskInfo {
  mount: string;
  used: string;
  total: string;
  percent: number;
}

export interface GpuInfo {
  name: string;
  percent: number;
  vramUsed: number;
  vramTotal: number;
  temp: number;
}

/* ── Backend session / monitor payloads ─────────────────────────────────── */

export interface SessionEvent {
  type: "data" | "closed" | "error";
  data?: string;
  message?: string;
  /** 连接丢失（而非正常退出）时为真，自动重连只看这个标记。 */
  dropped?: boolean;
}

export interface SessionInfo {
  id: string;
  transportId: string;
  connectionId: string;
  title: string;
  startedAt: number;
}

export interface WorkspaceLink {
  id: string;
  latencyMs: number | null;
  latencyHistory: number[];
}

export interface OpenSessionResponse {
  status: "ok" | "secretRequired";
  session?: SessionInfo;
  kind?: string;
  /** 需要凭据的跳板机连接 id；缺省表示目标主机本身。 */
  target?: string;
  address?: string;
}

export interface MonitorGpu {
  index: number;
  name: string;
  util: number;
  vramUsed: number | null;
  vramTotal: number;
  temp: number;
  /** 只有开启 GPU 扩展并受 nvidia-smi 支持时才有。 */
  power?: number;
  fan?: number;
  memTemp?: number;
  enc?: number;
  dec?: number;
}

export interface MonitorGpuProcess {
  gpuIndex: number;
  gpuName: string;
  pid: number;
  user: string;
  command: string;
  usedMemory: number | null;
}

export interface MonitorDisk {
  mount: string;
  used: number;
  total: number;
  percent: number;
}

export interface MonitorMemoryDetail {
  used: number;
  cached: number;
  buffers: number;
  available: number;
  total: number;
}

export interface MonitorSwap {
  used: number;
  total: number;
}

export interface MonitorDiskIo {
  device: string;
  readKbps: number;
  writeKbps: number;
  util: number;
}

export interface MonitorProcess {
  pid: number;
  user: string;
  cpu: number;
  mem: number;
  command: string;
}

export interface MonitorConnections {
  established: number;
  timeWait: number;
  listen: number;
  total: number;
}

export interface MonitorTcpErrors {
  retrans: number;
  inErrs: number;
  outRsts: number;
}

export interface MonitorPressure {
  some: number;
  full?: number;
}

export interface MonitorPressures {
  cpu: MonitorPressure;
  memory: MonitorPressure;
  io: MonitorPressure;
}

export interface MonitorInterface {
  name: string;
  downKbps: number;
  upKbps: number;
}

export interface MonitorInode {
  mount: string;
  used: number;
  total: number;
  percent: number;
}

export interface MonitorThermalZone {
  name: string;
  temp: number;
}

export interface MonitorNpu {
  hbm?: boolean;
  id: string;
  name: string;
  health: string;
  util: number | null;
  memoryUsed: number | null;
  memoryTotal: number | null;
  temp: number | null;
  power: number | null;
}

export interface MonitorSnapshot {
  cpu: number;
  cpuTemp: number | null;
  cores: number[];
  memory: number;
  memoryUsed: number;
  memoryTotal: number;
  netDown: number;
  netUp: number;
  load: [number, number, number];
  gpus: MonitorGpu[];
  npus?: MonitorNpu[];
  disks: MonitorDisk[];
  // 以下只有开启对应指标时才会下发。
  memoryDetail?: MonitorMemoryDetail;
  swap?: MonitorSwap;
  diskIo: MonitorDiskIo[];
  processes: MonitorProcess[];
  connections?: MonitorConnections;
  tcpErrors?: MonitorTcpErrors;
  pressures?: MonitorPressures;
  interfaces: MonitorInterface[];
  inodes: MonitorInode[];
  iowait?: number;
  hotZones: MonitorThermalZone[];
}

export interface PreparedSession {
  connectionId: string;
  sessionId: string;
  transportId: string;
  /** Terminal output received before the xterm view attached. */
  output: string[];
  eventChannel: Channel<SessionEvent>;
  attached: boolean;
  closed: boolean;
}
