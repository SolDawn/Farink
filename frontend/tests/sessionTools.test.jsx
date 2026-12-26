import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invoke, writeText } from "../src/lib/platform";
import { parameters, renderTemplate, TerminalLog, classifyProbeFailure, diagnosticReport } from "../src/lib/sessionTools";
import { parseSnippets } from "../src/lib/snippets";
import { planSnippetImport } from "../src/lib/configBackup";
import { useCommandRecords } from "../src/components/CommandRecords";
import { recordCommand } from "../src/lib/commandHistory";
import { collectBackupPreferences } from "../src/lib/configBackup";
import { TerminalPanel } from "../src/components/TerminalPanel";
import { TerminalSession } from "../src/components/TerminalTabs";
import { ConnectionEditor } from "../src/pages/ConnectionEditor";
import { TemplateDialog, SessionTools } from "../src/components/SessionTools";

vi.mock("../src/components/TerminalTabs", () => ({ TerminalSession: vi.fn(() => null) }));
vi.mock("../src/lib/platform", () => ({
  invoke: vi.fn(), writeText: vi.fn(), isHarmony: false, hasNativeHost: true,
}));
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

test("template arguments never enter local completion, backup or command capture with or without hooks", async () => {
  invoke.mockResolvedValue(undefined);
  const { result, rerender } = renderHook(({ enabled }) => useCommandRecords(enabled), { initialProps: { enabled: false } });
  const expanded = "echo 'once-only-example'";
  const learn = vi.fn((command) => recordCommand("demo", command, true));
  const send = (command, kind) => result.current.sendCommand("live", command, kind, () => learn(command));
  await send(expanded, "template");
  await send("uptime");
  expect(learn.mock.calls).toEqual([["uptime"]]);
  rerender({ enabled: true });
  const term = { write: vi.fn() };
  const prompt = vi.fn();
  const event = (marker) => act(() => result.current.write("\x1b]777;Farink;" + marker + "\x07", term, vi.fn(), prompt, learn));
  act(() => result.current.startSession("live"));
  event("R");
  await send(expanded, "template");
  event("C;" + btoa("echo once-only-example"));
  event("D;0");
  expect(prompt).toHaveBeenLastCalledWith(true, true);
  expect(result.current.records).toHaveLength(0);
  expect(learn).toHaveBeenCalledTimes(1);
  invoke.mockRejectedValueOnce(new Error("write failed"));
  await expect(send(expanded, "template")).rejects.toThrow("write failed");
  await send("pwd");
  event("C;" + btoa("pwd"));
  event("D;0");
  expect(learn).toHaveBeenLastCalledWith("pwd", 0);
  expect(result.current.records[0].command).toBe("pwd");
  expect(JSON.stringify(localStorage)).not.toContain("once-only-example");
  const backup = JSON.stringify(collectBackupPreferences());
  expect(backup).toContain("uptime");
  expect(backup).not.toContain("once-only-example");
});

test("toolbar opens isolated tmux tabs and logs only the opted-in tab until a successful save", async () => {
  const onNotify = vi.fn();
  const apiRef = { current: null };
  render(<TerminalPanel connection={{ id: "fake" }} onStatus={vi.fn()} apiRef={apiRef} onNotify={onNotify} />);
  const click = (name) => fireEvent.click(screen.getByRole("button", { name }));
  const tab = (id) => TerminalSession.mock.calls.findLast(([props]) => props.tabId === id)[0];
  expect(tab(1).recordOutput).toBeUndefined();
  click("终端工具");
  click("开始记录");
  tab(1).recordOutput("example output");
  expect(apiRef.current.unsavedLog()).toBe(true);
  click("终端工具");
  click("新建 tmux 终端");
  const originalId = tab(2).tmuxName;
  expect(originalId).toMatch(/^farink-[0-9a-f]{32}$/);
  expect(tab(2).recordOutput).toBeUndefined();
  expect(tab(1).tmuxName).toBeUndefined();
  click("终端工具");
  click("停止记录");
  expect(tab(1).recordOutput).toBeUndefined();
  expect(tab(2).tmuxName).toEqual(originalId);
  invoke.mockResolvedValueOnce(null).mockResolvedValueOnce("test.txt");
  click("保存日志");
  await waitFor(() => expect(screen.getByRole("button", { name: "保存日志" }).disabled).toBe(false));
  expect(apiRef.current.unsavedLog()).toBe(true);
  click("保存日志");
  await waitFor(() => expect(apiRef.current.unsavedLog()).toBe(false));
  expect(invoke).toHaveBeenCalledWith("save_terminal_log", { text: "example output" });
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("typed host names track edits until customized and a blank name defaults to the host", async () => {
  const onSave = vi.fn();
  render(<ConnectionEditor connection={null} connections={[]} groups={[]} onSave={onSave} onNotify={vi.fn()} />);
  const host = screen.getByPlaceholderText("192.168.1.10");
  const name = screen.getByLabelText("名称");
  fireEvent.change(host, { target: { value: "server.example.test" } });
  expect(name.value).toBe("server.example.test");
  fireEvent.change(name, { target: { value: "Custom" } });
  fireEvent.change(host, { target: { value: "changed.example.test" } });
  expect(name.value).toBe("Custom");
  fireEvent.change(name, { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "tester" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(onSave.mock.calls[0][0].name).toBe("changed.example.test"));
});

test("a repeat credential challenge after direct password login reports authentication failure", async () => {
  invoke.mockResolvedValueOnce({ ok: false, secretKind: "password" });
  const notify = vi.fn();
  const { container } = render(<ConnectionEditor connection={null} connections={[]} groups={[]} onNotify={notify} />);
  fireEvent.change(screen.getByPlaceholderText("192.168.1.10"), { target: { value: "demo.example.test" } });
  fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "demo" } });
  fireEvent.click(screen.getByRole("tab", { name: "密码" }));
  fireEvent.change(container.querySelector('input[type="password"]'), { target: { value: "example" } });
  fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
  expect(await screen.findByText(/身份验证失败，请检查用户名和凭据/)).toBeTruthy();
  expect(screen.queryByText(/缺少凭据/)).toBeNull();
});

