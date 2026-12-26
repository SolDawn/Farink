import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "../src/App";
import { flushDraftBackups } from "../src/lib/draftRecovery";
import { invoke, writeText } from "../src/lib/platform";
import { setLanguage } from "../src/lib/i18n";
import { TerminalPanel } from "../src/components/TerminalPanel";
import { RemoteDirectory } from "../src/components/RemoteDirectory";

const host = vi.hoisted(() => ({ listeners: new Map(), reconnect: vi.fn(), dirtyFiles: vi.fn() }));
vi.mock("../src/lib/platform", () => ({
  isMac: false, isHarmony: false, hasNativeHost: true, get isTauri() { return !!host.updater; },
  Channel: class { constructor(listener) { this.onmessage = listener; } },
  invoke: vi.fn(), getVersion: async () => "1.1.0", writeText: vi.fn(),
  getCurrentWindow: () => ({
    listen: async (name, handler) => {
      host.listeners.set(name, handler);
      return () => host.listeners.delete(name);
    },
    onCloseRequested: async () => () => {},
  }),
}));
vi.mock("../src/lib/draftRecovery", () => ({ flushDraftBackups: vi.fn() }));
vi.mock("../src/components/RemoteDirectory", () => ({ RemoteDirectory: vi.fn(() => null) }));
vi.mock("../src/components/TerminalPanel", () => ({
  TerminalPanel: vi.fn(({ apiRef, onStatus }) => {
    useLayoutEffect(() => {
      apiRef.current = { reconnect: host.reconnect, dirtyFiles: host.dirtyFiles, tabs: () => [] };
      onStatus("closed");
      return () => { apiRef.current = null; };
    }, [apiRef, onStatus]);
    return <div className="term-panel" />;
  }),
}));

const connection = { id: "demo", name: "Demo", host: "localhost", port: 22, username: "test", tunnels: [], group: "test" };
const click = (name, root = document.body) => fireEvent.click(within(root).getByRole("button", { name }));
const calls = (command) => invoke.mock.calls.filter(([name]) => name === command);

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host.dirtyFiles.mockReturnValue(["/draft.txt"]);
  flushDraftBackups.mockReset().mockResolvedValue(undefined);
  invoke.mockImplementation(async (command, args) => {
    if (command === "list_connections") return [connection];
    if (command === "create_terminal_workspace") {
      queueMicrotask(() => args.onTransport.onmessage({ id: "link", latencyMs: 10 }));
      return "workspace";
    }
    if (command === "open_session") return { session: { id: "shell", transportId: "link" } };
    if (command === "refresh_system") return connection;
  });
});

afterEach(() => {
  host.updater = false;
  cleanup();
  setLanguage("zh-CN");
  vi.unstubAllGlobals();
});

async function openWorkspace() {
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "连接 Demo" }));
  await screen.findByRole("button", { name: "重新打开终端" });
}

test("required updates return after draft cleanup and cannot be dismissed or skipped", async () => {
  host.updater = true;
  let finish;
  const original = invoke.getMockImplementation();
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "update_enabled") return true;
    if (cmd === "check_update") return { version: "1.3.1" };
    if (cmd === "download_update") return new Promise(resolve => { finish = resolve; });
    if (cmd === "install_update") throw new Error("安装失败");
    return original(cmd, args);
  });
  await openWorkspace();
  await act(async () => finish());
  const dialog = await screen.findByRole("dialog", { name: "安装 Farink 更新" });
  expect(within(dialog).getByText(/draft.txt/)).toBeTruthy();
  expect(screen.queryByText(/跳过此版本|稍后安装/)).toBeNull();
  click("返回处理", dialog);
  expect(dialog.open).toBe(false);
  host.dirtyFiles.mockReturnValue([]);
  const required = await screen.findByRole("dialog", { name: "安装 Farink 更新" }, { timeout: 2500 });
  expect(fireEvent(required, new Event("cancel", { cancelable: true }))).toBe(false);
  expect(screen.queryByText("返回处理")).toBeNull();
  click("退出应用", required);
  click("取消", screen.getByRole("dialog", { name: "关闭 Farink" }));
  expect(required.open).toBe(true);
  expect(calls("install_update")).toHaveLength(0);
  click("重启更新", required);
  await screen.findByText("安装失败");
  click("重试安装", required);
  await waitFor(() => expect(calls("install_update")).toHaveLength(2));
  expect(calls("install_update")[1][1]).toEqual({ version: "1.3.1" });
});

