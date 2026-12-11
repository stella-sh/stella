#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_SECRET_HELP, adminApiSecret } from "../cli/dev-vars.mjs";

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(skillRoot, "../../..");
const backend = (process.env.STELLA_BACKEND_URL?.trim() || "https://stella-v2-cloud-builder-dev.fromyou.workers.dev").replace(/\/+$/, "");


const fail = (message) => {
  console.error(message);
  process.exit(2);
};

// The desktop run's account: packages/desktop-rune/scripts/session.ts names a run after its
// checkout unless STELLA_RUNE_RUN names it, and records it in /tmp/sr-<name>/run.json.
const runAccount = () => {
  const runName = process.env.STELLA_RUNE_RUN?.trim() || `c${createHash("sha256").update(repoRoot).digest("hex").slice(0, 7)}`;
  const pointer = path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", `sr-${runName}`, "run.json");
  return existsSync(pointer) ? (JSON.parse(readFileSync(pointer, "utf8"))?.account ?? {}) : {};
};

const accountEmail = () => {
  const explicit = process.env.STELLA_VERIFY_ACCOUNT_EMAIL?.trim();
  if (explicit) return explicit;
  const email = runAccount().email;
  if (!email) fail("No account: set STELLA_VERIFY_ACCOUNT_EMAIL or start a desktop run (session.ts start).");
  return email;
};

// Re-minting the session sets the account's plan, so keep the run's own plan
// (a Free run stays Free); STELLA_VERIFY_PLAN overrides, default pro, and
// STELLA_VERIFY_PLAN=keep leaves the account's plan and usage as they are.
const accountPlan = () => {
  if (process.env.STELLA_VERIFY_PLAN?.trim() === "keep") return {};
  const plan = process.env.STELLA_VERIFY_PLAN?.trim() || (process.env.STELLA_VERIFY_ACCOUNT_EMAIL ? "" : runAccount().plan) || "pro";
  return plan === "free" ? { plan } : { plan, usageMode: "unlimited" };
};

const mintJwt = async () => {
  const secret = adminApiSecret();
  if (!secret) fail(`STELLA_ADMIN_API_SECRET is unavailable. ${ADMIN_SECRET_HELP}`);
  const response = await fetch(`${backend}/api/admin/test-accounts/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ email: accountEmail(), ...accountPlan() }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.token) fail(`Test account mint returned HTTP ${response.status}: ${payload?.error ?? ""}`);
  return payload.token;
};

const [mode, name, rawArgs] = process.argv.slice(2);
if (!mode || !name || !["call", "view", "history", "history-query"].includes(mode)) {
  fail("usage: backend-call.mjs call|view <name> [argsJson] | history <conversationId> | history-query <conversationId> '<{\"op\":\"search\",\"text\":\"…\"}>'");
}
const args = rawArgs ? JSON.parse(rawArgs) : {};
const jwt = await mintJwt();

if (mode === "call") {
  const response = await fetch(`${backend}/api/rpc/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ args }),
  });
  console.log(JSON.stringify(await response.json(), null, 2));
} else if (mode === "history") {
  const response = await fetch(`${backend}/conversations/${encodeURIComponent(name)}/history`, {
    headers: { authorization: `Bearer ${jwt}` },
  });
  console.log(JSON.stringify(await response.json(), null, 2));
} else if (mode === "history-query") {
  // What the model's code-tool `history.search` / `history.read` gets for this conversation.
  const response = await fetch(`${backend}/conversations/${encodeURIComponent(name)}/history/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ ...args, forModel: true }),
  });
  console.log(JSON.stringify(await response.json(), null, 2));
} else {
  const socket = new WebSocket(`${backend.replace(/^http/, "ws")}/owners/me/live`, [
    "stella.live.v1",
    `stella.token.${jwt}`,
  ]);
  const timer = setTimeout(() => fail("Timed out waiting for the view."), 15_000);
  socket.addEventListener("open", () => socket.send(JSON.stringify({ t: "sub", id: "1", view: name, args })));
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    if (frame.id !== "1") return;
    clearTimeout(timer);
    console.log(JSON.stringify(frame.t === "value" ? frame.value : frame, null, 2));
    socket.close();
    process.exitCode = frame.t === "value" ? 0 : 1;
  });
  socket.addEventListener("close", (event) => {
    if (event.code !== 1000 && event.code !== 1005) fail(`Live socket closed: ${event.code} ${event.reason}`);
  });
}
