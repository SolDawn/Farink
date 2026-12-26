import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(project, "../..");
const mode = process.argv[2];
if (!["doctor", "debug", "release"].includes(mode)) throw new Error("Expected doctor, debug or release");
const windows = process.platform === "win32";
const target = "aarch64-unknown-linux-ohos";
const home = process.env.DEVECO_STUDIO_HOME || [
  process.env.DEVECO_SDK_HOME && resolve(process.env.DEVECO_SDK_HOME, ".."),
  "D:/DevEco Studio", "C:/Program Files/Huawei/DevEco Studio", "/Applications/DevEco-Studio.app/Contents",
].find(dir => dir && existsSync(join(dir, "tools/hvigor/bin")));
if (!home) throw new Error("请将 DEVECO_STUDIO_HOME 指向 DevEco Studio 安装目录");
const sdk = process.env.DEVECO_SDK_HOME || join(home, "sdk");
const ndk = process.env.OHOS_NDK_HOME || join(sdk, "default/openharmony");
const sysroot = join(ndk, "native/sysroot");
const tool = name => join(ndk, "native/llvm/bin", name + (windows ? ".exe" : ""));
const launcher = name => name + (windows ? ".bat" : "");
const java = join(home, "jbr");
for (const file of [sysroot, tool("clang"), tool("llvm-ar"), join(java, "bin"),
  join(home, "tools/ohpm/bin", launcher("ohpm")), join(home, "tools/hvigor/bin", launcher("hvigorw"))]) {
  if (!existsSync(file)) throw new Error("缺少构建工具或 SDK 文件 " + file);
}
const json = path => JSON.parse(readFileSync(resolve(project, path), "utf8"));
const version = json("../../package.json").version;
if ([json("AppScope/app.json5").app.versionName, json("oh-package.json5").version,
  json("entry/oh-package.json5").version].some(v => v !== version)) throw new Error("鸿蒙应用与前端版本号不一致");
const env = { ...process.env };
const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") || "PATH";
env[pathKey] = ["tools/node", "tools/ohpm/bin", "tools/hvigor/bin", "jbr/bin"]
  .map(path => join(home, path)).concat(env[pathKey]).join(delimiter);
Object.assign(env, {
  DEVECO_SDK_HOME: sdk, OHOS_NDK_HOME: ndk, JAVA_HOME: java,
  CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER: tool("clang"),
  CC_aarch64_unknown_linux_ohos: tool("clang"),
  AR_aarch64_unknown_linux_ohos: tool("llvm-ar"),
  CC_SHELL_ESCAPED_FLAGS: "1",
  CFLAGS_aarch64_unknown_linux_ohos: '--target=aarch64-linux-ohos --sysroot="' + sysroot + '"',
  CARGO_ENCODED_RUSTFLAGS: [
    "-Clink-arg=--target=aarch64-linux-ohos", "-Clink-arg=--sysroot=" + sysroot,
    ...(mode === "release" ? ["--remap-path-prefix=" + homedir() + "=/build",
      "--remap-path-prefix=" + root + "=/farink"] : []),
  ].join("\x1f"),
});
const run = (cmd, args, cwd = project, vars = env) =>
  execFileSync(cmd, args, { cwd, env: vars, stdio: "inherit", windowsHide: true });
const installed = execFileSync("rustup", ["target", "list", "--installed"], { encoding: "utf8" });
if (!installed.split(/\s+/).includes(target)) throw new Error("请先执行 rustup target add " + target);
console.log("Farink", version, "· ARM64 ·", ndk);
run("cargo", ["--version"]);
run(tool("clang"), ["--version"]);
if (mode !== "doctor") {
  const release = mode === "release";
  const output = join(project, "native/target");
  run("cargo", ["build", "--locked", "--lib", "--manifest-path", "native/Cargo.toml",
    "--target", target, "--target-dir", output, ...(release ? ["--release"] : [])]);
  run(process.execPath, [process.env.npm_execpath, "run", "harmonyos:build-web"], root, process.env);
  run(process.execPath, ["prepare.mjs", join(output, target, mode, "libfarink_native.so")]);
  const launch = (name, args) => windows
    ? run("cmd.exe", ["/d", "/c", launcher(name), ...args])
    : run(name, args);
  launch("ohpm", ["install"]);
  launch("hvigorw", release ? ["assembleApp", "-p", "buildMode=release", "--no-daemon"]
    : ["--mode", "module", "-p", "module=entry@default", "-p", "buildMode=debug", "assembleHap", "--no-daemon"]);
}