test("cancelling after a draft write failure never authorizes a later disconnect", async () => {
  await openWorkspace();
  flushDraftBackups.mockRejectedValueOnce(new Error("quota")).mockRejectedValueOnce(new Error("full"));
  for (const message of ["quota", "full"]) {
    click("断开");
    click("断开连接");
    await screen.findByText(new RegExp(message));
    expect(calls("close_terminal_workspace")).toHaveLength(0);
    if (message === "quota") click("取消");
  }
  expect(flushDraftBackups).toHaveBeenCalledTimes(2);
  click("重试保存并断开");
  await waitFor(() => expect(calls("close_terminal_workspace")).toHaveLength(1));
  expect(flushDraftBackups).toHaveBeenCalledTimes(3);
});

test("only explicit discard closes the workspace with a failing backup", async () => {
  await openWorkspace();
  flushDraftBackups.mockRejectedValue(new Error("quota"));
  click("断开");
  click("断开连接");
  fireEvent.click(await screen.findByRole("button", { name: "放弃草稿并断开" }));
  await waitFor(() => expect(calls("close_terminal_workspace")).toHaveLength(1));
  expect(flushDraftBackups).toHaveBeenCalledTimes(1);
});

test("tray exit shows the backup error and rechecks after cancellation", async () => {
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  flushDraftBackups.mockRejectedValue(new Error("quota"));
  const quit = () => host.listeners.get("farink-request-exit")();
  await act(async () => { quit(); quit(); });
  expect(flushDraftBackups).toHaveBeenCalledTimes(1);
  const dialog = screen.getByRole("dialog", { name: "关闭 Farink" });
  expect(within(dialog).getByRole("alert").textContent).toContain("quota");
  expect(calls("exit_app")).toHaveLength(0);
  click("取消", dialog);
  await act(async () => quit());
  expect(flushDraftBackups).toHaveBeenCalledTimes(2);
  click("放弃草稿并退出");
  expect(calls("exit_app")).toHaveLength(1);
});

test("resume leaves a closed terminal alone while the manual button still works", async () => {
  await openWorkspace();
  expect(document.querySelector(".ws-live").textContent).toContain("Shell 已结束");
  act(() => window.dispatchEvent(new Event("farink-resume")));
  expect(host.reconnect).not.toHaveBeenCalled();
  click("重新打开终端");
  expect(host.reconnect).toHaveBeenCalledTimes(1);
});

test("monitor samples and link latency do not rerender the terminal or directory", async () => {
  await openWorkspace();
  const before = [TerminalPanel.mock.calls.length, RemoteDirectory.mock.calls.length];
  expect(before.every((count) => count > 0)).toBe(true);
  const { onSample } = calls("start_monitor").at(-1)[1];
  const { onTransport } = calls("create_terminal_workspace")[0][1];
  const sample = {
    cpu: 37, cpuTemp: null, cores: [], load: [0, 0, 0], gpus: [], disks: [],
    memory: 20, memoryUsed: 100, memoryTotal: 500, netUp: 0, netDown: 0,
    interfaces: [], inodes: [], hotZones: [], processes: [], diskIo: [],
  };
  act(() => onSample.onmessage(sample));
  expect(document.querySelector(".mon-reading").textContent).toContain("37");
  act(() => onTransport.onmessage({ id: "link", latencyMs: 21 }));
  expect([TerminalPanel.mock.calls.length, RemoteDirectory.mock.calls.length]).toEqual(before);
  click("收起监控");
  expect(document.querySelector(".monitor")).toBeNull();
  expect(calls("stop_monitor").length).toBeGreaterThan(0);
});

test("download progress updates the queue without rerendering the directory or terminal", async () => {
  const baseInvoke = invoke.getMockImplementation();
  let finish;
  invoke.mockImplementation(async (command, args) => {
    if (command === "list_local_dir") return { path: "/files", entries: [] };
    if (command === "list_local_roots") return [];
    if (command === "download_file") return new Promise((resolve) => { finish = resolve; });
    return baseInvoke(command, args);
  });
  await openWorkspace();
  act(() => RemoteDirectory.mock.calls.at(-1)[0].onDownload({
    name: "example", path: "/example", kind: "file", size: 100, modified: 12,
  }));
  const download = await screen.findByRole("button", { name: "下载到此处" });
  await waitFor(() => expect(download.disabled).toBe(false));
  fireEvent.click(download);
  await waitFor(() => expect(calls("download_file")).toHaveLength(1));
  click(/^传输队列/);
  const { onProgress } = calls("download_file")[0][1];
  const renders = () => [TerminalPanel.mock.calls.length, RemoteDirectory.mock.calls.length];
  const before = renders();
  act(() => onProgress.onmessage({ total: 100, transferred: 62, bytesPerSecond: 10, done: false }));
  expect(document.querySelector(".ft-task-percent").textContent).toBe("62%");
  expect(renders()).toEqual(before);
  await act(async () => finish());
  expect(calls("finish_transfer")).toHaveLength(1);
});

