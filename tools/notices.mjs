// Build a lazy-loaded, offline license catalog from the installed packages.
// Absolute registry paths and local usernames must never enter this file.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const harmony = process.argv[2] === "harmonyos";
const native = harmony ? "apps/harmonyos-desktop/native" : "apps/universal-desktop/src-tauri";
const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)[1].trim();
const target = harmony ? "aarch64-unknown-linux-ohos" : process.env.CARGO_BUILD_TARGET || host;
const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n").replaceAll("\0", "").trim();
const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1",
  "--filter-platform", target, "--manifest-path", join(root, native, "Cargo.toml")],
  { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }));
const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
const runtime = new Set([metadata.resolve.root]);
for (const id of runtime) {
  for (const dependency of nodes.get(id).deps) {
    if (dependency.dep_kinds.some(kind => !kind.kind)) runtime.add(dependency.pkg);
  }
}
const groups = new Map();
const missing = [];
// Some crates only publish the license file at the repository root.
const licenseFiles = {
  "webview2-com": "webview2-rs", "webview2-com-macros": "webview2-rs",
  "webview2-com-sys": "webview2-rs", "alloc-stdlib": "rust-alloc-no-stdlib",
  "clipboard-win": "clipboard-win", "selectors": "MPL-2.0",
  "napi-derive-backend-ohos": "ohos-rs", "napi-derive-ohos": "ohos-rs",
  "napi-ohos": "ohos-rs", "napi-sys-ohos": "ohos-rs",
  // objc2 publishes a workspace-wide LICENSE.md. Include the MIT terms it links to.
  "block2": "objc2", "dispatch2": "objc2", "objc2": "objc2",
  "objc2-app-kit": "objc2", "objc2-core-foundation": "objc2", "objc2-core-graphics": "objc2",
  "objc2-encode": "objc2", "objc2-exception-helper": "objc2", "objc2-foundation": "objc2",
  "objc2-io-surface": "objc2", "objc2-osa-kit": "objc2", "objc2-quartz-core": "objc2",
  "objc2-web-kit": "objc2",
};
function append(label, text) {
  if (!groups.has(text)) groups.set(text, new Set());
  groups.get(text).add(label);
}
function record(name, version, license, directory, origin, file) {
  const entries = readdirSync(directory, { withFileTypes: true });
  const sources = new Set(entries.filter(entry => entry.isFile() &&
    /^(licen[cs]e|copying|notice|copyright|unlicense)(?:[._-]|$)/i.test(entry.name))
    .map(entry => join(directory, entry.name)));
  if (file) sources.add(join(directory, file));
  const label = name + " " + version + " · " + (license || "See source") + " · " + origin;
  if (!sources.size && Object.hasOwn(licenseFiles, name)) {
    sources.add(join(root, "tools/licenses", licenseFiles[name] + ".txt"));
  }
  if (!sources.size && (license === "Apache-2.0" || license === "MIT OR Apache-2.0" ||
      (name === "mac-notification-sys" && license === "MIT/Apache-2.0"))) {
    sources.add(join(root, "LICENSE"));
  }
  if (!sources.size) {
    missing.push(name);
    append(label, "License information accompanies the upstream project at the URL above.");
  }
  for (const source of [...sources].sort()) append(label, read(source));
}
const lock = JSON.parse(read(join(root, "package-lock.json")));
for (const [path, info] of Object.entries(lock.packages)) {
  if (!path || info.dev || info.devOptional) continue;
  const folder = join(root, path);
  if (!existsSync(folder) && info.optional) continue;
  const {name, version, license} = JSON.parse(read(join(folder, "package.json")));
  if (version !== info.version) throw new Error("Run npm ci before generating notices for " + name);
  record(name, version, license, folder, "https://www.npmjs.com/package/" + name + "/v/" + version);
}
for (const pkg of metadata.packages) {
  if (!pkg.source || !runtime.has(pkg.id)) continue;
  record(pkg.name, pkg.version, pkg.license, dirname(pkg.manifest_path),
    "https://crates.io/crates/" + pkg.name + "/" + pkg.version, pkg.license_file);
}
for (const asset of ["LICENSE-Octicons.txt", "fonts/LICENSE-HarmonyOS-Sans.txt"]) {
  append(asset, read(join(root, "frontend/src/assets", asset)));
}
const sections = [...groups].map(([text, labels]) => [...labels].sort().join("\n") + "\n\n" + text);
const folder = join(root, "frontend/src/generated");
mkdirSync(folder, {recursive: true});
const out = join(folder, harmony ? "harmonyos.txt" : "desktop.txt");
writeFileSync(out, "Farink " + lock.version + " · Third-party notices · " + target + "\n\n" +
  sections.sort().join("\n\n--------------------\n\n") + "\n");
console.log("License groups:", groups.size, "Packages missing license files:", missing.join(", ") || "none");
if (missing.length && process.env.CI) throw new Error("Review missing dependency licenses before publishing");
