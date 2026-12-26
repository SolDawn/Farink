export interface SshAddress {
  host: string;
  username?: string;
  port?: number;
  hasOtherArguments?: boolean;
}

export function formatSshEndpoint(host: string, port: number) {
  const name = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${name}:${port}`;
}

const sshCommand = /^(?:ssh|ssh\.exe)\s+/i;
const sshUrl = /^ssh:\/\//i;
const otherOptionsWithValue = new Set("BbcdEeFIiJLMmOQRSWwD");
const otherFlags = /^-[46AaCfGgKkMNnqsTtVvXxYy]+$/;

function portNumber(port: string): number | undefined {
  if (!/^\d{1,5}$/.test(port)) return undefined;
  const number = Number(port);
  return number >= 1 && number <= 65535 ? number : undefined;
}

function validUsername(username: string) {
  return !!username && !/[\s\x00-\x1f\x7f:/?#|&;<>]/.test(username);
}

function validHost(host: string) {
  if (!host.includes(":")) return /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(host);
  if (!/^[0-9a-f:.]+(?:%[\w.-]+)?$/i.test(host)) return false;
  try {
    return !!new URL("ssh://[" + host.split("%", 1)[0] + "]").hostname;
  } catch {
    return false;
  }
}

function destination(value: string): SshAddress | null {
  const at = value.lastIndexOf("@");
  const username = at < 0 ? undefined : value.slice(0, at);
  if (username !== undefined && !validUsername(username)) return null;
  const endpoint = value.slice(at + 1);
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(endpoint);
  const withPort = /^([^:]+):(\d+)$/.exec(endpoint);
  const host = bracketed?.[1] ?? withPort?.[1] ?? endpoint;
  const rawPort = bracketed?.[2] ?? withPort?.[2];
  const port = rawPort === undefined ? undefined : portNumber(rawPort);
  if (!validHost(host) || (rawPort !== undefined && port === undefined)) return null;
  return { host, username, port };
}

function fromCommand(input: string): SshAddress | null {
  const words = [...input.matchAll(/"[^"]*"|'[^']*'|[^\s"']+/g)];
  const tokens: string[] = [];
  let offset = 0;
  for (const word of words) {
    if ((word.index === offset && offset !== 0) || input.slice(offset, word.index).trim()) return null;
    offset = word.index + word[0].length;
    tokens.push(word[0].replace(/^(["'])([\s\S]*)\1$/, "$2"));
  }
  if (input.slice(offset).trim()) return null;

  let target: SshAddress | null = null;
  let port: number | undefined;
  let username: string | undefined;
  let hasOtherArguments = false;
  let endOfOptions = false;
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (!endOfOptions && token === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && token.startsWith("-")) {
      const flag = token[1];
      if (flag === "p" || flag === "l" || flag === "o" || otherOptionsWithValue.has(flag)) {
        const value = token.slice(2) || tokens[++index];
        if (!value || value.startsWith("-")) return null;
        const option = flag === "o" ? /^(Port|User)\s*=\s*(.+)$/i.exec(value) : null;
        if (flag === "p" || option?.[1].toLowerCase() === "port") {
          port = portNumber(option?.[2] ?? value);
          if (port === undefined) return null;
        } else if (flag === "l" || option?.[1].toLowerCase() === "user") {
          username = option?.[2] ?? value;
          if (!validUsername(username)) return null;
        } else {
          hasOtherArguments = true;
        }
      } else if (otherFlags.test(token)) {
        hasOtherArguments = true;
      } else {
        return null;
      }
    } else if (!target) {
      target = destination(token);
      if (!target) return null;
    } else {
      hasOtherArguments = true;
      break;
    }
  }
  return target && {
    ...target,
    username: target.username ?? username,
    port: port ?? target.port,
    hasOtherArguments,
  };
}

/** Extracts connection fields from pasted text. It never evaluates the text. */
export function parseSshAddress(text: string): SshAddress | null {
  const input = text.trim();
  if (!input || /[\r\n\x00-\x1f\x7f|&;<>\x60$]/.test(input.replaceAll("\t", " "))) return null;
  if (sshCommand.test(input)) return fromCommand(input);
  if (sshUrl.test(input)) {
    try {
      const url = new URL(input);
      const username = url.username ? decodeURIComponent(url.username) : undefined;
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (url.password || url.search || url.hash || url.pathname && url.pathname !== "/" ||
          !validHost(host) || username !== undefined && !validUsername(username)) return null;
      const port = url.port ? portNumber(url.port) : undefined;
      return url.port && port === undefined ? null : { host, username, port };
    } catch {
      return null;
    }
  }
  return /[@:]/.test(input) ? destination(input) : null;
}

export function looksLikeSshAddress(text: string) {
  const input = text.trimStart();
  return sshCommand.test(input) || sshUrl.test(input) || input.includes("@") || input.includes(":") || input.startsWith("[");
}
