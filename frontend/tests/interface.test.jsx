import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectionsPage } from "../src/pages/ConnectionsPage";
import { TrendChart } from "../src/components/TrendChart";
import { CommandBroadcast } from "../src/components/CommandBroadcast";
import { invoke } from "../src/lib/platform";
import { uploadExclusions } from "../src/lib/preferences";

vi.mock("../src/lib/platform", () => ({ invoke: vi.fn(), writeText: vi.fn(), isHarmony: false }));
beforeEach(() => {
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const entries = Array.from({ length: 3000 }, (_, i) => ({
  id: "host" + i, sshAlias: "host" + i, name: "host" + i, username: "demo", host: "example.test", port: 22,
  group: i % 2 ? "cloud" : "office", note: i === 1 ? "#dev" : "",
}));
const home = (connections, extra) => render(<ConnectionsPage connections={connections} sessions={[]} recent={[]}
  failures={{}} closingIds={new Set()} links={{}} onNotify={vi.fn()} {...extra} />);
const click = (name) => fireEvent.click(screen.getByRole("button", { name }));

test("home keeps large lists bounded and resets the viewport when filtering", () => {
  home(entries);
  const viewport = document.querySelector(".conn-list");
  expect(document.querySelectorAll(".conn-row").length).toBeLessThan(35);
  fireEvent.scroll(viewport, { target: { scrollTop: 59 * 2989 } });
  expect(screen.getByRole("button", { name: "连接 host2999" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("搜索连接"), { target: { value: "#dev" } });
  expect(document.querySelectorAll(".conn-row")).toHaveLength(1);
  expect(viewport.scrollTop).toBe(0);
  fireEvent.change(screen.getByLabelText("搜索连接"), { target: { value: "" } });
  click("卡片视图");
  fireEvent.scroll(viewport, { target: { scrollTop: 182 * 2994 } });
  expect(screen.getByRole("button", { name: "连接 host2999" })).toBeTruthy();
  expect(document.querySelectorAll(".conn-row").length).toBeLessThan(35);
});

test("card tags filter and group folding persists", () => {
  home(entries.slice(0, 4));
  click("卡片视图");
  click("#dev");
  expect(document.querySelectorAll(".conn-card")).toHaveLength(1);
  fireEvent.change(screen.getByLabelText("搜索连接"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("连接排序"), { target: { value: "group" } });
  click(/office 2/);
  expect(screen.queryByRole("button", { name: "连接 host0" })).toBeNull();
  expect(JSON.parse(localStorage.getItem("farink.collapsed"))).toContain("office");
  expect(localStorage.getItem("farink.connectionView")).toBe("cards");
});

test("restore sends the reviewed profile and reloads the home registry", async () => {
  invoke.mockResolvedValueOnce([entries[0]]).mockResolvedValueOnce(null);
  const reload = vi.fn(async () => {});
  home([], { onRestore: reload });
  click("已隐藏");
  fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("restore_connection", { original: entries[0] });
  expect(screen.getByText("暂无隐藏的连接")).toBeTruthy();
});

test("charts show actual samples and support keyboard inspection in expanded mode", () => {
  render(<TrendChart title="CPU" color="blue" values={[12, 72]} times={[1000, 8000]} />);
  click(/点击放大/);
  const chart = screen.getByRole("button", { name: /左右键/ });
  fireEvent.keyDown(chart, { key: "ArrowLeft" });
  expect(chart.textContent).toContain("12.0%");
  click("关闭");
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("partial command delivery is explicit and cannot be sent twice", async () => {
  const targets = [1, 2].map((id) => ({ id, title: "tab " + id, session: "s",
    control: { promptSession: () => "s", run: vi.fn(async () => { if (id === 2) throw new Error("offline"); }) } }));
  render(<CommandBroadcast host="demo" targets={targets} onClose={vi.fn()} onNotify={vi.fn()} />);
  screen.getAllByRole("checkbox").forEach((item) => fireEvent.click(item));
  fireEvent.change(screen.getByLabelText("单行命令"), { target: { value: "pwd" } });
  click("核对命令与终端");
  await act(async () => click("确认发送到 2 个终端"));
  expect(screen.getByText("#1 已发送")).toBeTruthy();
  expect(screen.getByText("#2 发送失败")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /确认发送/ })).toBeNull();
});

test("upload exclusions stay opt-in and normalize punctuation", () => {
  expect(uploadExclusions()).toEqual([]);
  localStorage.setItem("farink.uploadExclusions", " .git, *.log，node_modules, .git, ");
  expect(uploadExclusions()).toEqual([".git", "*.log", "node_modules"]);
});
