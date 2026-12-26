import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "jsonc-parser";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const harmony = path => parse(read("apps/harmonyos-desktop/" + path));

test("desktop shells and the shared page ship the same Farink identity", () => {
  const desktop = JSON.parse(read("apps/universal-desktop/src-tauri/tauri.conf.json"));
  const { app } = harmony("AppScope/app.json5");
  assert.equal(desktop.productName, "Farink");
  assert.equal(desktop.identifier, "dev.farink.desktop");
  assert.equal(desktop.app.windows.find(w => w.label === "main").title, desktop.productName);
  assert.equal(app.bundleName, desktop.identifier);
  assert.equal(app.versionName, desktop.version);
  assert.equal(app.versionName, JSON.parse(read("package.json")).version);
  assert.equal(read("frontend/index.html").match(/<title>(.*?)<\/title>/)?.[1], desktop.productName);

  const { module } = harmony("entry/src/main/module.json5");
  const main = module.abilities.find(a => a.name === module.mainElement);
  for (const [scope, label] of [["AppScope", app.label], ["entry/src/main", main.label]]) {
    const resources = harmony(scope + "/resources/base/element/string.json").string;
    const resource = resources.find(item => "$string:" + item.name === label);
    assert.equal(resource?.value, desktop.productName, scope);
  }
});
