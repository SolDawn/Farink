import assert from "node:assert/strict";
import test from "node:test";
import { createTransferWorkspaces, summarizeTransfers } from "../src/lib/transferWorkspaces.ts";

test("updating or closing one workspace keeps the other workspace's transfer queue", () => {
  const workspaces = createTransferWorkspaces();
  const first = { id: "a", name: "A", connected: true, queue: () => ({ tasks: [{ id: 1, status: "running" }] }) };
  const second = { id: "b", name: "B", connected: true, queue: () => ({ tasks: [{ id: 1, status: "error" }] }) };
  const changes = [];
  const unsubscribe = workspaces.subscribe(() => changes.push(workspaces.getSnapshot()));
  workspaces.set(first.id, first);
  workspaces.set(second.id, second);
  workspaces.set(first.id, { ...first, connected: false });

  assert.deepEqual(workspaces.getSnapshot().map(({ id, connected, queue }) => [id, connected, queue().tasks[0].status]),
    [["a", false, "running"], ["b", true, "error"]]);
  assert.equal(changes[1][0].connected, true);

  workspaces.set(first.id, null);
  assert.deepEqual(workspaces.getSnapshot(), [second]);
  unsubscribe();
  workspaces.set(second.id, null);
  assert.equal(changes.length, 4);
});

test("transfer badge distinguishes running, waiting, successful, and failed tasks", () => {
  const summary = (...statuses) => summarizeTransfers(statuses.map((status) => ({ status })));
  assert.deepEqual(summary("running", "running", "queued", "done", "error"), {
    running: 2, waiting: 1, done: 1, failed: 1, badge: { state: "running", count: 2 },
  });
  assert.deepEqual(summary("paused", "queued", "done").badge, { state: "waiting", count: 2 });
  assert.deepEqual(summary("done", "done", "cancelled").badge, { state: "done", count: 2 });
  assert.equal(summary("done", "error").badge, null);
  assert.equal(summary("cancelled").badge, null);
  assert.equal(summary().badge, null);
});
