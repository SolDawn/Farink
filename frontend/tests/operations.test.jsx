import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Operations } from "../src/components/Operations";
import { SavedWorkspace } from "../src/components/SavedWorkspace";
import { compareLines } from "../src/components/FileComparison";
import { DirectorySearchDialog } from "../src/components/DirectorySearchDialog";
import { defaultDirectoryFilter } from "../src/lib/directoryFilter";
import { invoke } from "../src/lib/platform";
vi.mock("../src/lib/platform", () => ({ invoke: vi.fn(), writeText: vi.fn() }));
beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
});
afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks(); });
const click = name => fireEvent.click(screen.getByRole("button", { name }));

test("compare files preserves inserted and removed lines and bounds the diff", () => {
  expect(compareLines("a\nb\nc", "a\nx\nc")).toEqual({ start: 2, lines: [
    { kind: "removed", text: "b" }, { kind: "added", text: "x" },
  ] });
  expect(compareLines("a", "a").lines).toEqual([]);
  expect(compareLines("a", "a\n").lines[0].kind).toBe("added");
  expect(() => compareLines("1\n".repeat(2500), "2\n".repeat(2500))).toThrow();
});

test("Docker changes require an explicit second confirmation and use full ID", async () => {
  const id = "b".repeat(64);
  invoke.mockResolvedValueOnce("Host\tdev").mockResolvedValueOnce(id + "\tserver\tweb\trunning\tUp")
    .mockResolvedValueOnce(id).mockResolvedValueOnce("");
  render(<Operations sessionId="ssh" host="dev" />);
  await screen.findByText("Host");
  click("容器");
  await screen.findByText("server");
  click("停止容器");
  expect(invoke).toHaveBeenCalledTimes(2);
  click("取消");
  click("停止容器");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "停止容器" }));
  await screen.findByText("没有可显示的数据");
  expect(invoke.mock.calls[2][1]).toEqual({ sessionId: "ssh", action: "stop", target: id, query: "" });
  expect(invoke.mock.calls[3][1].action).toBe("containers");
});

test("AI environments only load requested environment package lists", async () => {
  invoke.mockResolvedValueOnce("Host\tdev").mockResolvedValueOnce("Conda\tproject").mockResolvedValueOnce("torch=2.8");
  render(<Operations sessionId="ssh" host="dev" />);
  await screen.findByText("Host");
  click("AI 环境");
  await screen.findByText("project");
  click("环境软件包");
  await screen.findByText("torch=2.8");
  expect(invoke.mock.calls.at(-1)[1].target).toBe("project");
});

test("workspace stores only IDs, filters out active hosts and accepts explicit selection", () => {
  const hosts = ["a","b"].map(id => ({id, host: id + ".test", username:"admin", port:22, name:id}));
  const restore = vi.fn();
  const { rerender } = render(<SavedWorkspace sessions={hosts} connections={hosts} restore={restore} />);
  click("工作区");
  click(/保存当前主机列表/);
  expect(localStorage.getItem("farink.workspace.group")).toBe('["a","b"]');
  rerender(<SavedWorkspace sessions={[hosts[0]]} connections={hosts} restore={restore} />);
  click(/恢复工作区/);
  expect(restore).toHaveBeenCalledWith([hosts[1]]);
});

test("content search honors directory filters and preserves unusual paths", async () => {
  invoke.mockResolvedValueOnce("/src/a b\0/src/.cache/z\0/src/.env\0");
  render(<DirectorySearchDialog root="/src" sessionId="ssh" filter={defaultDirectoryFilter()} onOpen={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value:"hello" } });
  click("搜索");
  await screen.findByText("a b");
  expect(screen.queryByText("z")).toBeNull();
  expect(screen.getByText(".env")).toBeTruthy();
});
