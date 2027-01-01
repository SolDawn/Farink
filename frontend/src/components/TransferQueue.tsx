import { tr } from "../lib/i18n.ts";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatSize } from "../lib/fs";
import { summarizeTransfers, type TransferWorkspaces } from "../lib/transferWorkspaces";
import { isFinished, type TransferTask } from "../lib/useTransferQueue";
import { Icon } from "./Icon";

interface Props {
  connected: boolean;
  tasks: TransferTask[];
  queuePaused: boolean;
  toggleQueue: () => void;
  setTaskPaused: (task: TransferTask, paused: boolean) => void;
  cancelTask: (task: TransferTask) => void;
  retryTask: (task: TransferTask) => void;
  clearFinished: () => void;
}

const phaseLabels = {
  get preparing() { return tr("准备中"); },
  get verifying() { return tr("核对断点"); },
  get compressing() { return tr("压缩中"); },
  get transferring() { return tr("传输中"); },
  get extracting() { return tr("远程解压"); },
};

const statusLabels = {
  get queued() { return tr("排队中"); },
  get paused() { return tr("已暂停"); },
  get cancelling() { return tr("取消中"); },
  get cancelled() { return tr("已取消"); },
  get done() { return tr("已完成"); },
  get error() { return tr("失败"); },
};

function priority(task: TransferTask) {
  if (task.status === "running" || task.status === "cancelling") return 0;
  if (task.status === "paused") return 1;
  if (task.status === "queued") return 2;
  return task.status === "error" ? 3 : 4;
}

function remainingTime(bytes: number, rate: number) {
  const seconds = Math.ceil(bytes / rate);
  if (seconds < 60) return seconds + tr(" 秒");
  if (seconds < 3600) return Math.floor(seconds / 60) + tr(" 分 ") + seconds % 60 + tr(" 秒");
  return Math.floor(seconds / 3600) + tr(" 小时 ") + Math.floor(seconds % 3600 / 60) + tr(" 分");
}

