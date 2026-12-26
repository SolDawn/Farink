import { tr } from "../lib/i18n.ts";
import { notifyLongCommand } from "../lib/systemNotifications";
import { useEffect, useRef, useState } from "react";
import { invoke, writeText } from "../lib/platform";
import type { IMarker, Terminal } from "@xterm/xterm";
import {
  COMMAND_RECORD_SETUP,
  CommandRecordStream,
  MAX_RECORD_OUTPUT,
  MAX_RECORDS,
  plainCommandOutput,
  type CommandRecord,
} from "../lib/commandRecords";
import type { ToastLevel } from "../lib/types";
import { Icon } from "./Icon";

type HookStatus = "new-session" | "starting" | "ready" | "unavailable";

const EMPTY_MESSAGES: Record<HookStatus, string> = {
  get "new-session"() { return tr("打开一个 Bash 4.4+ 或 Zsh 终端后即可记录。"); },
  get starting() { return tr("正在启用命令记录…"); },
  get ready() { return tr("运行命令后，可在这里查看输出和退出状态。"); },
  get unavailable() { return tr("命令记录未能启动。请在 Bash 4.4+ 或 Zsh 终端中重试。"); },
};

export function useCommandRecords(enabled: boolean) {
  const [records, setRecords] = useState<CommandRecord[]>([]);
  const [status, setStatus] = useState<HookStatus>("new-session");
  const enabledRef = useRef(enabled);
  const requestRef = useRef<string | null>(null);
  const readyRef = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const stream = useRef(new CommandRecordStream());
  const sequence = useRef(0);
  const capture = useRef<{ record: CommandRecord; started: number } | null>(null);
  // Never retain expanded template arguments. A marker is associated by PTY
  // order, not by command text: shell hooks may normalize or truncate the text.
  const nextTemplate = useRef<symbol | null>(null);
  const templateStarted = useRef<number | null>(null);
  const markers = useRef(new Map<number, IMarker>());
  const alive = useRef(false);
  enabledRef.current = enabled;

  function finish(code: number | null) {
    const active = capture.current;
    if (!active) return;
    capture.current = null;
    const finished: CommandRecord = {
      ...active.record,
      state: code === null ? "ended" : "finished",
      duration: performance.now() - active.started,
      code,
    };
    notifyLongCommand(code, finished.duration ?? 0);
    setRecords((current) => current.map((item) => item.id === finished.id ? finished : item));
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      requestRef.current = null;
      window.clearTimeout(timer.current);
      markers.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      nextTemplate.current = null;
      templateStarted.current = null;
      finish(null);
    }
  }, [enabled]);

  function startSession(sessionId: string) {
    if (!enabledRef.current) {
      setStatus("new-session");
      return;
    }
    requestRef.current = sessionId;
    setStatus("starting");
    timer.current = window.setTimeout(() => setStatus("unavailable"), 4000);
    void invoke("write_stdin", { sessionId, data: COMMAND_RECORD_SETUP }).catch(() => {
      if (requestRef.current === sessionId && !readyRef.current) {
        window.clearTimeout(timer.current);
        setStatus("unavailable");
      }
    });
  }

  async function sendCommand(sessionId: string, command: string, kind: "template" | undefined, learn: () => void) {
    const token = kind === "template" && requestRef.current === sessionId && enabledRef.current ? Symbol() : null;
    if (token) nextTemplate.current = token;
    const learnLocally = kind !== "template" && !hasActiveHook();
    try {
      await invoke<void>("write_stdin", { sessionId, data: command + "\r" });
    } catch (error) {
      if (token && nextTemplate.current === token) nextTemplate.current = null;
      throw error;
    }
    if (learnLocally) learn();
  }

  function captureText(data: string, display: (data: string) => void) {
    const active = capture.current?.record;
    if (active && enabledRef.current) {
      const available = MAX_RECORD_OUTPUT - active.output.length;
      active.output += data.slice(0, available);
      if (data.length > available) active.truncated = true;
    }
    display(data);
  }

  function write(
    data: string, term: Terminal, display: (data: string) => void,
    onPrompt: (ready: boolean, completed: boolean) => void,
    onCommandEnd: (command: string, code: number) => void,
  ) {
    stream.current.write(data, (text) => captureText(text, display), (marker) => {
      if (!requestRef.current) return;
      if (marker.type === "ready") {
        window.clearTimeout(timer.current);
        readyRef.current = true;
        setStatus("ready");
      } else if (readyRef.current && enabledRef.current) {
        if (marker.type === "finish") {
          if (templateStarted.current !== null) {
            notifyLongCommand(marker.code, performance.now() - templateStarted.current);
            templateStarted.current = null;
            onPrompt(true, true);
            return;
          }
          const active = capture.current;
          const completed = active !== null;
          finish(marker.code);
          onPrompt(true, completed);
          if (active?.record.command) onCommandEnd(active.record.command, marker.code);
          return;
        }

        onPrompt(false, false);
        finish(null);
        if (nextTemplate.current) {
          nextTemplate.current = null;
          templateStarted.current = performance.now();
          return;
        }
        templateStarted.current = null;
        const id = ++sequence.current;
        const record: CommandRecord = {
          id, command: marker.command, state: "running", duration: null, code: null,
          output: "", truncated: false,
        };
        capture.current = { record, started: performance.now() };
        const preview = { ...record };
        setRecords((current) => [preview, ...current.slice(0, MAX_RECORDS - 1)]);

        // The callback runs after xterm parses the preceding prompt and echo.
        // The marker then follows scrollback trimming and terminal resizes.
        const expired = id - MAX_RECORDS;
        markers.current.get(expired)?.dispose();
        markers.current.delete(expired);
        term.write("", () => {
          if (!alive.current || id <= sequence.current - MAX_RECORDS) return;
          const position = term.registerMarker();
          if (position) markers.current.set(id, position);
        });
      }
    });
  }

  function endSession(display: (data: string) => void) {
    stream.current.flush((text) => captureText(text, display));
    finish(null);
    window.clearTimeout(timer.current);
    requestRef.current = null;
    readyRef.current = false;
    nextTemplate.current = null;
    templateStarted.current = null;
    setStatus("new-session");
  }

  function jump(term: Terminal, id: number) {
    const position = markers.current.get(id);
    if (!position || position.isDisposed) return false;
    term.scrollToLine(position.line);
    return true;
  }

  const hasActiveHook = () => enabledRef.current && readyRef.current;

  return { records, status, startSession, write, endSession, jump, hasActiveHook, sendCommand };
}

