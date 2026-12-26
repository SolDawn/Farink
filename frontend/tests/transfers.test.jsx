import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useTransferQueue } from "../src/lib/useTransferQueue";
import { TransferQueueMenu } from "../src/components/TransferQueue";
import { createTransferWorkspaces } from "../src/lib/transferWorkspaces";
import { readPendingTransfers } from "../src/lib/transferRecovery";
import { invoke } from "../src/lib/platform";

vi.mock("../src/lib/platform", () => ({
  invoke: vi.fn(), isHarmony: false,
  Channel: class { constructor(listener) { this.onmessage = listener; } },
}));

let workspaces;
const notify = vi.fn();
function Harness({ session }) {
  const queue = useTransferQueue("sample", session, notify, () => {});
  useLayoutEffect(() => {
    workspaces.set("demo", { id: "demo", name: "demo", connected: !!session, queue: () => queue });
  }, [queue, session]);
  return <TransferQueueMenu workspaces={workspaces} preferredId="demo" />;
}
const current = () => workspaces.getSnapshot()[0].queue();
const task = (name) => ({ name, total: 12, file: {
  direction: "down", directory: "/files", conflict: "reject",
  source: { path: "/" + name, size: 12, modified: 42 },
} });
const click = (name) => fireEvent.click(screen.getByRole("button", { name }));
const enqueue = (...tasks) => act(() => current().enqueueTasks("down", "/files", tasks));
const calls = (command) => invoke.mock.calls.filter(([name]) => name === command);

