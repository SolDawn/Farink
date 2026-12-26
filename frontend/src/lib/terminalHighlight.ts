import type { ResolvedTheme } from "./settings.ts";
import { keywordForeground, terminalPalette, type TerminalColors } from "./terminalColors.ts";

export interface HighlightSpan {
  start: number;
  end: number;
  color: string;
}

const prompt = /^(?:\([^()\r\n]{1,48}\)\s+)?(?:(?:\[?[\w.-]+@[\w.-]+|(?:ba|z)?sh(?:-[\d.]+)?|(?:PS )?[A-Za-z]:\\|[~/])[^\r\n]{0,180}?)?[$#%>❯➜]\s+/u;
const levels = /\b(?:errors?|err|fatal|panic|critical|crit|fail(?:ed|ure)?|denied|exception|timeout|timed out|unhealthy|crashed|refused|warn(?:ing)?|deprecated|retry(?:ing)?|restarting|exited|stopped|ok|success(?:ful(?:ly)?)?|passed|done|ready|healthy|running|started|connected|active|info|debug|trace)\b|错误|异常|失败|超时|拒绝|警告|告警|成功|完成|运行中/gi;
const error = /^(?:err|fatal|panic|crit|fail|denied|exception|time|unhealthy|crashed|refused|错误|异常|失败|超时|拒绝)/i;
const warn = /^(?:warn|deprecated|retry|restarting|exited|stopped|警告|告警)/i;
const methods = /\b(?:GET|POST|PUT|HEAD|DELETE|PATCH|OPTIONS|CONNECT)\b/g;
const http = /\b(?:HTTP(?:\/[\d.]+)?|status(?:_code)?|code|GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS|CONNECT)\b/i;
const ipv4 = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const paths = /(?:^|[\s"'=:(\[])((?:https?:\/\/|(?:~|\.{1,2}|[A-Za-z]:)?[\\/]|[\w.-]+\/)[^\s"'<>|,;)\]}]*)/gi;
const ipv6 = /\[(?=[\da-f]{0,4}:)[\da-f:]{2,39}]|(?:^|\s)((?:[\da-f]{0,4}:){2,7}[\da-f]{0,4})(?=\s|$)/gi;
const timestamps = /\b(?:\d{4}-\d\d-\d\d[T ])?\d\d?:\d\d:\d\d(?:[.,]\d+)?Z?|\b\d{4}-\d\d-\d\d\b/g;
const commands = /^(?:(?:sudo|env|command|time)\s+)*[\w./~+-]+|(?:&&|\|\||[|;])\s*([\w./~+-]+)/g;
const knownCommand = /^(?:ls|cd|pwd|cat|echo|find|grep|tail|head|less|sed|awk|df|du|chmod|chown|mkdir|rm|cp|mv|tar|ps|top|kill|ping|ssh|scp|rsync|curl|wget|sudo|bash|sh|vim|nano|systemctl|journalctl|apt|yum|git|docker|podman|kubectl|helm|nginx|npm|node|python3?|pip3?|cargo|make)\b/;
const number = /(?:^|[^\w.])([-+]?\d+(?:\.\d+)?(?:%|(?:[kmgt]?i?b(?:\/s)?|ns|µs|us|ms|min|[shd])\b|\b))/gi;

export function makeHighlighter(settings: TerminalColors, theme: ResolvedTheme) {
  const p = terminalPalette(settings.scheme, theme);
  const custom = settings.keywords.map(({ text, color }) => ({
    pattern: new RegExp(text.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "gi"),
    color: keywordForeground(color, theme),
  }));
  const rich = settings.mode === "rich";

  // Match plain, already rendered text. Earlier rules win, including literal user keywords.
  return (line: string): HighlightSpan[] => {
    const spans: HighlightSpan[] = [];
    if (!settings.enabled || !line || line.length > 4096 || /(?:password|passphrase|密码|口令)[^:：]{0,80}[:：]/i.test(line)) return spans;
    const shell = prompt.exec(line)?.[0];
    if (shell && !settings.input) return spans;
    const add = (start: number, end: number, color: string) => {
      if (start < end && !spans.some((s) => start < s.end && end > s.start)) spans.push({ start, end, color });
    };
    const mark = (pattern: RegExp, color: string | ((value: string) => string), text = line, offset = 0) => {
      for (const match of text.matchAll(pattern)) {
        if (spans.length >= 40) break;
        const value = match[1] ?? match[0];
        const end = offset + match.index + match[0].length;
        add(end - value.length, end, typeof color === "string" ? color : color(value));
      }
    };
    for (const rule of custom) mark(rule.pattern, rule.color);
    if (shell) {
      const prefix = shell.trimEnd();
      mark(/[\w.-]+@[\w.-]+/g, p.ok, prefix);
      mark(/(?:^|[: ])([~/][^\]#$%>]*)/g, p.path, prefix.slice(0, -1));
      const input = line.slice(shell.length);
      mark(commands, p.command, input, shell.length);
      mark(/(?:^|\s)(--?[a-zA-Z][\w-]*)/g, p.option, input, shell.length);
      mark(/"(?:[^"\\]|\\.){0,180}"|'[^']*'/g, p.ok, input, shell.length);
    }
    if (rich) {
      mark(timestamps, p.time);
      mark(ipv4, p.option);
      if (line.includes(":")) mark(ipv6, p.option);
      mark(/(?:On branch |^\* |HEAD -> |origin\/|branch:?\s+)([\w./-]+)/gi, p.option);
      mark(paths, p.path);
      if (line.includes('"')) mark(/"[^"\\\r\n]{1,80}"(?=\s*:)/g, p.command);
      if (line.includes("=")) mark(/(?:^|[\s,;])([\w.-]{1,80})(?=\s*=)/g, p.command);
      mark(/\b(?:true|false|null)\b/gi, p.option);
      mark(/\bUp(?=\s+(?:\d+|About|Less than))/g, p.ok);
      mark(/\b(?:created|paused|dead)\b/gi, (word) => /^dead$/i.test(word) ? p.error : p.warn);
      if (line.includes(".")) {
        mark(/(?:^|\s)([\w.-]{1,100}\.(?:json|ya?ml|toml|ini|conf|env|xml|log|md|txt|gz|zip|tar)\b)/gi, p.path);
        mark(/(?:^|\s)([\w.-]{1,100}\.(?:sh|bash|zsh|py|ps1)\b\*?)/gi, p.ok);
      }
      mark(methods, p.command);
      if (!shell && knownCommand.test(line)) mark(commands, p.command);
      mark(/(?:^|\s)(--?[a-zA-Z][\w-]*)/g, p.option);
    }
    mark(levels, (word) => error.test(word) ? p.error : warn.test(word) ? p.warn :
      /^(info|debug|trace)$/i.test(word) ? p.command : p.ok);
    if (http.test(line)) {
      mark(/(?:^|[\s=:"])([2-5]\d\d)(?=[\s,;"}]|$)/g, (code) =>
        code[0] === "2" ? p.ok : code[0] === "3" ? p.command : code[0] === "4" ? p.warn : p.error);
    }
    if (rich) {
      mark(/"(?:[^"\\]|\\.){0,180}"/g, p.ok);
      mark(/(?:^|[^\w.])((?:9\d|100)(?:\.\d+)?%)/g, p.warn);
      mark(number, p.number);
    }
    return spans.sort((a, b) => a.start - b.start);
  };
}
