import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FolderSync } from "../src/components/FolderSync";
import { DraftExport } from "../src/components/DraftExport";
import { invoke } from "../src/lib/platform";
import { setLanguage } from "../src/lib/i18n";

vi.mock("../src/lib/platform", () => ({ invoke: vi.fn(), isHarmony: false }));

const click = (name) => fireEvent.click(screen.getByRole("button", { name }));
beforeEach(() => {
  invoke.mockReset();
  localStorage.clear();
});
afterEach(() => { cleanup(); setLanguage("zh-CN"); });

test("sync preview only reads until explicit changes and overwrite confirmation", async () => {
  const onQueue = vi.fn();
  invoke.mockImplementation(async (command, { path }) => {
    if (!["list_remote_dir", "list_local_dir"].includes(command)) throw new Error(command);
    return { path, entries: [{ path: path + "/a", name: "a", kind: "file", size: path === "/local" ? 1 : 2, modified: 90 }] };
  });
  render(<FolderSync request={{ sessionId: "link", direction: "up", local: "/local", remote: "/remote" }}
    onBack={() => {}} onQueue={onQueue} />);
  expect(invoke).not.toHaveBeenCalled();
  click("开始比较");
  const check = await screen.findByRole("checkbox", { name: /内容不同/ });
  expect(check.checked).toBe(false);
  fireEvent.click(check);
  click("开始同步");
  expect(onQueue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("checkbox", { name: /确认覆盖/ }));
  click("开始同步");
  expect(onQueue).toHaveBeenCalledWith("up", [expect.objectContaining({
    file: expect.objectContaining({ conflict: "overwrite", expectedTarget: { size: 2, modified: 90 } }),
  })]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("offline export preserves line endings and the BOM, and never submits to the server", async () => {
  const notify = vi.fn();
  invoke.mockImplementation(async (command) => command === "list_local_roots" ? [
    { name: "Downloads", path: "C:\\Downloads", kind: "downloads" },
  ] : "C:\\Downloads\\app.draft.ini");
  render(<DraftExport sessionId={null} path="/app.ini" draft={{ text: "a\nb", base: { text: "\ufeffx\r\ny" } }} onNotify={notify} />);
  expect(screen.getByRole("button", { name: "另存远程副本" }).disabled).toBe(true);
  click("导出到本机");
  await screen.findByDisplayValue("C:\\Downloads");
  click("导出到本机");
  await waitFor(() => expect(notify).toHaveBeenCalled());
  expect(invoke).toHaveBeenLastCalledWith("export_draft", {
    directory: "C:\\Downloads", name: "app.draft.ini", content: "\ufeffa\r\nb",
  });
});

test("remote Save As keeps the draft when a name collides and uses only the create command", async () => {
  setLanguage("en");
  invoke.mockRejectedValueOnce(new Error("Already exists")).mockResolvedValueOnce(null);
  const onSaved = vi.fn();
  render(<DraftExport sessionId="link" path="/etc/app.conf" draft={{ text: "new", base: { text: "old" } }}
    onNotify={() => {}} onSaved={onSaved} />);
  click("Save remote copy");
  click("Save remote copy");
  await screen.findByText("Already exists");
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "File name" }), { target: { value: "another.conf" } });
  click("Save remote copy");
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith("/etc/another.conf"));
  expect(invoke.mock.calls.map(([name]) => name)).toEqual(["create_remote_text", "create_remote_text"]);
});
