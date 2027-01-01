import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SettingsPage } from "../src/pages/SettingsPage";
import { readMonitorSettings, readTerminalSettings } from "../src/lib/settings";
import { invoke } from "../src/lib/platform";

afterEach(cleanup);

vi.mock("../src/lib/platform", () => ({
  hasNativeHost: true, isHarmony: true, isMac: false, isTauri: false,
  getVersion: async () => "1.3.0", invoke: vi.fn(), writeText: vi.fn(),
}));

test("Harmony About shows the store, local version and privacy without a release download", async () => {
  render(<SettingsPage settings={readMonitorSettings()} terminalSettings={readTerminalSettings()}
    theme="dark" resolvedTheme="dark" updates={{ enabled: true }} connections={[]} alertHistory={[]} />);
  fireEvent.click(screen.getByRole("button", { name: "关于" }));
  expect(await screen.findByText("1.3.0")).toBeTruthy();
  expect(screen.getByText("华为应用市场")).toBeTruthy();
  expect(screen.getByRole("button", { name: "更新日志" })).toBeTruthy();
  expect(screen.getByText("隐私与权限说明")).toBeTruthy();
  expect(screen.queryByText(/GitHub 发布页|自动检查更新|自动下载更新|^检查更新$/)).toBeNull();
  fireEvent.change(screen.getByLabelText("搜索设置"), { target: { value: "华为应用市场" } });
  expect(screen.getByRole("button", { name: /软件更新/ })).toBeTruthy();
  expect(invoke).not.toHaveBeenCalled();
});

test("only selected primary monitor cards reorder, preserving inactive positions", () => {
  let settings = { ...readMonitorSettings(), enabled: ["cpu", "iowait", "npu"] };
  const change = vi.fn();
  const page = () => <SettingsPage settings={settings} terminalSettings={readTerminalSettings()}
    theme="dark" resolvedTheme="dark" connections={[]} alertHistory={[]} closeToBackground={false}
    onCloseToBackgroundChange={change} onChange={next => { settings = next; rerender(page()); }} />;
  const { container, rerender } = render(page());
  fireEvent.click(screen.getByRole("button", { name: "通用" }));
  fireEvent.click(screen.getByRole("switch", { name: "关闭窗口时在后台运行" }));
  expect(change).toHaveBeenCalledWith(true);
  fireEvent.click(screen.getByRole("button", { name: "监控" }));
  const labels = () => Array.from(container.querySelectorAll(".settings-order li > span"), n => n.textContent);
  expect(labels()).toEqual(["CPU", "昇腾 NPU"]);
  const oldOrder = settings.order;
  fireEvent.keyDown(screen.getByRole("button", { name: "调整昇腾 NPU的顺序" }), { key: "ArrowUp" });
  expect(labels()).toEqual(["昇腾 NPU", "CPU"]);
  expect(settings.order).toEqual(oldOrder.map(id => id === "cpu" ? "npu" : id === "npu" ? "cpu" : id));
  const toggle = () => fireEvent.click(screen.getByRole("checkbox", { name: "昇腾 NPU" }));
  toggle();
  expect(labels()).toEqual(["CPU"]);
  toggle();
  expect(labels()).toEqual(["昇腾 NPU", "CPU"]);
});
