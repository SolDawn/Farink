import { readFile } from "node:fs/promises";

export function releaseNotes(changelog, version) {
  const sections = changelog.replaceAll("\r\n", "\n").split(/^## +/m).slice(1);
  const section = sections.find((part) => part.split(/\s+/, 1)[0] === version);
  if (!section) return undefined;
  return section.split("\n").slice(1).join("\n").replaceAll("**", "").trim() || undefined;
}

try {
  const [version, ...entries] = process.argv.slice(2);
  const platforms = {};
  const supported = /^(windows|darwin)-(x86_64|aarch64)$/;
  if (!version || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) || !entries.length || entries.length % 3) {
    throw new Error("用法：npm run --silent update:manifest -- <版本号> <平台> <安装包HTTPS地址> <本地.sig文件> [<平台> <地址> <签名文件> ...]");
  }
  for (let index = 0; index < entries.length; index += 3) {
    const [platform, address, signaturePath] = entries.slice(index, index + 3);
    if (!supported.test(platform) || Object.hasOwn(platforms, platform)) {
      throw new Error(`平台无效或重复：${platform}`);
    }
    const url = new URL(address);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new Error(`安装包须使用 HTTPS 地址：${platform}`);
    }
    const signature = (await readFile(signaturePath, "utf8")).trim();
    const trusted = Buffer.from(signature, "base64").toString("utf8").split("\n")
      .find((line) => line.startsWith("trusted comment: "));
    const signedVersion = trusted?.split("\t").find((field) => field.startsWith("version:"))?.slice(8).trim();
    if (signedVersion !== version) {
      throw new Error(`${platform} 的签名版本与 ${version} 不一致，请使用该版本构建时生成的 .sig。`);
    }
    platforms[platform] = { url: url.href, signature };
  }
  const notes = releaseNotes(await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8"), version);
  process.stdout.write(JSON.stringify({ version, notes, platforms }, null, 2) + "\n");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
