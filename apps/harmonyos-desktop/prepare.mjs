import { copyFile, cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const project = new URL("./", import.meta.url);
const resolve = (path) => fileURLToPath(new URL(path, project));
const web = resolve("entry/src/main/resources/rawfile/web");
const icon = resolve("../universal-desktop/src-tauri/icons/128x128@2x.png");

// One-click builds use exactly the newly compiled ARM64 library. Manual builds
// may also stage a separately compiled emulator library.
const libraries = new Map();
if (process.argv[2]) {
  libraries.set("arm64-v8a", process.argv[2]);
} else {
  const dist = resolve("native/dist");
  for (const abi of await readdir(dist).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    if (["arm64-v8a", "x86_64", "armeabi-v7a"].includes(abi)) libraries.set(abi, join(dist, abi, "libfarink_native.so"));
  }
}
if (!libraries.size) throw new Error("缺少鸿蒙原生库，请在仓库根目录运行 npm run harmonyos:build");
for (const library of libraries.values()) {
  const info = await stat(library);
  if (!info.isFile() || !info.size) throw new Error("无效的鸿蒙原生库 " + library);
}
await stat(resolve("dist/index.html"));
const workspace = await realpath(resolve("."));
const rawfile = resolve("entry/src/main/resources/rawfile");
await mkdir(rawfile, { recursive: true });
if (await realpath(rawfile) !== join(workspace, "entry", "src", "main", "resources", "rawfile")) {
  throw new Error("The ArkWeb resource directory must be inside the HarmonyOS project");
}
await rm(web, { recursive: true, force: true });
await cp(resolve("dist"), web, { recursive: true });
for (const color of ["black", "white"]) {
  const logo = await readFile(resolve(`../../frontend/src/assets/logo/transparent_${color}.svg`), "utf8");
  // Reduce the transparent margin for HarmonyOS's 24 vp status bar icon.
  const statusIcon = logo.replace('viewBox="0 0 1024 1024"', 'viewBox="128 128 768 768"');
  await writeFile(join(web, "assets", `status-${color}.svg`), statusIcon);
}

// The shared HTML sets the initial theme before React mounts. Package that
// script as a local asset so the ArkWeb page can forbid inline scripts.
const htmlPath = resolve("entry/src/main/resources/rawfile/web/index.html");
const html = await readFile(htmlPath, "utf8");
const theme = html.match(/<script>([\s\S]*?)<\/script>/);
if (!theme) throw new Error("Missing theme script in the shared HTML");
await writeFile(resolve("entry/src/main/resources/rawfile/web/assets/theme.js"), theme[1]);
await writeFile(htmlPath, html.replace(theme[0], '<script src="./assets/theme.js"></script>'));

for (const scope of ["AppScope", "entry/src/main"]) {
  const media = `${scope}/resources/base/media`;
  await mkdir(resolve(media), { recursive: true });
  await copyFile(icon, resolve(`${media}/app_icon.png`));
}

const libs = resolve("entry/libs");
await rm(libs, { recursive: true, force: true });
for (const [abi, library] of libraries) {
  await mkdir(join(libs, abi), { recursive: true });
  await copyFile(library, join(libs, abi, "libfarink_native.so"));
}