test("a real connection test exposes progress and copies allowlisted fields only", async () => {
  let resolve;
  invoke.mockReturnValueOnce(new Promise((finish) => { resolve = finish; }));
  render(<ConnectionEditor connection={null} connections={[]} groups={[]} onNotify={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText("192.168.1.10"), { target: { value: "private.example.test" } });
  fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "tester" } });
  fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
  expect(screen.getByText(/正在建立 SSH/)).toBeTruthy();
  expect(invoke.mock.calls[0][0]).toBe("test_connection");
  resolve({ ok: false, error: "Authentication failed for tester@private.example.test" });
  fireEvent.click(await screen.findByRole("button", { name: "复制脱敏结果" }));
  expect(writeText.mock.calls[0][0]).toContain("身份验证失败");
  expect(writeText.mock.calls[0][0]).not.toMatch(/tester|private|example/);
  fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "another" } });
  expect(screen.queryByText("复制脱敏结果")).toBeNull();
  expect(classifyProbeFailure("connect timeout")).toBe("timeout");
  expect(diagnosticReport("ok", true, 18)).toContain("18 ms");
});

test("template arguments are standalone shell words with single quote escaping", () => {
  const source = "echo {{file}} {{变量}} {{file}}";
  expect(parameters(source)).toEqual(["file", "变量"]);
  const values = new Map([["file", "a'b ; echo hi"], ["变量", "$(echo test)"]]);
  expect(renderTemplate(source, values)).toBe("echo 'a'\\''b ; echo hi' '$(echo test)' 'a'\\''b ; echo hi'");
  expect(renderTemplate(source, new Map())).toBeNull();
  values.set("file", "foo\nsecond");
  expect(renderTemplate(source, values)).toBeNull();
  for (const bad of ["echo '{{a}}'", "echo {{x}}|cat", "{{command}} arg", "a {{d.}}", "a \\{{file}}"]) {
    expect(parameters(bad)).toEqual([]);
  }
});

test("template/group metadata survives imports and conflicts are not silently overwritten", () => {
  const legacy = { name: "logs", id: "1", command: "tail {{file}}" };
  const item = { ...legacy, template: true, group: "diagnostic" };
  expect(parseSnippets([legacy, item])).toEqual([legacy, item]);
  expect(planSnippetImport([item], [legacy]).conflicts).toHaveLength(1);
});

test("template preview requires explicit confirmation", () => {
  const onRun = vi.fn();
  render(<TemplateDialog snippet={{ name: "status", command: "stat -- {{file}}" }} onRun={onRun} onCancel={vi.fn()} />);
  const run = screen.getByRole("button", { name: "当前终端运行" });
  expect(run.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("file"), { target: { value: "demo file" } });
  expect(onRun).not.toHaveBeenCalled();
  fireEvent.click(run);
  expect(onRun).toHaveBeenCalledWith("stat -- 'demo file'");
});

test("logging is opt-in and filters split ANSI/OSC sequences with bounded memory", () => {
  const start = vi.fn();
  render(<SessionTools current="tab" recording={null} onStart={start} onCancel={vi.fn()} />);
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "开始记录" }));
  expect(start).toHaveBeenCalledOnce();
  const log = new TerminalLog(15);
  for (const block of ["\x1b[31", "mtest\x1b[0m\r", "\n\x1b]52;c;", "secret\x1b", "\\safe"]) log.append(block);
  expect(log.text()).toBe("test\nsafe");
  log.append("0123456789ABCDEF");
  expect(log.text()).toBe("123456789ABCDEF");
  expect(log.truncated).toBe(true);
});
