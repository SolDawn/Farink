/** Commands available for terminal completion. */

interface CompletionEntry {
  command: string;
  updatedAt: number;
  uses?:number;
  manual?: true;
}

const LEARNED_LIMIT = 300;
const SUGGEST_LIMIT = 6;
export const COMPLETION_COMMAND_LIMIT = 500;

/** Command heads whose accidental use can destroy data, hosts or services. */
const DANGEROUS = new Set([
  "rm",
  "rmdir",
  "shred",
  "wipefs",
  "mkfs",
  "fdisk",
  "parted",
  "mkswap",
  "swapoff",
  "swapon",
  "dd",
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "init",
  "telinit",
  "kill",
  "killall",
  "pkill",
  "xkill",
  "fuser",
  "chmod",
  "chown",
  "chattr",
  "setfacl",
  "iptables",
  "ip6tables",
  "nft",
  "ufw",
  "firewall-cmd",
  "cryptsetup",
  "lvremove",
  "vgremove",
  "pvremove",
  "zpool",
  "zfs",
  "btrfs",
  "mount",
  "umount",
  "rmmod",
  "modprobe",
  "insmod",
  "passwd",
  "userdel",
  "groupdel",
  "visudo",
  "systemctl",
  "service",
]);

/** Wrappers whose following token is the command that actually runs. */
const PRIVILEGE_WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "xargs",
  "nohup",
  "time",
  "watch",
  "nice",
  "ionice",
  "stdbuf",
  "timeout",
  "command",
  "builtin",
  "exec",
]);

const DANGEROUS_PATTERNS: RegExp[] = [
  /:\s*\(\s*\)\s*\{/, // fork bomb
  /(^|[\s;|&])>\s*\/dev\/(sd|hd|nvme|vd|disk|mmcblk)/,
  /(^|\s)dd\s+[^|;]*of=\/dev\//,
  /(^|\s)mkfs(\.\w+)?(\s|$)/,
  /(^|\s)rm\s+(-[a-z]*[rf][a-z]*\s+)+(\/|~|\$HOME|\*)(\s|$)/,
  /(^|\s)chmod\s+(-R\s+)?777\s+\/(\s|$)/,
  /(curl|wget)[^|;]*\|\s*(sudo\s+)?(ba|z|da|k)?sh(\s|$)/,
];

/** Common commands and subcommands available before a host has any history. */
const BUILTIN_COMMANDS = [
  "ls", "ls -la", "cd", "cd ..", "pwd", "clear", "cls", "mkdir", "touch", "cp", "mv", "cat",
  "head", "tail", "less", "more", "tree", "find", "fd", "grep", "rg", "awk", "sed", "cut",
  "sort", "uniq", "wc", "diff", "cmp", "file", "stat", "readlink", "ln", "dirname", "rename",
  "df", "df -h", "du", "du -sh", "free", "free -h", "ps", "ps aux", "top", "htop", "uptime",
  "uname", "uname -a", "hostname", "whoami", "id", "groups", "date", "history", "echo",
  "type", "which", "man", "help", "alias", "export", "env", "source", "dirs", "jobs", "fg", "bg",
  "sleep", "watch", "time", "true", "false", "exit", "logout", "reset", "tr", "paste", "tee", "xargs",
  "tar", "gzip", "gunzip", "zip", "unzip", "vim", "nvim", "nano", "code", "open", "tmux", "screen",
  "ssh", "scp", "sftp", "rsync", "curl", "wget", "ping", "ip", "ip addr", "ss", "netstat", "ifconfig",
  "dig", "nslookup", "traceroute", "lsof", "nc", "telnet", "jq", "journalctl", "journalctl -f", "crontab",
  "git", "git status", "git log", "git diff", "git branch", "git switch", "git fetch", "git pull",
  "git add", "git commit", "git push", "git clone", "git stash", "git remote -v",
  "docker", "docker ps", "docker images", "docker logs", "docker exec", "docker inspect",
  "docker compose", "docker compose ps", "docker compose logs", "docker compose logs -f",
  "docker compose up", "docker compose down", "docker compose restart", "docker compose build",
  "docker compose pull", "docker compose start", "docker compose stop", "docker compose run",
  "docker compose exec", "docker compose push", "docker-compose", "docker-compose up",
  "docker-compose down", "docker-compose ps", "docker-compose logs",
  "python", "python3", "pip", "pip3", "node", "npm", "pnpm", "yarn", "bun", "make", "cargo", "go",
  "npm run", "npm run dev", "npm run build", "npm test", "pnpm run", "pnpm dev", "yarn run", "bun run",
  "cargo build", "cargo run", "cargo test", "go run", "go build", "go test",
  "bash", "zsh", "sh", "apt", "apt-get", "dnf", "pacman", "brew", "kubectl", "kubectl get", "kubectl logs",
];

const credentialName = /(?:^|[_-])(?:password|passwd|passphrase|pass|token|secret|api[_-]?key|access[_-]?key|oauth2[_-]bearer)$|[_-]pwd$/i;
const variableReference = /^\$(?:[a-z_]\w*|\{[a-z_]\w*\})$/i;

function argumentValue(remainder: string) {
  const match = /^(?:"([^"]*)"|'([^']*)'|([^\s'",&;|)]+))/.exec(remainder);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function isLiteral(value: string) {
  return value.length > 0 && !variableReference.test(value);
}

