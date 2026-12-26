import assert from "node:assert/strict";
import test from "node:test";
import { activeMonitorMetrics, defaultMonitorSettings, metricVisible } from "../src/lib/settings.ts";

test("alerts keep sampling when their cards are hidden or the workspace is in the background", () => {
  const settings = defaultMonitorSettings();
  settings.enabled = ["latency"];
  for (const [alertId, metric] of Object.entries({ cpu: "cpu", temp: "cpu", memory: "memory", gpu: "gpu", disk: "disk" })) {
    for (const [id, rule] of Object.entries(settings.alerts)) rule.enabled = id === alertId;
    assert.deepEqual(activeMonitorMetrics(settings, true), [metric]);
    assert.deepEqual(activeMonitorMetrics(settings, false), [metric]);
    assert.equal(metricVisible(settings, metric), false);
  }
});

test("visible details include their parent and only enabled alerts run in the background", () => {
  const settings = defaultMonitorSettings();
  settings.enabled = ["iowait", "interfaces", "latency"];
  for (const [id, rule] of Object.entries(settings.alerts)) rule.enabled = id === "temp" || id === "cpu";
  assert.deepEqual(new Set(activeMonitorMetrics(settings, true)), new Set(["cpu", "iowait", "net", "interfaces"]));
  assert.deepEqual(activeMonitorMetrics(settings, false), ["cpu"]);
  settings.alerts.cpu.enabled = false;
  settings.alerts.temp.enabled = false;
  assert.deepEqual(activeMonitorMetrics(settings, false), []);
  settings.enabled = ["latency"];
  assert.deepEqual(activeMonitorMetrics(settings, true), []);
});