beforeEach(() => {
  workspaces = createTransferWorkspaces();
  localStorage.clear();
  invoke.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

test("pause releases a slot after acknowledgment, retaining the target until completion", async () => {
  const started = [];
  const finish = {};
  let acknowledge;
  invoke.mockImplementation(async (name, args) => {
    if (name === "set_transfer_paused" && args.paused) await new Promise((resolve) => { acknowledge = resolve; });
  });
  render(<Harness session="link" />);
  const find = (name) => current().tasks.find((item) => item.name === name);
  act(() => {
    for (const [name, dir] of [["a", "/a"], ["b", "/b"], ["same", "/a"], ["c", "/c"]]) {
      current().enqueueTasks("down", dir, [{ name, total: 1, run: () => new Promise((resolve) => {
        started.push(name);
        finish[name] = resolve;
      }) }]);
    }
  });
  await waitFor(() => expect(started).toEqual(["a", "b"]));
  await act(async () => current().setTaskPaused(find("a"), true));
  expect(started).toHaveLength(2);
  await act(async () => acknowledge());
  expect(started).toEqual(["a", "b", "c"]);
  expect(find("same").waitReason).toBe("等待目标释放");
  await act(async () => current().setTaskPaused(find("a"), false));
  expect(find("a").status).toBe("queued");
  expect(calls("set_transfer_paused")).toHaveLength(1);
  await act(async () => finish.b());
  expect(find("a").status).toBe("running");
  expect(calls("set_transfer_paused").at(-1)[1].paused).toBe(false);
  await act(async () => finish.a());
  expect(started).toEqual(["a", "b", "c", "same"]);
  await act(async () => { finish.same(); finish.c(); });
});

test("single and batch removal clear failed directories and archives without removing successes", async () => {
  render(<Harness session="link" />);
  const fail = async () => { throw new Error("missing"); };
  enqueue({ name: "folder", total: 0, run: fail }, { name: "zip", total: 0, run: fail },
    { name: "ok", total: 1, run: async () => {} });
  await waitFor(() => expect(current().tasks.map(({ status }) => status)).toEqual(["done", "error", "error"]));
  click(/^传输队列/);
  click("移除失败任务 folder");
  await waitFor(() => expect(current().tasks).toHaveLength(2));
  click("清除失败记录");
  await waitFor(() => expect(current().tasks.map(({ name }) => name)).toEqual(["ok"]));
  expect(calls("discard_transfer_partial")).toHaveLength(0);
});

test("failed cleanup keeps a recoverable task until the partial can be removed", async () => {
  let canClean = false;
  invoke.mockImplementation(async (name) => {
    if (name === "download_file") throw new Error("connection lost");
    if (!canClean && name === "discard_transfer_partial") throw new Error("cleanup failed");
  });
  render(<Harness session="link" />);
  enqueue(task("draft"));
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  click(/^传输队列/);
  click("清除失败记录");
  expect(calls("discard_transfer_partial")).toHaveLength(0);
  click("确认清除");
  await screen.findByText("cleanup failed");
  const [record] = readPendingTransfers("sample");
  expect(record.started).toBe(true);
  canClean = true;
  click("移除失败任务 draft");
  await waitFor(() => expect(current().tasks).toHaveLength(0));
  expect(readPendingTransfers("sample")).toHaveLength(0);
  expect(calls("discard_transfer_partial").at(-1)[1].taskToken).toBe(record.token);
});

test("bulk confirmation excludes failures arriving after the prompt", async () => {
  invoke.mockImplementation(async (command) => {
    if (command === "download_file") throw new Error("lost connection");
  });
  render(<Harness session="link" />);
  enqueue(task("first"));
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  click(/^传输队列/);
  click("清除失败记录");
  enqueue(task("later"));
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  click("确认清除");
  await waitFor(() => expect(current().tasks.map(({ name }) => name)).toEqual(["later"]));
  expect(readPendingTransfers("sample").map(({ name }) => name)).toEqual(["later"]);
});

test("retry never releases a transfer token held by a different window", async () => {
  invoke.mockImplementation(async (command) => {
    if (command === "begin_transfer") throw new Error("already running");
  });
  render(<Harness session="link" />);
  enqueue(task("busy"));
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  act(() => current().retryTask(current().tasks[0]));
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  expect(calls("begin_transfer")).toHaveLength(2);
  expect(calls("finish_transfer")).toHaveLength(0);
});

test("removal retries failed token release and cleans files missing source timestamps", async () => {
  invoke.mockImplementation(async (command) => {
    if (command === "download_file") throw new Error("offline");
    if (command === "finish_transfer" && calls(command).length === 1) throw new Error("busy");
  });
  render(<Harness session="link" />);
  const entry = task("no-time");
  entry.file.source.modified = null;
  enqueue(entry);
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  act(() => current().cancelTask(current().tasks[0]));
  await waitFor(() => expect(current().tasks).toHaveLength(0));
  expect(calls("finish_transfer")).toHaveLength(2);
  expect(calls("discard_transfer_partial")[0][1]).toMatchObject({
    taskToken: calls("download_file")[0][1].taskToken, remote: false, directory: "/files",
  });
});

test("retry waits for a new transport and cancel cleans up the original transfer token", async () => {
  let cancel;
  const error = new Error("connection dropped");
  invoke.mockImplementation(async (name, args) => {
    if (name === "download_file") {
      if (args.sessionId === "first") throw error;
      await new Promise((_, reject) => { cancel = () => reject(error); });
    }
    if (name === "cancel_transfer") cancel();
  });
  const { rerender } = render(<Harness session="first" />);
  enqueue(task("resume"));
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  rerender(<Harness session={null} />);
  act(() => current().retryTask(current().tasks[0]));
  expect(workspaces.pendingCount("demo")).toBe(1);
  expect(calls("download_file")).toHaveLength(1);
  rerender(<Harness session="second" />);
  await waitFor(() => expect(calls("download_file")).toHaveLength(2));
  const [, { taskToken }] = calls("download_file")[0];
  expect(calls("download_file")[1][1]).toMatchObject({ taskToken, sessionId: "second", resume: true });
  act(() => current().cancelTask(current().tasks[0]));
  await waitFor(() => expect(current().tasks[0].status).toBe("cancelled"));
  expect(calls("discard_transfer_partial")[0][1]).toMatchObject({ taskToken, remote: false });
  expect(readPendingTransfers("sample")).toHaveLength(0);
  expect(workspaces.pendingCount("demo")).toBe(0);
});

test("a staged folder resumes only on request after a restart, preserving its token", async () => {
  invoke.mockImplementation(async (name, args) => {
    if (name === "download_dir" && args.sessionId === "first") throw new Error("connection dropped");
  });
  const first = render(<Harness session="first" />);
  const job = task("project");
  job.file.folder = true;
  job.file.source.modified = null;
  enqueue(job);
  await waitFor(() => expect(current().tasks[0].status).toBe("error"));
  const [saved] = readPendingTransfers("sample");
  expect(saved.file.folder).toBe(true);
  first.unmount();
  render(<Harness session="second" />);
  expect(current().tasks[0].status).toBe("paused");
  expect(calls("download_dir")).toHaveLength(1);
  act(() => current().setTaskPaused(current().tasks[0], false));
  await waitFor(() => expect(current().tasks[0].status).toBe("done"));
  expect(calls("download_dir")[1][1]).toMatchObject({ sessionId: "second", retrying: true, taskToken: saved.token });
  expect(readPendingTransfers("sample")).toHaveLength(0);
});

test("lost finish replies only retry cleanup, never the successful file", async () => {
  let offline = true;
  invoke.mockImplementation(async (name) => {
    if (name === "finish_transfer" && offline) throw new Error("timeout");
  });
  render(<Harness session="link" />);
  enqueue(task("ready"));
  await waitFor(() => expect(current().tasks[0].cleanupOnly).toBe(true), { timeout: 3000 });
  expect(workspaces.pendingCount("demo")).toBe(1);
  expect(calls("finish_transfer")).toHaveLength(3);
  offline = false;
  act(() => current().retryTask(current().tasks[0]));
  await waitFor(() => expect(workspaces.pendingCount("demo")).toBe(0));
  expect(calls("finish_transfer")).toHaveLength(4);
  expect(calls("download_file")).toHaveLength(1);
  expect(calls("discard_transfer_partial")).toHaveLength(0);
});

test("directory scanning cannot show a premature percentage or ETA", async () => {
  render(<Harness session="link" />);
  let finish;
  let report;
  enqueue({ name: "folder", total: 0, run: async ({ progressFor }) => {
    report = progressFor("transferring").onmessage;
    await new Promise((resolve) => { finish = resolve; });
  } });
  await waitFor(() => expect(report).toBeDefined());
  click(/^传输队列/);
  const send = (scanning) => act(() => report({ transferred: 20, total: scanning ? 20 : 40, bytesPerSecond: 10,
    directory: { scanning, scanned: scanning ? 2 : 4, completed: 2 }, done: false }));
  send(true);
  expect(screen.getByText(/扫描中 · 已发现 2/)).toBeTruthy();
  expect(screen.getByRole("progressbar").hasAttribute("aria-valuenow")).toBe(false);
  send(false);
  expect(screen.getByText(/已完成 2 \/ 4/)).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
  await act(async () => finish());
});

test("a storage failure after delivery only retries record removal", async () => {
  render(<Harness session="link" />);
  const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementationOnce(() => { throw new Error("blocked"); });
  try {
    enqueue(task("complete"));
    await waitFor(() => expect(current().tasks[0].cleanupOnly).toBe(true));
    expect(readPendingTransfers("sample")).toHaveLength(1);
    act(() => current().retryTask(current().tasks[0]));
    await waitFor(() => expect(current().tasks).toHaveLength(0));
    expect(readPendingTransfers("sample")).toHaveLength(0);
    expect(calls("download_file")).toHaveLength(1);
    expect(calls("discard_transfer_partial")).toHaveLength(0);
  } finally {
    remove.mockRestore();
  }
});