/** Screen common explicit credentials without executing or expanding shell input. */
export function containsCommandCredential(command: string): boolean {
  // Covers environment assignments, long options, HTTP headers and JSON/form fields.
  for (const field of command.matchAll(/[a-z][\w-]*/gi)) {
    const name = field[0].replace(/([a-z])([A-Z])/g, "$1_$2");
    const authorization = /^(?:proxy[-_])?authorization$/i.test(name);
    if (!authorization && !credentialName.test(name)) continue;
    const tail = command.slice(field.index + field[0].length);
    const longOption = command.slice(Math.max(0, field.index - 2), field.index) === "--";
    const separator = /^["']?\s*[:=]\s*/.exec(tail) ?? (longOption && /^[ \t]+/.exec(tail));
    if (!separator) continue;
    let remainder = tail.slice(separator[0].length);
    if (authorization) {
      remainder = remainder.replace(/^(?:bearer|basic|token)\s+/i, "");
    }
    if (isLiteral(argumentValue(remainder))) return true;
  }

  for (const url of command.matchAll(/:\/\/[^\s/@:]*:([^\s/@'"]+)@/g)) {
    if (isLiteral(url[1])) return true;
  }

  // Short flags depend on the tool: ssh -p selects a port, mysql -p (alone)
  // prompts interactively and curl -u can contain both username and password.
  let tool = "";
  for (const part of command.matchAll(/[^\s;&|]+|[\n;&|]/g)) {
    const token = part[0];
    if (/^[\n;&|]$/.test(token)) {
      tool = "";
      continue;
    }
    const executable = token.replace(/^["']|["']$/g, "");
    const basename = executable.slice(executable.lastIndexOf("/") + 1);
    if (/^(?:curl|sshpass|docker|mysql|mariadb|mysqldump|redis-cli)$/.test(basename)) {
      tool = basename;
      continue;
    }
    if (tool === "docker" && token === "login") {
      tool = "docker login";
      continue;
    }
    let option: string;
    if (tool === "curl" && /^(?:-u|--user(?:=|$))/.test(token)) {
      option = token.startsWith("--") ? "--user" : "-u";
    } else if (tool === "redis-cli" && token.startsWith("-a")) {
      option = "-a";
    } else if ((tool === "sshpass" || tool === "docker login") && token.startsWith("-p")) {
      option = "-p";
    } else if (/^(?:mysql|mariadb|mysqldump)$/.test(tool) && /^-p./.test(token)) {
      option = "-p";
    } else {
      continue;
    }
    const tail = command.slice(part.index + option.length).replace(/^=?[ \t]*/, "");
    const value = argumentValue(tail);
    if (tool === "curl") {
      const colon = value.indexOf(":");
      if (colon >= 0 && isLiteral(value.slice(colon + 1))) return true;
    } else if (isLiteral(value)) {
      return true;
    }
  }
  return false;
}

function completionText(raw: string, manual: boolean): string | null {
  if (!manual && /^\s/.test(raw)) return null;
  const command = raw.trim();
  if (!command || command.length > COMPLETION_COMMAND_LIMIT ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(command) ||
      isDangerousCommand(command) || containsCommandCredential(command)) return null;
  return command;
}

const cache = new Map<string, CompletionEntry[]>();

const HISTORY_PREFIX = "farink.cmdhistory.v1:";
/** Commands typed once, kept apart so a mistake never reaches the list. */
const PENDING_PREFIX = "farink.cmdhistory.pending.v1:";
const PENDING_LIMIT = 200;
const ALL_CONNECTIONS = "";

const pending = new Map<string, Set<string>>();

const storageKey = (hostKey: string) => `${HISTORY_PREFIX}${hostKey}`;
const pendingKey = (hostKey: string) => `${PENDING_PREFIX}${hostKey}`;

export function completionHostKey(connection: { username: string; host: string; port: number }) {
  return `${connection.username}@${connection.host}:${connection.port}`;
}

export interface CompletionCommand extends CompletionEntry {
  hostKey: string;
}

function knownHosts() {
  const hosts = new Set([...cache.keys(), ...pending.keys()]);
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(HISTORY_PREFIX)) hosts.add(key.slice(HISTORY_PREFIX.length));
      else if (key?.startsWith(PENDING_PREFIX)) hosts.add(key.slice(PENDING_PREFIX.length));
    }
  } catch {
    /* In-memory commands can still be listed if storage is unavailable. */
  }
  return [...hosts];
}

function compareCommands(a: CompletionEntry, b: CompletionEntry) {
  return Number(Boolean(b.manual)) - Number(Boolean(a.manual)) || b.updatedAt - a.updatedAt;
}

function limitLearned(entries: CompletionEntry[]) {
  const manualCount = entries.filter((entry) => entry.manual).length;
  return entries.sort(compareCommands).slice(0, manualCount + LEARNED_LIMIT);
}

function save(hostKey: string, entries: CompletionEntry[]) {
  localStorage.setItem(storageKey(hostKey), JSON.stringify(entries));
  cache.set(hostKey, entries);
}

export function listCompletionCommands(): CompletionCommand[] {
  return knownHosts()
    .flatMap((hostKey) => loadEntries(hostKey).map((entry) => ({ ...entry, hostKey })))
    .sort(compareCommands);
}

/** Restore host-scoped suggestions using the same validation as local history. */
export function mergeCompletionBackup(records: unknown[]) {
  const hosts = new Map<string, Map<string, CompletionEntry>>();
  for (const value of records) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Partial<CompletionCommand>;
    if (typeof entry.hostKey !== "string" || entry.hostKey.length > 512 ||
        typeof entry.command !== "string" || typeof entry.updatedAt !== "number" ||
        !Number.isFinite(entry.updatedAt)) continue;
    const manual = entry.manual === true;
    const command = completionText(entry.command, manual);
    if (!command) continue;
    let entries = hosts.get(entry.hostKey);
    if (!entries) {
      entries = new Map(loadEntries(entry.hostKey).map((existing) => [existing.command, existing]));
      hosts.set(entry.hostKey, entries);
    }
    const imported: CompletionEntry = { command, updatedAt: entry.updatedAt, manual: manual ? true : undefined };
    const existing = entries.get(command);
    if (!existing || compareCommands(imported, existing) < 0) entries.set(command, imported);
  }
  for (const [hostKey, entries] of hosts) save(hostKey, limitLearned([...entries.values()]));
}

export function removeCompletionCommand({ hostKey, command }: CompletionCommand) {
  save(hostKey, loadEntries(hostKey).filter((entry) => entry.command !== command));
}

export function saveCompletionCommand(raw: string, previous?: CompletionCommand): boolean {
  const command = completionText(raw, true);
  if (!command) return false;

  const hostKey = previous?.hostKey ?? ALL_CONNECTIONS;
  const entries = loadEntries(hostKey).filter(
    (entry) => entry.command !== previous?.command && entry.command !== command
  );
  entries.push({ command, manual: true, updatedAt: Date.now() });
  save(hostKey, limitLearned(entries));
  return true;
}

export function clearCompletionCommands() {
  for (const hostKey of knownHosts()) {
    localStorage.removeItem(storageKey(hostKey));
    localStorage.removeItem(pendingKey(hostKey));
    cache.delete(hostKey);
    pending.delete(hostKey);
  }
}

/** True when a command looks destructive or system-level risky. */
export function isDangerousCommand(line: string): boolean {
  const normalized = line.trim();
  if (!normalized) return false;
  if (DANGEROUS_PATTERNS.some((pattern) => pattern.test(normalized))) return true;

  const tokens = normalized
    .replace(/^(\s*[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
  if (tokens.length === 0) return false;

  if (DANGEROUS.has(tokens[0])) return true;
  if (PRIVILEGE_WRAPPERS.has(tokens[0])) {
    return tokens
      .slice(1, 5)
      .some((token) => !token.startsWith("-") && DANGEROUS.has(token));
  }
  return false;
}

function loadEntries(hostKey: string): CompletionEntry[] {
  const cached = cache.get(hostKey);
  if (cached) return cached;

  let entries: CompletionEntry[] = [];
  try {
    const raw = localStorage.getItem(storageKey(hostKey));
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry.command !== "string") continue;
          const updatedAt = entry.updatedAt ?? entry.lastUsed;
          if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) continue;
          const command = completionText(entry.command, entry.manual === true);
          if (!command) continue;
          entries.push({ command, updatedAt, ...(Number.isSafeInteger(entry.uses)&&entry.uses>0?{uses:entry.uses}:{}), manual: entry.manual === true ? true : undefined });
        }
        entries = limitLearned(entries);
        if (entries.length !== parsed.length) save(hostKey, entries);
      }
    }
  } catch {
    /* storage unavailable or corrupt — start fresh */
  }

  cache.set(hostKey, entries);
  return entries;
}

