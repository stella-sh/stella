#!/usr/bin/env node
// Use the production admin + Cloudflare Access credentials described in DEPLOY.md.
// Never pass them as command arguments. No provider key is needed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [stage, mode, extra] = process.argv.slice(2);
if (extra || !["dev", "production"].includes(stage) || !["status", "all", "vast", "runpod", "off"].includes(mode)) {
  throw new Error("Usage: node scripts/gpu-drain.mjs <dev|production> <status|all|vast|runpod|off>");
}
const production = stage === "production";
function required(name, service) {
  const value = process.env[name]?.trim() || (process.platform === "darwin" &&
    execFileSync("security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8" }).trim());
  if (!value) throw new Error(`Set ${name} per DEPLOY.md.`);
  return value;
}
const key = production
  ? required("STELLA_ADMIN_API_SECRET", "stella-prod-admin-api-secret")
  : (process.env.STELLA_DEV_ADMIN_API_SECRET?.trim() ||
    readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").match(/^STELLA_ADMIN_API_SECRET\s*=\s*"?([^"\n]+)"?/m)?.[1]?.trim());
if (!key) throw new Error("Set STELLA_DEV_ADMIN_API_SECRET for dev.");
const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
if (production) {
  headers["CF-Access-Client-Id"] = required("STELLA_CF_ACCESS_CLIENT_ID", "stella-prod-cf-access-client-id");
  headers["CF-Access-Client-Secret"] = required("STELLA_CF_ACCESS_CLIENT_SECRET", "stella-prod-cf-access-client-secret");
}
const host = production ? "auth.stella.sh" : "auth-dev.stella.sh";
const started = Date.now();
const response = await fetch(`https://${host}/api/admin/gpu/drain`, {
  method: "POST", redirect: "error", headers, body: JSON.stringify({ mode }), signal: AbortSignal.timeout(15000),
});
if (!response.ok) throw new Error(`GPU ${stage} ${mode}: HTTP ${response.status}. Check status before retrying.`);
const { drain, admitting, active, incarnation } = await response.json();
if (!Array.isArray(admitting) || (mode !== "status" && drain !== mode)) throw new Error("Unconfirmed GPU drain state.");
console.log(JSON.stringify({ stage, drain, admitting, active, incarnation, elapsedMs: Date.now() - started }));
