import assert from "node:assert/strict";
import test from "node:test";
import { compareLines, lineMarks } from "../src/lib/fileDiff.ts";
import { filterLog } from "../src/lib/logFilter.ts";
import { pendingTransferStarted, pendingUploadSources, readPendingTransfers, removePendingTransfer, savePendingTransfer } from "../src/lib/transferRecovery.ts";

test("diff anchors additions, removals and replacements to the correct side", () => {
  const { differences, limited } = compareLines("start\nnew\ncommon\nend\nadded\n", "start\nold\ncommon\ndeleted\nend\n");
  assert.equal(limited, false);
  assert.deepEqual(lineMarks(differences, "local"), [
    { start: 2, end: 3, mark: "changed" }, { start: 5, end: 6, mark: "added" },
  ]);
  assert.deepEqual(lineMarks(differences, "remote"), [
    { start: 2, end: 3, mark: "changed" }, { start: 4, end: 5, mark: "removed" },
  ]);
  assert.equal(compareLines("same\n", "same\n").differences.length, 0);
  const large = compareLines("new\n".repeat(1200), "old\n".repeat(1200));
  assert.equal(large.limited, true);
  assert.equal(large.differences[0].local.count, 1200);
});

test("log filters combine case-insensitive text with the structured severity", () => {
  const text = '{"level":"WARNING","message":"db refused"}\n{"severity":"warn","message":"queue full"}\n{"level":"INFO","message":"db ready"}\n{"level":"WARN"';
  assert.deepEqual(filterLog(text, "DB", "warn", true), {
    text: '{"level":"WARNING","message":"db refused"}', count: 1, total: 4,
  });
  assert.deepEqual(filterLog("[ERROR] DB down\n[INFO] ERROR counter=2\n", "db", "error", false), {
    text: "[ERROR] DB down\n", count: 1, total: 2,
  });
});

test("transfer records keep the restart token and progress under the original workspace", () => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return storage.size; },
    key: (index) => [...storage.keys()][index] ?? null,
    setItem: (key, value) => storage.set(key, value),
    getItem: (key) => storage.get(key) ?? null,
    removeItem: (key) => storage.delete(key),
  } });
  try {
    const item = {
      token: crypto.randomUUID(), name: "archive.bin", destination: "local:D:/test",
      file: { direction: "down", source: { path: "/archive.bin", size: 160, modified: 42 }, directory: "D:/test", conflict: "reject" },
      started: true, createdAt: 1, transferred: 40,
    };
    savePendingTransfer("host-a", item);
    assert.deepEqual(readPendingTransfers("host-a"), [item]);
    const checked = { ...item, file: { ...item.file, conflict: "overwrite",
      source: { ...item.file.source, sha256: "a".repeat(64) },
      expectedTarget: { size: 160, modified: 42, sha256: "b".repeat(64) } } };
    savePendingTransfer("sync", checked);
    assert.deepEqual(readPendingTransfers("sync"), [checked]);
    for (const expectedTarget of [null, {}, { size: -1, modified: 42 }, { size: 160, modified: "invalid" }]) {
      savePendingTransfer("sync", { ...checked, file: { ...checked.file, expectedTarget } });
      assert.deepEqual(readPendingTransfers("sync"), []);
    }
    checked.file.source.sha256 = "invalid";
    savePendingTransfer("sync", checked);
    assert.deepEqual(readPendingTransfers("sync"), []);
    removePendingTransfer("sync", checked.token);
    assert.deepEqual(readPendingTransfers("host-b"), []);
    const source = "/sandbox/.farink-cache/drop-example/item/report.log";
    const upload = { ...item, file: { ...item.file, direction: "up", source: { ...item.file.source, path: source } } };
    savePendingTransfer("host-b", { ...upload, started: false });
    assert.equal(pendingTransferStarted("host-b", item.token), false);
    savePendingTransfer("host-b", upload);
    assert.equal(pendingTransferStarted("host-b", item.token), true);
    savePendingTransfer("host-c", upload);
    assert.deepEqual(pendingUploadSources(), new Set([source]));
    removePendingTransfer("host-b", item.token);
    assert.equal(pendingTransferStarted("host-b", item.token), undefined);
    assert.deepEqual(pendingUploadSources(), new Set([source]));
    removePendingTransfer("host-c", item.token);
    assert.deepEqual(pendingUploadSources(), new Set());
    storage.set('farink.transfer.v1."host-b":bad', "{");
    assert.equal(pendingUploadSources(), null);
    removePendingTransfer("host-a", item.token);
    assert.deepEqual(readPendingTransfers("host-a"), []);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});