function loadPending(hostKey: string): Set<string> {
  const cached = pending.get(hostKey);
  if (cached) return cached;

  const commands = new Set<string>();
  try {
    const raw = localStorage.getItem(pendingKey(hostKey));
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const value of parsed) {
          if (typeof value !== "string") continue;
          const command = completionText(value, false);
          if (command) commands.add(command);
        }
      }
    }
  } catch {
    /* storage unavailable or corrupt — start fresh */
  }

  pending.set(hostKey, commands);
  return commands;
}

function savePending(hostKey: string, commands: Set<string>) {
  const kept = [...commands].slice(-PENDING_LIMIT);
  try {
    localStorage.setItem(pendingKey(hostKey), JSON.stringify(kept));
    pending.set(hostKey, new Set(kept));
  } catch {
    pending.set(hostKey, commands);
  }
}

/**
 * Learns reusable commands entered on this host.
 *
 * A terminal without a shell hook never reports an exit status, so a mistyped
 * command looks exactly like a good one; learning it on the second use keeps
 * one-off mistakes out of the list. `succeeded` comes from a hook that did
 * report the status, and learns the command on its first use.
 */
export function recordCommand(hostKey: string, raw: string, succeeded = false) {
  const command = completionText(raw, false);
  if (!command) return;
  const entries = loadEntries(hostKey);
  if (entries.some((entry) => entry.manual && entry.command === command) ||
      loadEntries(ALL_CONNECTIONS).some((entry) => entry.command === command)) return;

  const seen = loadPending(hostKey);
  // An already learned command only needs its recency refreshed.
  if (!succeeded && !entries.some((entry) => entry.command === command) && !seen.has(command)) {
    seen.add(command);
    savePending(hostKey, seen);
    return;
  }
  if (seen.delete(command)) savePending(hostKey, seen);

  const next = limitLearned([
    { command, updatedAt: Date.now(), uses:(entries.find(x=>x.command===command)?.uses??(succeeded?0:1))+1 },
    ...entries.filter((entry) => entry.command !== command),
  ]);
  try {
    save(hostKey, next);
  } catch {
    cache.set(hostKey, next);
  }
}

/** Prefix matches, with manual and learned commands ahead of built-in suggestions. */
export function suggestionSource(host:string,command:string){
  const x=loadEntries(ALL_CONNECTIONS).find(v=>v.command===command)??loadEntries(host).find(v=>v.command===command);
  return !x?"Built-in":x.manual?"Custom":"History"+(x.uses?" ×"+x.uses:"");
}
export function suggestCommands(hostKey: string, input: string): string[] {
  if (!input || input.startsWith(" ") || input.length >= COMPLETION_COMMAND_LIMIT ||
      isDangerousCommand(input)) return [];

  const saved = [...loadEntries(ALL_CONNECTIONS), ...loadEntries(hostKey)].sort(compareCommands);
  const candidates = [...saved.map((entry) => entry.command), ...BUILTIN_COMMANDS];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const value of candidates) {
    if (results.length >= SUGGEST_LIMIT) break;
    if (seen.has(value) || value === input || !value.startsWith(input)) continue;
    seen.add(value);
    results.push(value);
  }
  return results;
}
