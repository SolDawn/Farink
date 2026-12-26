import { tr } from "../lib/i18n.ts";
import { useState } from "react";
import type { ResolvedTheme } from "../lib/settings";
import {
  COLOR_SCHEMES, KEYWORD_LENGTH, MAX_KEYWORDS, keywordForeground, terminalPalette,
  type KeywordColor, type TerminalColors,
} from "../lib/terminalColors";
import { makeHighlighter } from "../lib/terminalHighlight";
import { XTERM_THEMES } from "../lib/terminalTheme";
import { Icon } from "./Icon";
import { SettingsCard, SettingsChoices, SettingsRow, SettingsSwitch } from "./SettingsControls";
import "../styles/terminalColors.css";

interface Props {
  colors: TerminalColors;
  theme: ResolvedTheme;
  onChange: (colors: TerminalColors) => void;
}

const sample = [
  "dev@web-01:/srv/api$ tail -n 4 logs/api.log",
  "14:32:06  INFO   Listening on 192.0.2.18:8080",
  "14:32:07  OK     GET  /health      200   12ms",
  "14:32:09  WARN   Cache usage 92%   limit=85%",
  "14:32:12  ERROR  POST /v1/orders   503   2.4s  timeout",
];

function Preview({ colors, theme }: Omit<Props, "onChange">) {
  const highlight = makeHighlighter(colors, theme);
  const ansi = XTERM_THEMES[theme];
  const label = !colors.enabled ? tr("原始配色") : colors.mode === "rich" ? tr("丰富高亮") : tr("重点高亮");
  return (
    <div className="tc-preview" style={{ background: ansi.background, color: ansi.foreground }}>
      <div className="tc-bar">
        <Icon name="terminal" size={15} />{tr("实时预览")}
        <span>{label}</span>
      </div>
      <div className="tc-output" translate="no">
        {sample.map((line, i) => {
          // Simulate shell-provided ANSI on the prompt, even when extra colors are disabled.
          const prefix = i === 0 ? "dev@web-01" : "";
          let from = prefix.length;
          return <div key={line}>
            {prefix && <span style={{ color: ansi.green }}>{prefix}</span>}
            {highlight(line).map(({ start, end, color }) => {
              if (start < prefix.length) return null;
              const plain = line.slice(from, start);
              from = end;
              return <span key={start}>{plain}<span style={{ color }}>{line.slice(start, end)}</span></span>;
            })}
            {line.slice(from)}
          </div>;
        })}
      </div>
    </div>
  );
}

function KeywordEditor({ colors, theme, onChange }: Props) {
  const { keywords } = colors;
  const [draft, setDraft] = useState("");
  const [color, setColor] = useState(terminalPalette(colors.scheme, theme).option);
  const text = draft.trim();
  const duplicate = keywords.some((rule) => rule.text.toLowerCase() === text.toLowerCase());
  const full = keywords.length >= MAX_KEYWORDS;
  const update = (next: KeywordColor[]) => onChange({ ...colors, keywords: next });
  return (
    <div className="tc-keywords">
      <SettingsRow label={tr("自定义关键词")} description={<>
        {tr("按文字匹配，忽略大小写。优先于内置规则，颜色会随背景调整对比度。")}
        <span className="tc-count">{keywords.length} / {MAX_KEYWORDS}</span>
      </>}>
        <form className="keyword-form" onSubmit={(event) => {
          event.preventDefault();
          if (!text || duplicate || full) return;
          update([...keywords, { text, color }]);
          setDraft("");
        }}>
          <input className="input" aria-label={tr("新关键词")} value={draft} maxLength={KEYWORD_LENGTH}
            disabled={full} placeholder={full ? tr("已达到上限") : tr("输入关键词，如 nginx")} spellCheck={false}
            onChange={(event) => setDraft(event.target.value)} />
          <input type="color" aria-label={tr("关键词颜色")} value={color} onChange={(event) => setColor(event.target.value)} />
          <button className="btn" disabled={!text || duplicate || full}>
            <Icon name="plus" size={14} />{tr("添加")}
          </button>
        </form>
      </SettingsRow>
      {duplicate && <p role="status" className="settings-note">{tr("该关键词已添加，点击色块可修改颜色。")}</p>}
      {keywords.length > 0 && <div className="tc-rules">
        {keywords.map((rule) => <div key={rule.text} style={{ background: XTERM_THEMES[theme].background }}>
          <input type="color" aria-label={tr("调整 {0} 的颜色", rule.text)} value={rule.color}
            onChange={(event) => update(keywords.map((other) =>
              other === rule ? { ...other, color: event.target.value } : other))} />
          <span style={{ color: keywordForeground(rule.color, theme) }}>{rule.text}</span>
          <button type="button" className="icon-btn small" aria-label={tr("删除关键词 {0}", rule.text)}
            onClick={() => update(keywords.filter((other) => other !== rule))}><Icon name="close" size={13} /></button>
        </div>)}
      </div>}
    </div>
  );
}

export function TerminalColorSettings({ colors, theme, onChange }: Props) {
  const patch = (changes: Partial<TerminalColors>) => onChange({ ...colors, ...changes });
  return (
    <SettingsCard title={tr("终端颜色模式")}
      description={colors.enabled ? tr("为普通文字补色，保留远端原有颜色。复制时只保留文字。") : tr("仅显示远端原有颜色。重新开启后恢复上次的设置。")}
      actions={<SettingsSwitch label={tr("终端颜色模式")} checked={colors.enabled} onChange={(enabled) => patch({ enabled })} />}>
      <Preview colors={colors} theme={theme} />
      {colors.enabled && <>
        <SettingsRow label={tr("高亮范围")} description={colors.mode === "rich"
          ? tr("区分日志状态、地址、路径、时间、数值和配置项。")
          : tr("突出日志级别、异常、运行状态和 HTTP 状态码。")}>
          <SettingsChoices<TerminalColors["mode"]> label={tr("高亮范围")}
            choices={[{ id: "focus", label: tr("重点高亮") }, { id: "rich", label: tr("丰富高亮") }]}
            value={colors.mode} onChange={(mode) => patch({ mode })} />
        </SettingsRow>
        <div className="tc-schemes">
          <div className="tc-title">
            <span className="settings-item-title">{tr("高亮配色")}</span><small>{theme === "dark" ? tr("适配当前暗色外观") : tr("适配当前亮色外观")}</small>
          </div>
          <div role="group" aria-label={tr("高亮配色")}>
            {COLOR_SCHEMES.map(({ id, label }) => {
              const palette = terminalPalette(id, theme);
              return <button key={id} type="button" aria-pressed={id === colors.scheme} onClick={() => patch({ scheme: id })}>
                {label}{id === colors.scheme && <Icon name="check" size={13} />}
                <span aria-hidden="true">{Object.values(palette).slice(0, 6).map((color) =>
                  <i key={color} style={{ background: color }} />)}</span>
              </button>;
            })}
          </div>
        </div>
        <SettingsRow label={tr("输入高亮")} htmlFor="tc-input" description={tr("识别常见 Shell 提示符，为回显的命令和参数着色。")}>
          <SettingsSwitch id="tc-input" label={tr("输入高亮")} checked={colors.input} onChange={(input) => patch({ input })} />
        </SettingsRow>
        <KeywordEditor colors={colors} theme={theme} onChange={onChange} />
      </>}
    </SettingsCard>
  );
}
