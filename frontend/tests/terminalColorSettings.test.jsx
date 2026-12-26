import { useState } from "react";
import { afterEach, expect, test } from "vitest";
import { fireEvent, cleanup, render, screen } from "@testing-library/react";
import { TerminalColorSettings } from "../src/components/TerminalColorSettings";
import { readTerminalSettings, writeTerminalSettings } from "../src/lib/settings";
import { collectBackupPreferences, readBackupPreferences } from "../src/lib/configBackup";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function Settings({ theme = "dark" }) {
  const [settings, set] = useState(readTerminalSettings);
  return <TerminalColorSettings colors={settings.colors} theme={theme} onChange={(colors) => {
    set({ ...settings, colors });
    writeTerminalSettings({ ...settings, colors });
  }} />;
}

const button = (name) => screen.getByRole("button", { name });
const toggle = (name) => fireEvent.click(screen.getByRole("switch", { name }));

test("old preferences default to rich, switch restores selected mode and color scheme", () => {
  localStorage.setItem("farink.terminal", JSON.stringify({ copyOnSelect: true, autoReconnect: false }));
  const { rerender } = render(<Settings />);
  expect(button("丰富高亮").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("/v1/orders").style.color).toBeTruthy();
  const original = screen.getByText("ERROR").style.color;
  fireEvent.click(button("Dracula"));
  expect(screen.getByText("ERROR").style.color).not.toBe(original);
  fireEvent.click(button("重点高亮"));
  expect(screen.queryByText("/v1/orders")).toBeNull();
  expect(screen.getByText("tail").style.color).toBeTruthy();
  toggle("输入高亮");
  expect(screen.queryByText("tail")).toBeNull();
  toggle("终端颜色模式");
  expect(screen.queryByText("ERROR")).toBeNull();
  expect(screen.getByText("dev@web-01").style.color).toBeTruthy();
  expect(readTerminalSettings()).toMatchObject({
    autoReconnect: false, copyOnSelect: true, colors: { enabled: false, mode: "focus", input: false, scheme: "dracula" },
  });
  toggle("终端颜色模式");
  expect(button("重点高亮").getAttribute("aria-pressed")).toBe("true");
  expect(button("Dracula").getAttribute("aria-pressed")).toBe("true");
  const dark = screen.getByText("ERROR").style.color;
  rerender(<Settings theme="light" />);
  expect(screen.getByText("ERROR").style.color).not.toBe(dark);
});

test("keyword add, update, duplicate prevention, backup and removal", () => {
  render(<Settings />);
  const input = screen.getByLabelText("新关键词");
  fireEvent.change(input, { target: { value: " Cache " } });
  fireEvent.click(button("添加"));
  const color = screen.getByLabelText("调整 Cache 的颜色");
  fireEvent.change(color, { target: { value: "#ffaa33" } });
  expect(screen.getAllByText("Cache").every((el) => el.style.color === "rgb(255, 170, 51)")).toBe(true);
  fireEvent.change(input, { target: { value: "cache" } });
  expect(button("添加").disabled).toBe(true);
  const backup = readBackupPreferences(JSON.stringify({ version: 1, connections: [], preferences: collectBackupPreferences() }));
  expect(JSON.parse(backup.values.get("farink.terminal")).colors.keywords).toEqual([{ text: "Cache", color: "#ffaa33" }]);
  fireEvent.click(button("删除关键词 Cache"));
  expect(readTerminalSettings().colors.keywords).toEqual([]);
  expect(button("添加").disabled).toBe(false);
});
