import assert from "node:assert/strict";
import test from "node:test";
import { detectPreviewFormat, firstInvalidJsonLine } from "../src/lib/fileFormat.ts";
import { sourceIndent } from "../src/lib/fileIndent.ts";

test("recognizes remote configurations and scripts using the name or shebang", () => {
  for (const [path, text, expected] of [
    ["/srv/.env.production", "", "env"], ["Dockerfile.dev", "", "dockerfile"],
    ["api.service", "", "ini"], ["/etc/nginx/sites-enabled/example.org", "", "nginx"],
    [".gitconfig", "", "ini"], ["config.YML", "", "yaml"], ["Cargo.lock", "", "toml"],
    ["/root/.ssh/config", "", "openssh"], ["/etc/ssh/sshd_config.d/banner.conf", "", "openssh"],
    ["script", "#!/usr/bin/env -S python3 -u\n", "python"], ["start", "#!/bin/dash", "bash"],
    ["folder.with.dots/unknown", "echo /bin/sh", "text"], ["Makefile", "", "makefile"],
    ["CHANGELOG.md", "", "markdown"], ["schema.sql", "", "sql"], ["vite.config.mts", "", "typescript"],
    ["events.JSONL", "", "jsonl"], ["training.ndjson", "", "jsonl"], ["events.json", "", "json"],
  ]) assert.equal(detectPreviewFormat(path, text), expected, path);
});

test("validates JSON Lines one record at a time and ignores a cut-off final record", () => {
  assert.equal(firstInvalidJsonLine('{"id":9007199254740993}\r\n[1,2]\r\ntrue\r\nnull', false), null);
  assert.equal(firstInvalidJsonLine('{"id":1}\n', false), null);
  assert.equal(firstInvalidJsonLine('{"id":1}\n\ntrue\n', false), 2);
  assert.equal(firstInvalidJsonLine('{"id":1}\n{"id":', true), null);
  assert.equal(firstInvalidJsonLine('{"id":1}\n{"id":', false), 2);
  assert.equal(firstInvalidJsonLine('not JSON\n{"id":', true), 1);
});

test("Tab indents or outdents only the selected lines and preserves the selection", () => {
  const apply = (text, start, end, unit, outdent) => {
    const change = sourceIndent(text, start, end, unit, outdent);
    return change && [text.slice(0, change.from) + change.insert + text.slice(change.to), change.start, change.end];
  };
  assert.deepEqual(apply("a\nb\nc", 0, 4, "  ", false), ["  a\n  b\nc", 2, 8]);
  assert.deepEqual(apply("  a\n  b\nc", 2, 8, "  ", true), ["a\nb\nc", 0, 4]);
  assert.deepEqual(apply("\tcmd", 2, 2, "\t", true), ["cmd", 1, 1]);
  assert.deepEqual(apply("xyz", 1, 1, "\t", false), ["x\tyz", 2, 2]);
  assert.equal(apply("xyz", 1, 1, "\t", true), null);
});
