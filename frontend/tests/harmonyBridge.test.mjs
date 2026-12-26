import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

test("a resumed reader replaces the old poll and releases the final native batch", async () => {
  const requests = [];
  const timers = new Map();
  let nextTimer = 0;
  globalThis.window = Object.assign(new EventTarget(), {
    FarinkNative: {
      request(id, payload) {
        requests.push({ id, ...JSON.parse(payload) });
      },
    },
    setTimeout(callback) {
      const id = ++nextTimer;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });

  try {
    const { readTerminalEvents, stopTerminalEvents } = await import("../src/lib/harmonyBridge.ts");
    const received = [];
    readTerminalEvents("session", (event) => received.push(event));
    const [first] = requests;
    const oldTimeout = timers.get(1);

    window.farinkNativeResume();
    assert.equal(timers.has(1), false);
    oldTimeout();
    window.farinkNativeReply(first.id, { ok: true, value: { events: [
      { sequence: 1, event: { type: "data", data: "stale" } },
    ] } });
    await setImmediate();
    assert.equal(requests.length, 2);
    assert.deepEqual(received, []);

    const data = { type: "data", data: "before exit" };
    const closed = { type: "closed", dropped: false, message: "ended" };
    window.farinkNativeReply(requests[1].id, { ok: true, value: { events: [
      { sequence: 1, event: data }, { sequence: 2, event: closed },
    ] } });
    await setImmediate();
    assert.deepEqual(received, [data, closed]);
    assert.equal(requests[2].command, "close_session");
    window.farinkNativeReply(requests[2].id, { ok: true, value: null });
    window.farinkNativeResume();
    assert.equal(requests.length, 3);

    readTerminalEvents("manual", (event) => received.push(event));
    stopTerminalEvents("manual");
    window.farinkNativeReply(requests[3].id, { ok: true, value: { events: [
      { sequence: 1, event: data },
    ] } });
    await setImmediate();
    assert.equal(requests.length, 4);
    const { harmonyPoll } = await import("../src/lib/harmonyBridge.ts");
    for (const command of ["read_workspace_link", "read_monitor"]) {
      const poll = harmonyPoll(command, { sequence: 8 });
      const stale = requests.at(-1);
      window.farinkNativeResume();
      await setImmediate();
      const resumed = requests.at(-1);
      assert.notEqual(stale.id, resumed.id);
      assert.deepEqual(resumed.args, { sequence: 8 });
      window.farinkNativeReply(stale.id, { ok: true, value: "stale" });
      window.farinkNativeReply(resumed.id, { ok: true, value: "fresh" });
      assert.equal(await poll, "fresh");
      const count = requests.length;
      window.farinkNativeResume();
      assert.equal(requests.length, count);
    }
    assert.deepEqual(received, [data, closed]);
    assert.equal(timers.size, 0);
  } finally {
    delete globalThis.window;
  }
});