test("disconnect waits for confirmation during folder transfers without drafts", async () => {
  host.dirtyFiles.mockReturnValue([]);
  const baseInvoke = invoke.getMockImplementation();
  let finish;
  invoke.mockImplementation(async (command, args) => {
    if (command === "list_local_dir") return { path: "/files", entries: [] };
    if (command === "list_local_roots") return [];
    if (command === "download_dir") return new Promise((resolve) => { finish = resolve; });
    return baseInvoke(command, args);
  });
  await openWorkspace();
  act(() => RemoteDirectory.mock.calls.at(-1)[0].onDownload({
    name: "example", path: "/example", kind: "dir", size: 100, modified: 12,
  }));
  const download = await screen.findByRole("button", { name: "下载到此处" });
  await waitFor(() => expect(download.disabled).toBe(false));
  fireEvent.click(download);
  await waitFor(() => expect(calls("download_dir")).toHaveLength(1));
  click("断开");
  expect(screen.getByRole("alert").textContent).toContain("1 个传输任务");
  click("取消");
  expect(calls("close_terminal_workspace")).toHaveLength(0);
  click("断开");
  click("断开连接");
  await waitFor(() => expect(calls("cancel_transfer")).toHaveLength(1));
  await act(async () => finish());
});

test("blocked preference storage still allows opening a workspace", async () => {
  const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  try {
    await openWorkspace();
    expect(screen.getByText(/本地存储不可用/)).toBeTruthy();
  } finally { blocked.mockRestore(); }
});

test("upload picker browses remote destinations independently and rechecks the chosen folder", async () => {
  const baseInvoke = invoke.getMockImplementation();
  const file = { name: "notes.txt", path: "/files/notes.txt", kind: "file", size: 12, modified: 8 };
  invoke.mockImplementation(async (command, args) => {
    if (command === "list_local_dir") return { path: "/files", entries: [file] };
    if (command === "list_local_roots") return [];
    if (command === "list_remote_dir") return { path: args.path, parent: "/",
      entries: args.path === "/srv" ? [{ name: "target", path: "/srv/target", kind: "dir" }] : [] };
    return baseInvoke(command, args);
  });
  await openWorkspace();
  act(() => RemoteDirectory.mock.calls.at(-1)[0].onUploadTo("/srv"));
  fireEvent.click(await screen.findByText("notes.txt"));
  fireEvent.click(await screen.findByText("target"));
  await waitFor(() => expect(screen.getByLabelText("远程路径，回车跳转").value).toBe("/srv/target"));
  click("上传");
  await waitFor(() => expect(calls("upload_file")).toHaveLength(1));
  expect(calls("upload_file")[0][1].remoteDir).toBe("/srv/target");
  expect(calls("list_remote_dir").filter(([, args]) => args.path === "/srv/target")).toHaveLength(2);
});

test("language switches in place without closing the workspace or translating host data", async () => {
  await openWorkspace();
  const panel = document.querySelector(".term-panel");
  const sessionCount = calls("open_session").length;
  click("设置");
  const language = await screen.findByRole("group", { name: "界面语言" });
  expect(within(language).getAllByRole("button")).toHaveLength(2);
  click("English", language);
  expect(document.documentElement.lang).toBe("en");
  expect(localStorage.getItem("farink.language")).toBe("en");
  expect(screen.getByRole("switch", { name: "Terminal colors" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "language" } });
  expect(screen.getByRole("button", { name: /Language.*Appearance/ })).toBeTruthy();
  click("Back");
  await screen.findByRole("button", { name: "Copy host details" });
  expect(document.querySelector(".term-panel")).toBe(panel);
  expect(document.querySelector(".ws-meta").textContent).toContain("localhost:22");
  expect(calls("open_session")).toHaveLength(sessionCount);
  expect(calls("close_terminal_workspace")).toHaveLength(0);
  click("Settings");
  click("简体中文", await screen.findByRole("group", { name: "Language" }));
  expect(screen.getByLabelText("搜索设置")).toBeTruthy();
  expect(document.documentElement.lang).toBe("zh-CN");
});

