import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the release manifest only includes notes for the signed app version", () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "farink-manifest-"));
  const sig = join(dir, "test.sig");
  const url = "https://example.org/setup.exe";
  const manifest = (target) => execFileSync(process.execPath,
    ["tools/update-manifest.mjs", target, "windows-x86_64", url, sig], { encoding: "utf8", stdio: "pipe" });
  try {
    writeFileSync(sig, Buffer.from("trusted comment: fixture\tversion:" + version).toString("base64"));
    const release = JSON.parse(manifest(version));
    assert.equal(release.platforms["windows-x86_64"].url, url);
    const notes = readFileSync("CHANGELOG.md", "utf8").replaceAll("\r\n", "\n")
      .split("## " + version + "\n")[1].split("\n## ")[0].trim().replaceAll("**", "");
    assert.ok(notes.length);
    assert.equal(release.notes, notes);
    assert.throws(() => manifest("0.0.0"), /签名版本/);
  } finally {
    unlinkSync(sig);
    rmdirSync(dir);
  }
});
