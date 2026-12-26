import { readFileSync } from "node:fs";

const windows = JSON.parse(readFileSync(
  new URL("../apps/universal-desktop/src-tauri/tauri.windows.conf.json", import.meta.url), "utf8"
)).plugins.updater;

export function updaterConfig(command, platform, env) {
  const endpoint = env.FARINK_UPDATE_ENDPOINT?.trim();
  const pubkey = env.FARINK_UPDATE_PUBLIC_KEY?.trim();
  const custom = !!(endpoint || pubkey);
  const signing = !!env.TAURI_SIGNING_PRIVATE_KEY?.trim();
  const disabled = env.FARINK_UPDATE_DISABLED === "1";
  const official = env.FARINK_OFFICIAL_RELEASE === "1";
  if (official && (disabled || !signing || platform !== "win32" ||
      endpoint !== windows.endpoints[0] || pubkey !== windows.pubkey)) {
    throw new Error("Windows 发行构建缺少签名密钥，或更新地址、公钥与已发布客户端不一致。");
  }
  if (disabled || (!custom && (command === "dev" || platform !== "win32"))) {
    return { bundle: { createUpdaterArtifacts: false }, plugins: { updater: { pubkey: "", endpoints: [] } } };
  }
  if (custom && (!endpoint || !pubkey)) {
    throw new Error("请同时配置 FARINK_UPDATE_ENDPOINT 和 FARINK_UPDATE_PUBLIC_KEY。");
  }
  const url = new URL(endpoint || windows.endpoints[0]);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("更新清单须使用 HTTPS 地址，且不能包含登录信息或片段。");
  }
  if (custom && command !== "dev" && !signing) {
    throw new Error("生成在线更新安装包需要 TAURI_SIGNING_PRIVATE_KEY。");
  }
  // The public key lets a local build receive releases. Only publishers need the private key.
  return {
    bundle: { createUpdaterArtifacts: command !== "dev" && signing },
    plugins: { updater: { ...windows, pubkey: pubkey || windows.pubkey, endpoints: [url.href] } },
  };
}
