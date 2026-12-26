import { tr } from "./i18n.ts";
export const PREVIEW_FORMATS = {
  get text() { return tr("纯文本"); },
  markdown: "Markdown",
  json: "JSON / JSONC",
  jsonl: "JSONL / NDJSON",
  env: "ENV",
  yaml: "YAML",
  toml: "TOML",
  ini: "INI",
  bash: "Shell",
  powershell: "PowerShell",
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
  xml: "HTML / XML",
  css: "CSS",
  sql: "SQL",
  dockerfile: "Dockerfile",
  nginx: "Nginx",
  openssh: "OpenSSH",
  get log() { return tr("日志"); },
  makefile: "Makefile",
  go: "Go",
  rust: "Rust",
  diff: "Diff",
} as const;

export type PreviewFormat = keyof typeof PREVIEW_FORMATS;

const extensions = new Map<string, PreviewFormat>();
const register = (format: PreviewFormat, names: string) => {
  for (const ext of names.split(" ")) extensions.set(ext, format);
};
register("markdown", "md markdown mdown mkd");
register("json", "json jsonc webmanifest code-workspace");
register("jsonl", "jsonl ndjson");
register("env", "env");
register("yaml", "yaml yml");
register("toml", "toml");
register("ini", "ini cfg service socket timer target mount network");
register("bash", "sh bash zsh ksh");
register("powershell", "ps1 psm1 psd1");
register("python", "py pyw pyi");
register("javascript", "js cjs mjs jsx");
register("typescript", "ts cts mts tsx ets");
register("xml", "html htm xml svg vue xhtml");
register("css", "css");
register("sql", "sql");
register("dockerfile", "dockerfile containerfile");
register("makefile", "mk");
register("go", "go");
register("rust", "rs");
register("diff", "diff patch");
register("log", "log");

export function firstInvalidJsonLine(text: string, truncated: boolean): number | null {
  if (text.length > 512 * 1024) return null;
  const lines = text.split("\n");
  // A trailing newline has no record after it, and a truncated preview may end mid-record.
  if (truncated || lines.at(-1) === "") lines.pop();
  for (const [index, line] of lines.entries()) {
    try {
      JSON.parse(line);
    } catch {
      return index + 1;
    }
  }
  return null;
}

export function detectPreviewFormat(filename: string, text = ""): PreviewFormat {
  const path = filename.toLowerCase().replaceAll("\\", "/");
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/^\.env(?:\.|$)/.test(name)) return "env";
  if (/^\.?(dockerfile|containerfile)(?:\.|$)/.test(name)) return "dockerfile";
  if (/^(?:gnumakefile|makefile)(?:\.|$)/.test(name)) return "makefile";
  if (name === "nginx.conf" || /\/nginx\/(?:conf\.d|sites-(?:enabled|available))\//.test(path)) return "nginx";
  if (/^\.(?:bashrc|bash_profile|bash_login|zshrc|zprofile|profile)$/.test(name)) return "bash";
  if (/^\.(?:editorconfig|gitconfig|gitmodules|npmrc)$/.test(name)) return "ini";
  if (name === "cargo.lock" || name === "poetry.lock" || name === "pipfile") return "toml";
  if (name === "composer.lock" || name === "pipfile.lock") return "json";
  if (/^(?:sshd?_config)$/.test(name) || /\/\.ssh\/config$|\/ssh\/sshd?_config\.d\/[^/]+\.conf$/.test(path)) return "openssh";
  const ext = name.includes(".") && extensions.get(name.slice(name.lastIndexOf(".") + 1));
  if (ext) return ext;
  // Recognize executable scripts without an extension, including env -S shebangs.
  const first = text.slice(0, 256).replace(/^\uFEFF/, "").split(/[\r\n]/, 1)[0];
  if (first.startsWith("#!")) {
    if (/(?:\/|\s)(?:ba|da|k|z)?sh(?:\s|$)/.test(first)) return "bash";
    if (/(?:\/|\s)python[\d.]*(?:\s|$)/.test(first)) return "python";
    if (/(?:\/|\s)node(?:js)?(?:\s|$)/.test(first)) return "javascript";
    if (/(?:\/|\s)pwsh(?:\s|$)/.test(first)) return "powershell";
  }
  return "text";
}
