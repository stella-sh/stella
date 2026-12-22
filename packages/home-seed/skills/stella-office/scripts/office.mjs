// `stella-office` for Stella's cloud, which doesn't have it: runs OfficeCLI, downloading the pinned release the first
// time it's needed. On a computer, use the `stella-office` command.
//
//   node office.mjs <stella-office arguments>
//
// Keep VERSION the one in packages/stella-office/package.json, with the checksums from that release's SHA256SUMS.
import { existsSync } from "node:fs";
import path from "node:path";
import { download, fail, place, removeOtherVersions, run, toolFolder } from "./fetch-tool.mjs";

const VERSION = "1.0.145";
const BUILDS = {
  "linux-arm64": "d38233bb7df4f0f5fb40313de1f00c0f0e575dc96b4164742709711ceec148c5",
  "linux-x64": "449f0e6a1298e3c6d7da792d26ab53d04ba77bd990f299b51123c7aef383d2ce",
};

const ensureOffice = async () => {
  const build = `${process.platform}-${process.arch}`;
  const sha256 = BUILDS[build];
  if (!sha256) throw new Error("this script is for Stella's cloud; on a computer, run `stella-office`");
  const folder = toolFolder("officecli");
  const binary = path.join(folder, VERSION, "officecli");
  if (existsSync(binary)) return binary;
  console.error(`Downloading OfficeCLI ${VERSION} (35 MB, once)...`);
  const url = `https://github.com/iOfficeAI/OfficeCLI/releases/download/v${VERSION}/officecli-${build}`;
  place(binary, await download([url], sha256), 0o755);
  removeOtherVersions(folder, VERSION);
  return binary;
};

try {
  // It must stay the pinned release, and not install itself for the user when it's run without arguments.
  const env = { ...process.env, OFFICECLI_SKIP_UPDATE: "1", OFFICECLI_NO_AUTO_INSTALL: "1" };
  run("office", await ensureOffice(), process.argv.slice(2), env);
} catch (error) {
  fail("office", error);
}