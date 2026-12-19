// The cloud builder binds to the owner-stores Worker, which keeps helper histories. Cloudflare refuses a binding to a
// Worker that isn't there with a message that doesn't say what to do, so ask first.
//   node ../../scripts/check-owner-stores-live.mjs [env]
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const ts = createRequire(import.meta.url)("typescript");
const env = process.argv[2] ?? "";
const file = path.join(root, "workers/owner-stores/wrangler.jsonc");
const config = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, "utf8")).config;
const { name } = env ? config.env[env] : config;
const result = spawnSync("wrangler", ["deployments", "status", "--name", name, "--json"], { cwd: path.join(root, "workers/owner-stores"), encoding: "utf8" });
if (result.status !== 0) {
  const script = { "": "deploy:dev", preview: "deploy:preview", bn118: "deploy:acceptance", production: "deploy:production" }[env];
  const missing = /10007|not exist|not found/i.test(`${result.stdout}${result.stderr}`);
  console.error(
    missing
      ? `[owner-stores] ${name} isn't deployed. The cloud builder needs it. Deploy it first: cd workers/owner-stores && bun run ${script}`
      : `[owner-stores] Couldn't tell whether ${name} is deployed, so nothing was deployed. Try again.\n${(result.stderr || result.stdout || String(result.error)).slice(0, 500)}`,
  );
  process.exit(1);
}
console.log(`[owner-stores] ${name} is live.`);