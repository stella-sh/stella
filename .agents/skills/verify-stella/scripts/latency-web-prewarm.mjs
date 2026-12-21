#!/usr/bin/env node
// Times the first Claude Code reply in a new web chat conversation, with or
// without the composer prewarm (the web chat waking the cloud container while
// the message is typed). Each run is a new test owner on the dev backend.
//
//   VITE_STELLA_BACKEND_URL=https://stella-v2-cloud-builder-dev.fromyou.workers.dev \
//     bun packages/desktop-rune/web/build.ts --out <dir> --no-static-home
//   node .agents/skills/verify-stella/scripts/latency-web-prewarm.mjs --web <dir> --out <file.json>
//     [--block] [--type-ms 8000] [--port 57314] [--chromium /usr/bin/chromium]
//
// The web build defaults to the PROD backend, so build it against dev as above.
// Dev Better Auth trusts only localhost:57314 and :3000, so serve on one of those.
// --block aborts the prewarm request (the "before"). Writes the result JSON and
// -ready/-reply screenshots next to --out.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { adminApiSecret } from "../cli/dev-vars.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const dir = flag("--web");
const out = flag("--out");
if (!dir || !out) {
  console.error("pass --web <built web chat dir> --out <file.json>");
  process.exit(2);
}
const port = Number(flag("--port", "57314"));
const block = args.includes("--block");
const typeMs = Number(flag("--type-ms", "8000"));
const builder = (process.env.STELLA_BACKEND_URL ?? "https://stella-v2-cloud-builder-dev.fromyou.workers.dev").replace(/\/+$/, "");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const loadPlaywright = async () => {
  try {
    return await import("playwright-core");
  } catch {}
  const store = path.join(repoRoot, "node_modules/.bun");
  const found = existsSync(store) ? readdirSync(store).filter((name) => name.startsWith("playwright-core@")).sort().pop() : undefined;
  if (!found) throw new Error("playwright-core is not installed (run `bun run deps desktop`).");
  return await import(pathToFileURL(path.join(store, found, "node_modules/playwright-core/index.mjs")).href);
};
const { chromium } = await loadPlaywright();

const email = `agent-latency-web-${randomUUID().slice(0, 8)}@test.stella.local`;
const session = await (
  await fetch(`${builder}/api/admin/test-accounts/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminApiSecret()}`, "content-type": "application/json" },
    body: JSON.stringify({ email, plan: "pro", usageMode: "unlimited" }),
  })
).json();
const jwt = (
  await (await fetch(`${builder}/api/auth/token`, { headers: { authorization: `Bearer ${session.sessionToken}` } })).json()
).token;
const picked = await fetch(`${builder}/api/rpc/engines.setExecution`, {
  method: "POST",
  headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
  body: JSON.stringify({
    args: { execution: { engine: "anthropic", provider: "anthropic", model: flag("--model", "sonnet"), reasoningEffort: "default" } },
  }),
});
if (!picked.ok) throw new Error(`engines.setExecution ${picked.status}: ${(await picked.text()).slice(0, 200)}`);

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};
const server = createServer(async (req, res) => {
  const requested = path.join(dir, decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname));
  const file = requested.startsWith(path.resolve(dir)) && (await stat(requested).catch(() => null))?.isFile()
    ? requested
    : path.join(dir, "index.html");
  res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
  res.end(await readFile(file));
}).listen(port);

const browser = await chromium.launch({ executablePath: flag("--chromium", "/usr/bin/chromium"), headless: true });
const result = { email, block, prewarmRequests: [], console: [] };
const shot = (suffix) => out.replace(/\.json$/u, `-${suffix}.png`);
try {
  const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
  await context.addInitScript((token) => localStorage.setItem("better-auth_session_token", token), session.sessionToken);
  const page = await context.newPage();
  page.on("request", (request) => {
    if (request.url().includes("/prewarm")) {
      result.prewarmRequests.push({ at: Date.now(), body: request.postData() });
    }
  });
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") result.console.push(message.text().slice(0, 200));
  });
  if (block) await page.route("**/prewarm", (route) => route.abort());
  await page.goto(`http://localhost:${port}/chat`);
  const box = page.locator("textarea:visible").first();
  try {
    await box.waitFor({ state: "visible", timeout: 45_000 });
  } catch (error) {
    await page.screenshot({ path: shot("stuck") });
    throw error;
  }
  await page.waitForTimeout(3_000);
  await page.screenshot({ path: shot("ready") });
  const typedAt = Date.now();
  await box.click();
  await box.pressSequentially("Reply with just the word: ready", { delay: 40 });
  await page.waitForTimeout(Math.max(0, typeMs - (Date.now() - typedAt)));
  const sentAt = Date.now();
  await box.press("Enter");
  await page.getByText(/^ready\.?$/iu).first().waitFor({ timeout: 120_000 });
  result.replyMs = Date.now() - sentAt;
  result.typingMs = sentAt - typedAt;
  await page.screenshot({ path: shot("reply") });
} catch (error) {
  result.error = String(error).slice(0, 400);
} finally {
  await browser.close();
  server.close();
}
await writeFile(out, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result));