export function CommandRecordsPanel({
  records,
  status,
  onJump,
  onClose,
  onNotify,
}: {
  records: CommandRecord[];
  status: HookStatus;
  onJump: (id: number) => boolean;
  onClose: () => void;
  onNotify: (message: string, level?: ToastLevel) => void;
}) {
  const copy = (record: CommandRecord) => {
    const output = plainCommandOutput(record.output);
    if (!output) {
      onNotify(tr("这条命令没有可复制的文本输出"));
      return;
    }
    void writeText(output)
      .then(() => onNotify(record.truncated ? tr("已复制保留的输出，超长部分已截断") : tr("已复制命令输出"), "success"))
      .catch(() => onNotify(tr("复制输出失败"), "error"));
  };

  return (
    <section className="term-command-records" aria-label={tr("本次会话的命令记录")}>
      <header className="term-blocks-head">
        <h2>{tr("命令记录")}</h2>
        <button className="icon-btn small" type="button" aria-label={tr("收起命令记录")} onClick={onClose}>
          <Icon name="chevronDown" size={15} />
        </button>
      </header>
      {records.length === 0 ? (
        <p className="term-blocks-empty" role="status">{EMPTY_MESSAGES[status]}</p>
      ) : (
        <ul className="term-command-list">
          {records.map((record) => {
            const state = record.state === "running" ? tr("运行中")
              : record.state === "ended" ? tr("未完成")
              : record.code === 0 ? tr("成功") : tr("退出 {0}", record.code);
            return (
              <li className="term-command-row" key={record.id}>
                <div className="term-command-detail">
                  <code title={record.command ?? undefined}>{record.command ?? tr("命令文本不可用")}</code>
                  <div className="term-command-meta">
                    <span className={record.code === 0 ? "is-ok" : record.code ? "is-error" : ""}>{state}</span>
                    {record.duration !== null && <span>{(record.duration / 1000).toFixed(1)} {tr("秒")}</span>}
                    {record.truncated && <span>{tr("输出已截断")}</span>}
                  </div>
                </div>
                <button
                  className="icon-btn small"
                  type="button"
                  title={tr("跳到终端输出")}
                  aria-label={tr("跳到终端输出")}
                  onClick={() => {
                    if (!onJump(record.id)) onNotify(tr("终端已滚过这段输出。可从命令记录中复制。"));
                  }}
                >
                  <Icon name="arrowUpRight" size={14} />
                </button>
                <button
                  className="icon-btn small"
                  type="button"
                  title={tr("复制命令输出")}
                  aria-label={tr("复制命令输出")}
                  disabled={!record.output}
                  onClick={() => copy(record)}
                >
                  <Icon name="copy" size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
