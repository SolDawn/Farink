import { afterEach, expect, test } from "vitest";
import { getLanguage, setLanguage, tr } from "../src/lib/i18n";
import { english } from "../src/lib/en";
import { describeError } from "../src/lib/error";
import { collectBackupPreferences, readBackupPreferences, restoreBackupPreferences } from "../src/lib/configBackup";

afterEach(() => {
  setLanguage("zh-CN");
  localStorage.clear();
});

test("all messages preserve interpolation slots and user text stays literal", () => {
  const slots = (text) => (text.match(/\{\d+\}/g) ?? []).sort();
  const broken = Object.keys(english).filter(key =>
    !english[key].trim() || slots(english[key]).join() !== slots(key).join());
  expect(broken).toEqual([]);
  setLanguage("en");
  expect(tr("编辑 {0}", "设置 {1} $&")).toBe("Edit 设置 {1} $&");
  expect(tr("最近 {0} 次", 120)).toBe("Last 120");
  expect(describeError({ code: "ssh", message: "SSH 连接超时", detail: "server: 原文" }))
    .toMatchObject({ code: "ssh", message: "SSH connection timed out", detail: "server: 原文" });
});

test("backups accept only explicit language choices and preserve compatibility", () => {
  setLanguage("en");
  const preferences = collectBackupPreferences();
  const parse = () => readBackupPreferences(JSON.stringify({ version: 1, connections: [], preferences }));
  expect(preferences.settings["farink.language"]).toBe("en");
  setLanguage("zh-CN");
  restoreBackupPreferences(parse());
  expect(getLanguage()).toBe("en");
  preferences.settings["farink.language"] = "system";
  expect(parse).toThrow();
  delete preferences.settings["farink.language"];
  restoreBackupPreferences(parse());
  expect(getLanguage()).toBe("en");
});
