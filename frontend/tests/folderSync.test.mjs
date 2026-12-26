import assert from "node:assert/strict";
import test from "node:test";
import { compareFolders, syncFile } from "../src/lib/folderSync.ts";

const entry = (path, size = 1, kind = "file") => ({ path, name: path.split("/").pop(), size, kind, modified: 7 });
const plan = (directories, overrides = {}) => compareFolders({
  local: "/local", remote: "/remote", direction: "up", caseInsensitive: true,
  exclusions: ["*.log", ".git"], signal: new AbortController().signal,
  list: async (_remote, path) => ({ path, entries: directories[path] }),
  checksum: async () => "a".repeat(64), ...overrides,
});

test("folder comparison verifies same-size content and only queues source-side differences", async () => {
  const result = await plan({
    "/local": [entry("/local/debug.log"), entry("/local/new"), entry("/local/sub", 0, "dir")],
    "/remote": [entry("/remote/keep"), entry("/remote/sub", 0, "dir")],
    "/local/sub": [entry("/local/sub/a"), entry("/local/sub/b")],
    "/remote/sub": [entry("/remote/sub/a"), entry("/remote/sub/b")],
  }, { checksum: async (_remote, path) => path === "/remote/sub/b" ? "b".repeat(64) : "a".repeat(64) });
  assert.equal(result.identical, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.changes.map((r) => [r.relative, r.status]), [["new", "add"], ["sub/b", "replace"]]);
  const file = syncFile(result.changes[1], "up", []);
  assert.equal(file.directory, "/remote/sub");
  assert.equal(file.conflict, "overwrite");
  assert.deepEqual(file.expectedTarget, { size: 1, modified: 7, sha256: "b".repeat(64) });
  assert.equal(file.source.sha256, "a".repeat(64));
  assert.equal(syncFile(result.changes[0], "up", []).conflict, "reject");
});

test("download comparison blocks mismatched kinds, duplicated names and links, never silently accepts failed checksums", async () => {
  const result = await plan({
    "/local": [entry("/local/test", 0, "dir"), entry("/local/large")],
    "/remote": [entry("/remote/test"), entry("/remote/A"), entry("/remote/a"),
      entry("/remote/link", 1, "link"), entry("/remote/large"), entry("/remote/new", 0, "dir"),
      entry("/remote/pipe", 0, "special"), entry("/remote/.farink-cache", 0, "dir"),
      entry("/remote/.farink-3103cd27-63e8-47a1-93a7-dfe5373ecf2a.part")],
  }, { direction: "down", checksum: async () => { throw new Error("timeout"); } });
  assert.deepEqual(result.changes.map((r) => r.status), ["blocked", "blocked", "blocked", "blocked", "unknown", "add", "blocked"]);
  assert.equal(result.skipped, 2);
  assert.throws(() => syncFile(result.changes[0], "down", []));
  const folder = syncFile(result.changes[5], "down", []);
  assert.equal(folder.folder, true);
  assert.equal(folder.conflict, "reject");
  assert.equal(folder.directory, "/local");
});

test("an aborted or over-limit comparison does not return a partial plan", async () => {
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(plan({}, { signal: abort.signal }), { name: "AbortError" });
  await assert.rejects(plan({ "/local": new Array(5001), "/remote": [] }), /folder-limit/);
});
