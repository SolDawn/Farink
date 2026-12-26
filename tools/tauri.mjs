import { fileURLToPath } from "node:url";
import cli from "@tauri-apps/cli";

const workspace = new URL("../", import.meta.url);
process.env.TAURI_APP_PATH = fileURLToPath(new URL("apps/universal-desktop/src-tauri", workspace));
process.env.TAURI_FRONTEND_PATH = fileURLToPath(workspace);

try {
  const args = process.argv.slice(2);
  if (["dev", "build", "bundle"].includes(args[0])) {
    const endpoint = process.env.FARINK_UPDATE_ENDPOINT?.trim();
    const pubkey = process.env.FARINK_UPDATE_PUBLIC_KEY?.trim();
    if (endpoint || pubkey) {
      if (!endpoint || !pubkey) {
        throw new Error("请同时配置 FARINK_UPDATE_ENDPOINT 和 FARINK_UPDATE_PUBLIC_KEY。");
      }
      const url = new URL(endpoint);
      if (url.protocol !== "https:" || url.username || url.password || url.hash) {
        throw new Error("更新清单须使用 HTTPS 地址，且不能包含登录信息或片段。");
      }
      const signingArtifacts = args[0] !== "dev";
      if (signingArtifacts && !process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
        throw new Error("生成在线更新安装包需要 TAURI_SIGNING_PRIVATE_KEY。");
      }
      const endOfOptions = args.indexOf("--");
      args.splice(endOfOptions === -1 ? args.length : endOfOptions, 0, "--config", JSON.stringify({
        bundle: { createUpdaterArtifacts: signingArtifacts },
        plugins: { updater: { pubkey, endpoints: [url.href], requireSignedVersion: true, windows: { installMode: "passive" } } },
      }));
    }
  }
  await cli.run(args, "npm run tauri");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
