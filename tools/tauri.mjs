import { fileURLToPath } from "node:url";
import cli from "@tauri-apps/cli";
import { updaterConfig } from "./updater-config.mjs";

const workspace = new URL("../", import.meta.url);
process.env.TAURI_APP_PATH = fileURLToPath(new URL("apps/universal-desktop/src-tauri", workspace));
process.env.TAURI_FRONTEND_PATH = fileURLToPath(workspace);

try {
  const args = process.argv.slice(2);
  if (["dev", "build", "bundle"].includes(args[0])) {
    const end = args.indexOf("--");
    const options = args.slice(1, end === -1 ? undefined : end);
    const flag = options.findIndex((v) => v === "--target" || v === "-t");
    const target = flag < 0 ? options.find((v) => v.startsWith("--target="))?.slice(9) : options[flag + 1];
    const platform = target ? (target.includes("-windows-") ? "win32" : "other") : process.platform;
    const config = updaterConfig(args[0], platform, process.env);
    args.splice(end === -1 ? args.length : end, 0, "--config", JSON.stringify(config));
  }
  await cli.run(args, "npm run tauri");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