test.each([22, 2222])("a host used as the workspace name is shown only once, port %i", async port => {
  const original = invoke.getMockImplementation();
  const target = { ...connection, name: "192.0.2.21", host: "192.0.2.21", port };
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "list_connections") return [target];
    if (cmd === "refresh_system") return target;
    return original(cmd, args);
  });
  writeText.mockResolvedValue(undefined);
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "连接 192.0.2.21" }));
  await screen.findByRole("button", { name: "复制主机信息" });
  const title = document.querySelector(".ws-title");
  expect(title.textContent.match(/192\.0\.2\.21/g)).toHaveLength(1);
  expect(title.querySelector(".ws-meta").textContent).not.toContain("IP");
  expect(title.textContent.includes("端口")).toBe(port !== 22);
  expect(title.querySelector("h1").title).toBe("192.0.2.21:" + port);
  click("复制主机信息");
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("192.0.2.21:" + port));
});

test("appearance owns terminal colors, general owns window behavior, and search links to both", async () => {
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  click("设置");
  const input = await screen.findByLabelText("搜索设置");
  expect(screen.getByRole("group", { name: "界面主题" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "终端颜色模式" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "退出" })).toBeNull();
  click("终端");
  expect(screen.getByRole("switch", { name: "断线重连" })).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "终端颜色模式" })).toBeNull();
  fireEvent.change(input, { target: { value: "后台运行" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "关闭窗口时在后台运行" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "退出" })).toBeTruthy();
  fireEvent.change(input, { target: { value: "tokyo night" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();
  click("Tokyo Night");
  fireEvent.click(screen.getByRole("switch", { name: "终端颜色模式" }));
  expect(JSON.parse(localStorage.getItem("farink.terminal")).colors).toMatchObject({
    enabled: false, mode: "rich", scheme: "tokyo",
  });
});

test("About offers GitHub without build details or an unverified update status", async () => {
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  click("设置");
  click("关于");
  for (const [language, label] of [["zh-CN", "GitHub 发布页"], ["en", "GitHub Releases"]]) {
    act(() => setLanguage(language));
    const button = screen.getByRole("button", { name: label });
    expect(button.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    const row = button.closest(".settings-item");
    expect(row.querySelector(".settings-note")).toBeNull();
    expect(within(row).getAllByRole("button")).toHaveLength(1);
  }
  click("GitHub Releases");
  expect(invoke).toHaveBeenCalledWith("open_external", { url: "https://github.com/SolDawn/Farink/releases" });
});

test("About displays actual check results and keeps manual checks available", async () => {
  host.updater = true;
  const original = invoke.getMockImplementation();
  invoke.mockImplementation(async (command, args) => {
    if (command === "update_enabled") return true;
    if (command === "check_update") return null;
    return original(command, args);
  });
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  click("设置");
  click("关于");
  expect(await screen.findByText("当前已是最新版本")).toBeTruthy();
  expect(screen.getByText(/^上次检查/)).toBeTruthy();
  const about = screen.getByRole("region", { name: "关于" });
  expect(about.textContent).not.toMatch(/正式版|此构建|未配置|签名更新/);
  const count = calls("check_update").length;
  click("检查更新");
  await waitFor(() => expect(calls("check_update")).toHaveLength(count + 1));
});

test("settings search supports keyboard navigation and leaves dialogs alone", async () => {
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  click("设置");
  const input = await screen.findByLabelText("搜索设置");
  const find = () => fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  expect(find()).toBe(false);
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "更新日志" } });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /版本.*关于/ }));
  fireEvent.keyDown(document.activeElement, { key: "Escape" });
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "导入配置" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole("heading", { name: "关于" })).toBeTruthy();
  click("终端");
  click("新建命令");
  const dialog = screen.getByRole("dialog");
  const field = dialog.querySelector("input");
  field.focus();
  expect(find()).toBe(true);
  expect(document.activeElement).toBe(field);
});

test("settings search jumps to upload exclusions and persists the change", async () => {
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  click("设置");
  const input = await screen.findByLabelText("搜索设置");
  fireEvent.change(input, { target: { value: "排除" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const rules = screen.getByLabelText("上传排除规则");
  fireEvent.change(rules, { target: { value: ".git, *.log" } });
  expect(localStorage.getItem("farink.uploadExclusions")).toBe(".git, *.log");
});

test.each(["hidden", "jumpHost"])("bulk removal acknowledges %s and respects retained jump credentials", async (outcome) => {
  const profile = { ...connection, sshAlias: "demo" };
  invoke.mockImplementation(async (command) => {
    if (command === "list_connections") return [profile];
    if (command === "delete_connection") return outcome;
  });
  render(<App />);
  await screen.findByRole("button", { name: "连接 Demo" });
  click("批量管理");
  click("全选");
  click("移除…");
  click("确认移除 1 项");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls("delete_connection").at(-1)[1].original).toEqual(profile);
  expect(calls("delete_secret")).toHaveLength(outcome === "hidden" ? 1 : 0);
  expect(screen.queryByRole("button", { name: "连接 Demo" })).toBeNull();
});
