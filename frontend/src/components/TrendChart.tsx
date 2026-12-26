import { tr, getLanguage } from "../lib/i18n.ts";
import { useState } from "react";
import { ModalDialog } from "./ModalDialog";

interface TrendProps {
  title: string;
  times?: number[];
  values: number[];
  second?: number[];
  color: string;
  max?: number;
  format?: (value: number) => string;
}

const percent = (value: number) => value.toFixed(1) + "%";
const timeLabel = (t: number) => new Date(t).toLocaleTimeString(getLanguage(), { hourCycle: "h23" });

export function TrendChart({ title, times, values, second, color, max = 100, format = percent }: TrendProps) {
  const [expanded, setExpanded] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const length = values.length;
  if (!length) return <div className="trend-empty">{tr("等待采样")}</div>;
  const ceiling = Math.max(1, max, ...values, ...(second ?? []));
  const x = (n: number) => length === 1 ? 50 : n * 100 / (length - 1);
  const y = (v: number) => 35 - Math.min(1, Math.max(0, v / ceiling)) * 34;
  const index = Math.min(cursor ?? length - 1, length - 1);
  const timestamp = times?.[times.length - length + index];
  const value = (i: number) => second ? "↓ " + format(values[i]) + "  ↑ " + format(second[i]) : format(values[i]);
  const points = (data: number[]) => data.map((v, i) => x(i).toFixed(2) + "," + y(v).toFixed(2)).join(" ");
  const plot = (large: boolean) => <button type="button" className="trend-plot"
    aria-label={title + tr("，") + value(index) + (large ? tr("，左右键浏览采样") : tr("，点击放大"))}
    onPointerMove={(event) => {
      const rect = event.currentTarget.getBoundingClientRect();
      setCursor(Math.max(0, Math.round((event.clientX - rect.left) / Math.max(rect.width, 1) * (length - 1))));
    }}
    onKeyDown={(event) => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      setCursor(Math.min(length - 1, Math.max(0, index + (event.key === "ArrowLeft" ? -1 : 1))));
    }}
    onPointerLeave={() => setCursor(null)} onBlur={() => setCursor(null)}
    onClick={() => { setCursor(null); setExpanded(!large); }}>
    <svg className="line-chart" viewBox="0 0 100 36" preserveAspectRatio="none" aria-hidden="true">
      {[9, 18, 27, 35].map((n) => <line key={n} x1={0} x2={100} y1={n} y2={n} stroke="var(--line)" vectorEffect="non-scaling-stroke" />)}
      {!second && length > 1 && <polygon points={"0,36 " + points(values) + " 100,36"} fill={color} opacity="0.09" />}
      <polyline points={points(values)} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      {second && <polyline points={points(second)} fill="none" stroke="var(--teal)" strokeWidth={1.6} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      {cursor !== null && <line x1={x(index)} x2={x(index)} y1="0" y2="36" stroke="var(--text-3)" vectorEffect="non-scaling-stroke" />}
    </svg>
    <i style={{ left: x(index) + "%", top: y(values[index]) / 36 * 100 + "%", background: color }} />
    {(large || cursor !== null) && <span className="trend-reading">
      {timestamp ? timeLabel(timestamp) : "#" + (index + 1)} · {value(index)}
    </span>}
  </button>;

  return <>
    {plot(false)}
    {expanded && <ModalDialog className="trend-dialog" label={title} onCancel={() => setExpanded(false)}>
      <header className="modal-head"><h2>{title}</h2><span className="spacer" />
        <button className="btn small ghost" onClick={() => setExpanded(false)}>{tr("关闭")}</button></header>
      <div className="modal-body">
        {plot(true)}
        <div className="trend-stats">
          <span>{length} {tr("次采样")}</span>
          <span>{second ? tr("下载峰值 ") : tr("最高 ")}{format(Math.max(...values))}</span>
          <span>{second ? tr("上传峰值 ") + format(Math.max(...second)) : tr("平均 ") + format(values.reduce((sum, v) => sum + v, 0) / length)}</span>
        </div>
      </div>
    </ModalDialog>}
  </>;
}
