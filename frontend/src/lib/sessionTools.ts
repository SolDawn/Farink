import { tr } from "./i18n.ts";

// Opt-in templates only. Keep ordinary snippets (e.g. docker's Go templates) verbatim.
// Placeholders must be entire arguments of one simple command, never shell code.
const parameter = /^\{\{([\p{L}_][\p{L}\p{N}_-]{0,31})\}\}$/u;
export function parameters(command: string): string[] {
  if (/[\x00-\x1f\x7f-\x9f'"\\`$<>;&|()#!]/.test(command)) return [];
  const names = new Set<string>();
  const tokens = command.trim().split(/ +/);
  if (!/^[\w./+-]+$/.test(tokens[0])) return [];
  for (const token of tokens.slice(1)) {
    const name = parameter.exec(token)?.[1];
    if (name) names.add(name);
    else if (/[{}]/.test(token)) return [];
  }
  return names.size <= 12 ? [...names] : [];
}

export function renderTemplate(command: string, values: ReadonlyMap<string, string>): string | null {
  const names = parameters(command);
  if (!names.length || names.some((name) => {
    const value = values.get(name);
    return !value || value.length > 1024 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value);
  })) return null;
  return command.replace(/\{\{([^{}]+)\}\}/g, (_, key: string) =>
    "'" + values.get(key)!.replaceAll("'", "'\\''") + "'");
}

export type Diagnosis = "route" | "routeError" | "connecting" | "credentials" | "trust" | "network" | "timeout" | "auth" | "unknown" | "ok";
export function classifyProbeFailure(detail: string): Diagnosis {
  if (/timeout|timed out|超时/i.test(detail)) return "timeout";
  if (/authentication|permission denied|passphrase|密码|认证|口令|密钥文件/i.test(detail)) return "auth";
  if (/refused|unreachable|resolve|lookup|dns|no route|地址解析|网络|拒绝连接|无法连接|连接被拒绝/i.test(detail)) return "network";
  return "unknown";
}

// Explicit allowlist: a report never includes raw errors, endpoint data or server output.
export function diagnosticReport(state: Diagnosis, jumps: boolean, latency?: number, checked = true): string {
  const route = jumps ? tr("跳板连接") : tr("直连");
  const result = {
    routeError: tr("跳板配置有误，请检查跳板顺序与别名。"),
    route: tr("正在检查跳板配置…"),
    connecting: tr("正在建立 SSH 连接并验证身份…"),
    credentials: tr("缺少凭据，请填写密码或私钥口令。"),
    trust: tr("请先通过可信渠道核对主机指纹。"),
    network: tr("主机不可达，请检查地址、端口和网络。"),
    timeout: tr("连接超时，请检查网络和防火墙。"),
    auth: tr("身份验证失败，请检查用户名和凭据。"),
    unknown: tr("连接失败，请检查 SSH 服务及跳板配置。"),
    ok: tr("SSH 认证成功"),
  }[state];
  const duration = state === "ok" && Number.isFinite(latency) ? ` · ${latency} ms` : "";
  return (checked ? tr("配置已检查") + " → " : "") + route + " → " + result + duration;
}

// Keep at most the last 1 Mi UTF-16 code units, even if a PTY emits many tiny packets.
// Strip escape strings incrementally so split OSC (including clipboard writes) stays out.
export class TerminalLog {
  private chunks: string[] = [];
  private size = 0;
  private mode: "text" | "escape" | "csi" | "string" | "end" = "text";
  private cr = false;
  truncated = false;
  private readonly limit: number;

  constructor(limit = 1024 * 1024) {
    this.limit = Math.max(1, limit);
  }

  append(data: string) {
    let out = "";
    for (const char of data) {
      if (this.mode === "string" || this.mode === "end") {
        if (char === "\x07" || char === "\x9c" || (this.mode === "end" && char === "\\")) this.mode = "text";
        else this.mode = char === "\x1b" ? "end" : "string";
        continue;
      }
      if (char === "\x1b") { this.mode = "escape"; continue; }
      if (this.mode === "escape") {
        if (char === "[") this.mode = "csi";
        else if ("]PX^_".includes(char)) this.mode = "string";
        else if (char >= "0") this.mode = "text";
        continue;
      }
      if (this.mode === "csi") {
        if (char >= "@" && char <= "~") this.mode = "text";
        continue;
      }
      if (char === "\x9b") { this.mode = "csi"; continue; }
      if ("\x90\x98\x9d\x9e\x9f".includes(char)) { this.mode = "string"; continue; }
      if (char === "\r") out += "\n";
      else if (char === "\n" ? !this.cr : char === "\t" || (char >= " " && (char < "\x7f" || char > "\x9f"))) out += char;
      this.cr = char === "\r";
    }
    if (!out) return;
    const last = this.chunks.length - 1;
    if (last >= 0 && this.chunks[last].length < 4096) this.chunks[last] += out;
    else this.chunks.push(out);
    this.size += out.length;
    while (this.size > this.limit) {
      const excess = this.size - this.limit;
      if (this.chunks[0].length <= excess) this.size -= this.chunks.shift()!.length;
      else {
        this.chunks[0] = this.chunks[0].slice(excess);
        this.size -= excess;
      }
      this.truncated = true;
    }
  }

  text() {
    return this.chunks.join("").replace(/^[\uDC00-\uDFFF]/, "");
  }
}
