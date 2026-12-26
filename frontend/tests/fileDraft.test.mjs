import test from "node:test";
import assert from "node:assert/strict";
import { editableText, editorText, encodeEditorText, freshDraft, receiveFile } from "../src/lib/fileDraft.ts";

const file = (text, flags = {}) => ({
  path: "/etc/config", binary: false, lossy: false, truncated: false,
  text, size: Buffer.byteLength(text), ...flags,
});

test("editing preserves the BOM, final newline, and uniform or mixed line endings", () => {
  for (const separator of ["\r\n", "\r", "\n"]) {
    const original = `\uFEFFfirst${separator}last${separator}`;
    assert.equal(encodeEditorText(editorText(original).replace("first", "changed"), original),
      `\uFEFFchanged${separator}last${separator}`);
  }
  const mixed = "\uFEFFone\r\ntwo\nthree\rfour";
  assert.equal(encodeEditorText(editorText(mixed), mixed), mixed);
  assert.equal(encodeEditorText("one\nfixed\nthree\nfour", mixed), "\uFEFFone\r\nfixed\nthree\rfour");
  assert.equal(encodeEditorText("one\nthree\nfour", mixed), "\uFEFFone\r\nthree\rfour");
});

test("rechecking the server preserves edits, detects conflicts, and recognizes completed writes", () => {
  const current = { ...freshDraft(file("before\r\n")), text: "after\n" };
  assert.equal(receiveFile(current, file("before\r\n")).text, "after\n");
  const conflict = receiveFile(current, file("remote\r\n"));
  assert.equal(conflict.remote.text, "remote\r\n");
  assert.equal(conflict.base.text, "before\r\n");
  assert.equal(conflict.text, "after\n");
  assert.deepEqual(receiveFile(conflict, file("after\r\n")), freshDraft(file("after\r\n")));
  assert.equal(receiveFile(freshDraft(file("first")), file("latest")).text, "latest");
});

test("incomplete or undecodable remote versions remain read-only and preserve the user's draft", () => {
  const pending = { ...freshDraft(file("a")), text: "b" };
  for (const flag of ["binary", "lossy", "truncated"]) {
    const remote = file("b", { [flag]: true });
    assert.equal(editableText(remote), false);
    const result = receiveFile(pending, remote);
    assert.equal(result.remote, remote);
    assert.equal(result.base.text, "a");
    assert.equal(result.text, "b");
  }
});