function TransferQueue({
  connected, tasks, queuePaused, toggleQueue, setTaskPaused, cancelTask, retryTask, clearFinished,
}: Props) {
  const [confirmClear, setConfirmClear] = useState<Set<TransferTask> | null>(null);
  const failures = tasks.filter((task) => task.status === "error");
  // A new failure or another attempt must not inherit an earlier confirmation.
  const confirmedTasks = confirmClear ? failures.filter((task) => confirmClear.has(task)) : [];
  const { running, done, failed } = summarizeTransfers(tasks);
  const queued = tasks.filter((task) => task.status === "queued").length;
  const paused = tasks.filter((task) => task.status === "paused" && !task.recovered).length;
  const recovered = tasks.filter((task) => task.status === "paused" && task.recovered).length;
  const summary = [running && tr("{0} 项进行中", running), queued && tr("{0} 项{1}", queued, connected ? tr("排队") : tr("等待连接")), paused && tr("{0} 项暂停", paused),
    recovered && tr("{0} 项待续传", recovered), done && tr("{0} 项完成", done), failed && tr("{0} 项失败", failed)]
    .filter(Boolean).join(" · ");
  const active = tasks.filter((task) => ["running", "queued", "paused"].includes(task.status));
  const rate = active.reduce((sum, task) => sum + (task.status === "running" ? task.bytesPerSecond : 0), 0);
  const knownTotal = active.every((task) => task.total > 0 && !task.directory?.scanning && !["compressing", "extracting"].includes(task.phase));
  const remaining = active.reduce((sum, task) => sum + Math.max(0, task.total - task.transferred), 0);
  const ordered = [...tasks].sort((a, b) => priority(a) - priority(b) || (priority(a) >= 3 ? b.id - a.id : a.id - b.id));

  return (
    <section className="ft-queue" aria-label={tr("传输队列")}>
      <header className="ft-queue-head">
        <div className="ft-queue-heading">
          <h2>{tr("传输队列")}</h2>
          {summary && <span>{summary}</span>}
        </div>
        <div className="ft-queue-actions">
          <button className="ft-queue-btn" type="button" onClick={toggleQueue}
            disabled={!queuePaused && !queued && !tasks.some((task) => task.status === "running" && task.phase !== "extracting")}>
            <Icon name={queuePaused ? "play" : "pause"} size={13} />
            {queuePaused ? tr("继续队列") : tr("暂停队列")}
          </button>
          <button className="ft-queue-btn" type="button" onClick={clearFinished}
            disabled={!tasks.some(isFinished)}>
            <Icon name="trash" size={13} />
            {tr("清除已完成")}
          </button>
          {failed > 0 && <button className="ft-queue-btn" type="button"
            onClick={() => failures.some((task) => task.recoverable)
              ? setConfirmClear(new Set(failures)) : failures.forEach(cancelTask)}>{tr("清除失败记录")}</button>}
        </div>
        {confirmedTasks.length > 0 && <div className="ft-queue-actions" role="alert">
          {tr("同时删除这")} {confirmedTasks.length} {tr("项失败任务的续传文件？")}
          <button className="ft-queue-btn" type="button" onClick={() => setConfirmClear(null)}>{tr("取消")}</button>
          <button className="ft-queue-btn" type="button" onClick={() => {
            setConfirmClear(null);
            confirmedTasks.forEach(cancelTask);
          }}>{tr("确认清除")}</button>
        </div>}
      </header>
      {!!active.length && <div className="queue-overview">
        <span>{knownTotal ? tr("剩余 ") + formatSize(remaining) : tr("部分任务大小未知")}</span>
        <strong>{rate ? formatSize(rate) + "/s" : "—"}</strong>
      </div>}
      {ordered.length === 0 ? (
        <p className="ft-queue-empty">{tr("在左侧目录中右键上传或下载。")}</p>
      ) : (
        <div className="ft-task-list">
          <ul className="ft-task-rows">
            {ordered.map((task) => {
              const complete = task.status === "done";
              const known = (task.total > 0 && !task.directory?.scanning) || complete;
              const compressing = task.phase === "compressing";
              const scanning = (!!task.directory || compressing || task.phase === "preparing") && task.status === "running" && !known;
              const percent = complete ? 100 : known ? Math.min(100, task.transferred / task.total * 100) : 0;
              const percentLabel = percent > 0 && percent < 1 ? "<1%" : `${Math.floor(percent)}%`;
              const transferring = task.status === "running" && task.phase === "transferring";
              const speed = transferring && task.bytesPerSecond > 0 ? `${formatSize(task.bytesPerSecond)}/s` : null;
              const size = complete ? formatSize(task.total || task.transferred)
                : known ? `${formatSize(task.transferred)} / ${formatSize(task.total)}`
                  : task.transferred > 0 ? formatSize(task.transferred) : null;
              const status = task.status === "paused" && task.recovered ? tr("待续传") : task.status === "running" ? phaseLabels[task.phase]
                : task.status === "queued" && task.waitReason ? task.waitReason : statusLabels[task.status];
              const showToggle = task.status === "queued" || task.status === "paused" || task.status === "running";
              const resume = task.status === "paused";
              const toggleLabel = resume ? tr("继续传输") : tr("暂停传输");
              const direction = task.direction === "up" ? tr("上传") : tr("下载");

              return (
                <li className={`ft-task ${task.direction === "down" ? "download" : "upload"}`} data-status={task.status} key={task.id}>
                  <span className="ft-task-file">
                    <span className="ft-task-direction" role="img" aria-label={direction} title={direction}>
                      <Icon name={task.direction === "up" ? "upload" : "download"} size={14} />
                    </span>
                    <span className="ft-task-file-label">
                      <span className="ft-task-name" title={task.name}>{task.name}</span>
                      {task.destination && (task.recovered || task.status === "error") &&
                        <span className="ft-task-destination" title={task.destination}>{task.destination}</span>}
                    </span>
                  </span>
                  <div className="ft-task-controls">
                    <span className="ft-task-status" title={task.error}>{status}</span>
                    {showToggle && (
                      <div className="ft-task-actions">
                        <button type="button" className="ft-queue-btn icon-only"
                          aria-label={`${toggleLabel} ${task.name}`}
                          title={resume && queuePaused ? tr("先继续队列") : task.phase === "extracting" && !resume ? tr("远程解压中") : toggleLabel}
                          disabled={resume ? queuePaused : task.phase === "extracting"}
                          onClick={() => setTaskPaused(task, !resume)}>
                          <Icon name={resume ? "play" : "pause"} size={13} />
                        </button>
                        <button type="button" className="ft-queue-btn icon-only task-cancel"
                          aria-label={tr("取消传输 {0}", task.name)} title={tr("取消传输")} onClick={() => cancelTask(task)}>
                          <Icon name="close" size={13} />
                        </button>
                      </div>
                    )}
                    {task.status === "error" && <div className="ft-task-actions">
                      <button type="button" className="ft-queue-btn icon-only" title={task.error ?? tr("重试")}
                        aria-label={`${task.cleanupOnly ? tr("重试清理任务记录") : tr("重试")} ${task.name}`} onClick={() => retryTask(task)}>
                        <Icon name="refresh" size={13} />
                      </button>
                      <button type="button" className="ft-queue-btn icon-only task-cancel"
                        aria-label={tr("移除失败任务 {0}", task.name)} title={task.cleanupOnly ? tr("重试清理任务记录") : task.recoverable ? tr("移除任务并删除续传文件") : tr("移除失败任务")}
                        onClick={() => cancelTask(task)}>
                        <Icon name="close" size={13} />
                      </button>
                    </div>}
                  </div>
                  {(task.directory || known || size || speed || scanning) && (
                    <div className="ft-task-progress">
                      <span className={`ft-task-bar${scanning ? " is-indeterminate" : ""}`} role="progressbar"
                        aria-label={`${task.name}${compressing ? tr("压缩进度") : tr("传输进度")}`}
                        aria-valuenow={known ? Math.floor(percent) : undefined}>
                        <i style={scanning ? undefined : { width: `${percent}%` }} />
                      </span>
                      {(size || speed || known || task.directory) && (
                        <div className="ft-task-metrics">
                          {size && <span>{size}</span>}
                          {speed && <span className="ft-task-speed">{speed}</span>}
                          {task.directory && <span>{task.directory.scanning ? tr("扫描中 · 已发现 {0}，已完成 {1}", task.directory.scanned, task.directory.completed) : tr("已完成 {0} / {1} 个文件", task.directory.completed, task.directory.scanned)}</span>}
                          {speed && known && task.total > task.transferred && <span>{tr("约剩")} {remainingTime(task.total - task.transferred, task.bytesPerSecond)}</span>}
                          {known && <span className="ft-task-percent">{percentLabel}</span>}
                        </div>
                      )}
                    </div>
                  )}
                  {task.error && <span className="ft-task-error">{task.error}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

export function TransferQueueMenu({ workspaces, preferredId, openRequest, onOpened, titleBar = false }: {
  workspaces: TransferWorkspaces;
  preferredId: string;
  titleBar?: boolean;
  openRequest?: boolean;
  onOpened?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const snapshot = useSyncExternalStore(workspaces.subscribe, workspaces.getSnapshot);
  const hosts = snapshot.filter((item) => item.queue().tasks.length > 0 || item.id === preferredId);
  const selected = hosts.find((item) => item.id === selectedId) ?? hosts.find((item) => item.id === preferredId) ?? hosts[0];
  const control = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const allTasks = snapshot.flatMap((item) => item.queue().tasks);
  const { running, waiting, done, failed, badge } = summarizeTransfers(allTasks);
  const label = [tr("传输队列"), running && tr("{0} 项进行中", running), waiting && tr("{0} 项待处理", waiting),
    done && tr("{0} 项完成", done), failed && tr("{0} 项失败", failed)].filter(Boolean).join(" · ");

  useEffect(() => {
    if (!openRequest) return;
    setSelectedId(hosts.find((host) => host.queue().tasks.length)?.id ?? "");
    setOpen(true);
    onOpened?.();
  }, [openRequest]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  useLayoutEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !control.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [open]);

  if (titleBar && !allTasks.length && !open) return null;

  return (
    <div className="ws-transfer-control" ref={control} onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={(event) => {
      if (!open || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
      <button
        ref={trigger}
        className={`${titleBar ? "tb-btn" : "icon-btn small"} ws-transfer-trigger${open ? " is-on" : ""}`}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (!open) setSelectedId(preferredId);
          setOpen((current) => !current);
        }}
      >
        <Icon name="sort" size={15} />
        {(badge || failed > 0) && <span className="ws-transfer-badges" aria-hidden="true">
          {failed > 0 && <span className="ws-transfer-failed" />}
          {badge && <span className="ws-transfer-count" data-state={badge.state}>{badge.count > 99 ? "99+" : badge.count}</span>}
        </span>}
      </button>
      {open && (
        <div className="ws-transfer-popover" id={panelId} role="dialog" aria-label={tr("传输进度")} tabIndex={-1} ref={panel}>
          {selected ? <>
            <div className="ft-queue-workspace">
              <label htmlFor={`${panelId}-host`}>{tr("主机")}</label>
              <select id={`${panelId}-host`} className="input" value={selected.id} onChange={(event) => setSelectedId(event.target.value)}>
                {hosts.map((host) => {
                  const counts = summarizeTransfers(host.queue().tasks);
                  const active = counts.running + counts.waiting;
                  return <option key={host.id} value={host.id}>
                    {[host.name, active && tr("{0} 项待完成", active), counts.done && tr("{0} 项完成", counts.done),
                      counts.failed && tr("{0} 项失败", counts.failed)].filter(Boolean).join(" · ")}
                  </option>;
                })}
              </select>
              {!selected.connected && <span className="ft-queue-offline">{tr("连接已断开")}</span>}
            </div>
            <TransferQueue key={selected.id} {...selected.queue()} connected={selected.connected} />
          </> : <p className="ft-queue-empty">{tr("当前没有传输任务。")}</p>}
        </div>
      )}
    </div>
  );
}
