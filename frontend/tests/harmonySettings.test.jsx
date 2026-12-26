import { expect, test, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SettingsPage } from "../src/pages/SettingsPage";
import { readMonitorSettings, readTerminalSettings } from "../src/lib/settings";
import { invoke } from "../src/lib/platform";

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
