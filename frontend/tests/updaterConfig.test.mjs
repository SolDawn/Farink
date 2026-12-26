import assert from "node:assert/strict";
import test from "node:test";
import { updaterConfig } from "../../tools/updater-config.mjs";

const github = "https://github.com/SolDawn/Farink/releases/latest/download/latest.json";
const windows = updaterConfig("build", "win32", {});
const { pubkey } = windows.plugins.updater;

test("ordinary Windows builds receive signed updates without a publisher secret", () => {
  assert.deepEqual(windows.plugins.updater.endpoints, [github]);
  assert.match(Buffer.from(pubkey, "base64").toString(), /minisign public key/);
  assert.equal(windows.plugins.updater.requireSignedVersion, true);
  assert.equal(windows.bundle.createUpdaterArtifacts, false);
  assert.deepEqual(updaterConfig("bundle", "win32", {}), windows);
});

test("development, unconfigured macOS and opted-out builds never check GitHub", () => {
  for (const config of [
    updaterConfig("dev", "win32", {}),
    updaterConfig("build", "darwin", {}),
    updaterConfig("build", "win32", { FARINK_UPDATE_DISABLED: "1" }),
  ]) {
    assert.deepEqual(config.plugins.updater.endpoints, []);
    assert.equal(config.plugins.updater.pubkey, "");
    assert.equal(config.bundle.createUpdaterArtifacts, false);
  }
});

test("official publishers cannot omit signing, change trust or send an updater to another source", () => {
  const env = {
    FARINK_OFFICIAL_RELEASE: "1", FARINK_UPDATE_ENDPOINT: github,
    FARINK_UPDATE_PUBLIC_KEY: pubkey, TAURI_SIGNING_PRIVATE_KEY: "test-only",
  };
  const config = updaterConfig("build", "win32", env);
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.ok(!JSON.stringify(config).includes("test-only"));
  for (const override of [
    { TAURI_SIGNING_PRIVATE_KEY: "" }, { FARINK_UPDATE_PUBLIC_KEY: "unexpected" },
    { FARINK_UPDATE_ENDPOINT: "https://example.org/latest.json" }, { FARINK_UPDATE_DISABLED: "1" },
  ]) {
    assert.throws(() => updaterConfig("build", "win32", { ...env, ...override }));
  }
});

test("a partial or insecure custom configuration cannot silently use the official channel", () => {
  assert.throws(() => updaterConfig("build", "win32", { FARINK_UPDATE_PUBLIC_KEY: pubkey }));
  for (const endpoint of ["http://example.org", "https://user@example.org", "https://example.org/#x"]) {
    assert.throws(() => updaterConfig("dev", "win32", {
      FARINK_UPDATE_PUBLIC_KEY: pubkey, FARINK_UPDATE_ENDPOINT: endpoint,
    }));
  }
});
