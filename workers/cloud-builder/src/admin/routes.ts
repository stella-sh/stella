import { historyPage } from "./history-storage.js";
import { isBillingPlan, type BillingPlan } from "@stella/contracts/billing-plans";
import { OWNER_ENFORCEMENT_STATUSES, type OwnerEnforcementStatus } from "@stella/contracts/gateway/usage";
import { rpcErrorStatus, type RpcResponse } from "@stella/contracts/backend/protocol";
import { bearerCredential } from "../../../shared/bearer.js";
import { fail, json } from "../http/response.js";
import { fixedWorkSha256SecretEqual } from "../service-bearer.js";
import { ownerGateStub } from "../rpc-release.js";
import { driveObjectPage } from "./drive-objects.js";
import { contentPage } from "./content-storage.js";
import { isStageAction, isStorageStage } from "../owner-store/storage-stages.js";
import { adminAccessDenied } from "./access.js";

type AdminEnv = Pick<Cloudflare.Env, "OWNER_GATES" | "DB" | "WORLDS" | "ORCHESTRATOR_SESSIONS" | "BUILD_SESSIONS">;

const OWNER_ID_MAX = 512;
const TOP_DEFAULT_LIMIT = 50;
const TOP_MAX_LIMIT = 200;

const failRpc = (response: Extract<RpcResponse, { ok: false }>): Response =>
  fail(rpcErrorStatus(response.error.code), response.error.message, {
    code: response.error.code,
    ...(response.error.reason ? { reason: response.error.reason } : {}),
  });

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readBody = async (request: Request): Promise<Record<string, unknown> | null> => {
  const body = (await request.json().catch(() => null)) as unknown;
  return isRecord(body) ? body : null;
};

const ownerIdOf = (value: unknown): string | null => {
  const ownerId = typeof value === "string" ? value.trim() : "";
  return ownerId && ownerId.length <= OWNER_ID_MAX ? ownerId : null;
};

const authorized = async (request: Request, env: AdminEnv): Promise<Response | null> => {
  const raw = (env as unknown as Record<string, unknown>).STELLA_ADMIN_API_SECRET;
  const expected = typeof raw === "string" ? raw.trim() : "";
  if (!expected) return fail(503, "Admin API disabled.", { env: "STELLA_ADMIN_API_SECRET" });
  const provided = bearerCredential(request.headers.get("authorization")) ?? "";
  return (await fixedWorkSha256SecretEqual(provided, expected)) ? null : fail(401, "Invalid admin credentials.");
};

const ownerGate = async (env: AdminEnv, ownerId: string) => {
  const gate = ownerGateStub(env.OWNER_GATES, ownerId);
  try {
    return { gate, snapshot: await gate.snapshot() };
  } catch (error) {
    return { response: fail(404, "Owner not found or unavailable.", { ownerId, detail: message(error) }) };
  }
};

const ownerInternal = async (
  env: AdminEnv,
  ownerId: string,
  name: string,
  args: unknown,
): Promise<Response | RpcResponse> => {
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  return await owner.gate.ownerInternal({ name, args, ownerGeneration: owner.snapshot.ownerGeneration });
};

const db = (env: AdminEnv): D1Database => {
  if (!env.DB) throw new Error("D1 is not bound.");
  return env.DB;
};

const lookup = async (url: URL, env: AdminEnv): Promise<Response> => {
  const ownerId = ownerIdOf(url.searchParams.get("ownerId"));
  if (!ownerId) return fail(400, "Missing ownerId.");
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  const { snapshot } = owner;
  const failover = await ownerInternal(env, ownerId, "engines.accountFailover", {});
  if (failover instanceof Response) return failover;
  if (!failover.ok) return failRpc(failover);
  const [billing, freeComputer, risk] = await Promise.all([
    owner.gate.billingAccess(),
    owner.gate.freeComputer(),
    db(env)
      .prepare("SELECT score, status, updated_at AS updatedAt FROM owner_risk WHERE owner_id = ?")
      .bind(ownerId)
      .first(),
  ]);
  return json({
    ownerId,
    isAnonymous: snapshot.isAnonymous,
    identityLevel: snapshot.identityLevel,
    plan: billing.plan,
    enforcement: snapshot.enforcement ?? { status: "ok" },
    billing,
    freeComputer,
    accountFailover: failover.value,
    risk: risk ?? null,
  });
};

const auditDrive = async (url: URL, env: AdminEnv): Promise<Response> => {
  const params = url.searchParams;
  const ownerId = ownerIdOf(params.get("ownerId"));
  const page = driveObjectPage(params);
  if (!ownerId || params.getAll("ownerId").length !== 1 || !page) return fail(400, "Invalid owner, cursor or paths option.");
  return json(await ownerGateStub(env.OWNER_GATES, ownerId).driveObjectReport(page));
};

const storage = async (url: URL, env: AdminEnv): Promise<Response> => {
  const ownerId = ownerIdOf(url.searchParams.get("ownerId"));
  if (!ownerId) return fail(400, "Missing ownerId.");
  if (url.searchParams.has("history")) {
    const page = historyPage(url.searchParams);
    if (!page) return fail(400, "Invalid history table or row range.");
    return json(await ownerGateStub(env.OWNER_GATES, ownerId).historyStorageReport(page));
  }
  if (url.searchParams.has("content")) {
    const page = contentPage(url.searchParams);
    if (!page) return fail(400, "Invalid content table or row range.");
    return json(await ownerGateStub(env.OWNER_GATES, ownerId).contentStorageReport(page));
  }
  if (url.searchParams.has("eventPages")) return json(await ownerGateStub(env.OWNER_GATES, ownerId).eventPagesReport());
  const drive = await ownerInternal(env, ownerId, "drive.usage", {});
  if (drive instanceof Response) return drive;
  if (!drive.ok) return failRpc(drive);
  const { worldName } = await import("../workspace.js");
  const world = await env.WORLDS.getByName(await worldName(ownerId)).usage();
  const ownerDb = await ownerGateStub(env.OWNER_GATES, ownerId).storageReport();
  return json({ ownerId, drive: drive.value, world, ownerDb });
};

const INVARIANT_OWNERS_MAX = 200;

const agentInvariantsReport = async (url: URL, env: AdminEnv): Promise<Response> => {
  const days = Number(url.searchParams.get("days") ?? "7");
  if (!Number.isInteger(days) || days < 1 || days > 90) return fail(400, "days must be 1 to 90.");
  const single = ownerIdOf(url.searchParams.get("ownerId"));
  const listed = (url.searchParams.get("ownerIds") ?? "")
    .split(",")
    .map((value) => ownerIdOf(value))
    .filter((value): value is string => value !== null);
  const recentRaw = url.searchParams.get("recent");
  let owners: string[] = single ? [single] : listed;
  if (owners.length === 0 && recentRaw !== null) {
    const recent = Number(recentRaw);
    if (!Number.isInteger(recent) || recent < 1 || recent > INVARIANT_OWNERS_MAX) {
      return fail(400, `recent must be 1 to ${INVARIANT_OWNERS_MAX}.`);
    }
    const since = new Date(Date.now() - days * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const { results } = await db(env)
      .prepare(
        `SELECT owner_id AS ownerId, MAX(day) AS last FROM owner_cost_daily WHERE day >= ?
          GROUP BY owner_id ORDER BY last DESC LIMIT ?`,
      )
      .bind(since, recent)
      .all<{ ownerId: string }>();
    owners = results.map((row) => row.ownerId);
  }
  if (owners.length === 0) return fail(400, "Pass ownerId, ownerIds or recent.");
  if (owners.length > INVARIANT_OWNERS_MAX) return fail(400, `At most ${INVARIANT_OWNERS_MAX} owners.`);
  const totals: Record<string, number> = {};
  const hosted = { recorded: 0, withoutStart: 0 };
  const byOwner: Array<{ ownerId: string; checks?: unknown; error?: string }> = [];
  for (const ownerId of owners) {
    const response = await ownerInternal(env, ownerId, "agentThreads.invariants", { days }).catch((error: unknown) => fail(500, message(error)));
    if (response instanceof Response) {
      byOwner.push({ ownerId, error: `unavailable (${response.status})` });
      continue;
    }
    if (!response.ok) {
      byOwner.push({ ownerId, error: response.error.message });
      continue;
    }
    const report = response.value as {
      checks: Array<{ kind: string; count: number; examples: string[] }>;
      hostedTurns: { recorded: number; withoutStart: number };
    };
    for (const check of report.checks) totals[check.kind] = (totals[check.kind] ?? 0) + check.count;
    hosted.recorded += report.hostedTurns.recorded;
    hosted.withoutStart += report.hostedTurns.withoutStart;
    const broken = report.checks.filter((check) => check.count > 0);
    if (broken.length > 0) byOwner.push({ ownerId, checks: broken });
  }
  return json({ days, owners: owners.length, totals, hostedTurns: hosted, byOwner });
};

const agentThreadEvents = async (url: URL, env: AdminEnv): Promise<Response> => {
  const ownerId = ownerIdOf(url.searchParams.get("ownerId"));
  const threadId = url.searchParams.get("threadId")?.trim();
  if (!ownerId || !threadId || threadId.length > 256) return fail(400, "Pass ownerId and threadId.");
  const response = await ownerInternal(env, ownerId, "agentEvents.forThread", { threadId }).catch((error: unknown) =>
    fail(500, message(error)),
  );
  if (response instanceof Response) return response;
  if (!response.ok) return fail(404, response.error.message);
  return json({ ownerId, threadId, history: response.value });
};

const top = async (url: URL, env: AdminEnv): Promise<Response> => {
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? TOP_DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > TOP_MAX_LIMIT) {
    return fail(400, `limit must be 1 to ${TOP_MAX_LIMIT}.`);
  }
  const status = url.searchParams.get("status")?.trim().toLowerCase() || null;
  if (status && !OWNER_ENFORCEMENT_STATUSES.includes(status as OwnerEnforcementStatus)) {
    return fail(400, "Invalid enforcement status.");
  }
  const query = status
    ? db(env)
        .prepare(
          `SELECT owner_id AS ownerId, score, status, updated_at AS updatedAt FROM owner_risk
           WHERE status = ? ORDER BY score DESC LIMIT ?`,
        )
        .bind(status, limit)
    : db(env)
        .prepare(
          `SELECT owner_id AS ownerId, score, status, updated_at AS updatedAt FROM owner_risk
           ORDER BY score DESC LIMIT ?`,
        )
        .bind(limit);
  const { results } = await query.all();
  return json({ owners: results });
};

const enforcement = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  if (!ownerId) return fail(400, "Missing ownerId.");
  const status = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
  if (!OWNER_ENFORCEMENT_STATUSES.includes(status as OwnerEnforcementStatus)) {
    return fail(400, "Invalid enforcement status.");
  }
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason || reason.length > 1_000) return fail(400, "reason must be 1 to 1,000 characters.");
  const until = body?.until;
  if (until !== undefined && (typeof until !== "number" || !Number.isFinite(until))) {
    return fail(400, "until must be a timestamp.");
  }
  const state = await ownerGateStub(env.OWNER_GATES, ownerId).setOwnerEnforcement({
    status: status as OwnerEnforcementStatus,
    reason,
    actor: "admin",
    ...(typeof until === "number" ? { until } : {}),
  });
  console.log(JSON.stringify({ event: "admin_owner_enforcement", ownerId, status }));
  return json({ ownerId, enforcement: state });
};

const billingPlan = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  if (!ownerId) return fail(400, "Missing ownerId.");
  const plan = typeof body?.plan === "string" ? body.plan.trim().toLowerCase() : "";
  if (plan && !isBillingPlan(plan)) return fail(400, `Unsupported plan: ${plan}`);
  if (body?.complimentary !== undefined && typeof body.complimentary !== "boolean") {
    return fail(400, "complimentary must be a boolean.");
  }
  const rawUsageMode = typeof body?.usageMode === "string" ? body.usageMode.trim().toLowerCase() : "";
  const usageMode =
    typeof body?.unlimited === "boolean" ? (body.unlimited ? "unlimited" : "default") : rawUsageMode;
  if (usageMode && usageMode !== "default" && usageMode !== "unlimited") {
    return fail(400, `Unsupported usageMode: ${usageMode}`);
  }
  if (body?.resetUsage !== undefined && typeof body.resetUsage !== "boolean") {
    return fail(400, "resetUsage must be a boolean.");
  }
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  await owner.gate.setBillingPlan({
    ...(plan ? { plan: plan as BillingPlan } : {}),
    ...(usageMode ? { usageMode: usageMode as "default" | "unlimited" } : {}),
    ...(typeof body?.resetUsage === "boolean" ? { resetUsage: body.resetUsage } : {}),
    ...(body?.complimentary === true ? { complimentary: true } : {}),
  });
  console.log(JSON.stringify({ event: "admin_billing_plan", ownerId, plan: plan || null, usageMode: usageMode || null }));
  return json(await owner.gate.billingAccess());
};

/** Lets one account's cloud work move to another login it has connected at a usage limit. */
const accountFailover = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  if (!ownerId) return fail(400, "Missing ownerId.");
  const on = body?.on;
  if (typeof on !== "boolean") return fail(400, "on must be true or false.");
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 200) : "";
  if (!note) return fail(400, "Missing note.");
  const response = await ownerInternal(env, ownerId, "preferences.setAccountFailover", { on });
  if (response instanceof Response) return response;
  if (!response.ok) return failRpc(response);
  console.log(JSON.stringify({ event: "admin_account_failover", ownerId, on, note }));
  return json({ ownerId, accountFailover: response.value });
};

const billingCredit = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  if (!ownerId) return fail(400, "Missing ownerId.");
  const grantId = typeof body?.grantId === "string" ? body.grantId.trim() : "";
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(grantId)) return fail(400, "grantId must be 1-80 of [A-Za-z0-9._-].");
  const amountCents = body?.amountCents;
  if (typeof amountCents !== "number" || !Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > 10_000) {
    return fail(400, "amountCents must be an integer from 1 to 10000.");
  }
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) : "";
  if (!note) return fail(400, "Missing note.");
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  const { granted } = await owner.gate.grantBillingCredit({ grantId, amountCents, note });
  console.log(JSON.stringify({ event: "admin_billing_credit", ownerId, grantId, amountCents, granted, note }));
  return json({ granted, access: await owner.gate.billingAccess() });
};

const billingFreeComputer = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  if (!ownerId) return fail(400, "Missing ownerId.");
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 200) : "";
  if (!note) return fail(400, "Missing note.");
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  await owner.gate.grantFreeComputer(note);
  console.log(JSON.stringify({ event: "admin_free_computer_granted", ownerId, note }));
  return json({ freeComputer: await owner.gate.freeComputer(), access: await owner.gate.billingAccess() });
};

const ownerCosts = async (url: URL, env: AdminEnv): Promise<Response> => {
  const ownerId = ownerIdOf(url.searchParams.get("ownerId"));
  if (!ownerId) return fail(400, "Missing ownerId.");
  const { dayRange } = await import("./costs.js");
  const range = dayRange(url);
  if (range instanceof Response) return range;
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? undefined : Number(rawLimit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
    return fail(400, "limit must be 1 to 500.");
  }
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  const cursor = url.searchParams.get("cursor")?.trim() || undefined;
  try {
    const report = await owner.gate.billingCosts({
      from: range.from,
      to: range.to,
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return json({ ownerId, ...report });
  } catch {
    return fail(503, "Cost detail is temporarily unavailable.", { retryable: true });
  }
};

const ownerCostsExport = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  if (!ownerId) return fail(400, "Missing ownerId.");
  const owner = await ownerGate(env, ownerId);
  if (owner.response) return owner.response;
  return json({ ownerId, ...(await owner.gate.exportBillingCosts()) });
};

const remove = async (request: Request, env: AdminEnv): Promise<Response> => {
  const body = await readBody(request);
  const kind = typeof body?.kind === "string" ? body.kind.trim() : "";
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!kind || !id) return fail(400, "Missing kind or id.");
  switch (kind) {
    case "feedback": {
      const result = await db(env).prepare("DELETE FROM feedback WHERE id = ?").bind(id).run();
      return json({ deleted: (result.meta.changes ?? 0) > 0, kind, id });
    }
    case "media_job": {
      const ownerId = ownerIdOf(body?.ownerId);
      if (!ownerId) return fail(400, "media_job deletes need the job's ownerId.");
      const response = await ownerInternal(env, ownerId, "media.deleteJob", { jobId: id });
      if (response instanceof Response) return response;
      return response.ok ? json(response.value) : failRpc(response);
    }
    default:
      return fail(400, `Unsupported delete kind: ${kind}`);
  }
};

const TEST_ACCOUNT_SUFFIX = "@test.stella.local";

const testAccountSession = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { backendUrl, createAuth, testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  if (!body) return fail(400, "Body must be a JSON object.");
  if (body.email !== undefined && typeof body.email !== "string") return fail(400, "email must be a string.");
  const email =
    typeof body.email === "string"
      ? body.email.trim().toLowerCase()
      : `agent-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}${TEST_ACCOUNT_SUFFIX}`;
  if (!email.endsWith(TEST_ACCOUNT_SUFFIX)) return fail(400, `email must end with ${TEST_ACCOUNT_SUFFIX}.`);
  const plan = typeof body.plan === "string" ? body.plan.trim().toLowerCase() : "";
  if (body.plan !== undefined && !isBillingPlan(plan)) {
    return fail(400, "plan must be free, plus, pro, or max.");
  }
  const usageMode = typeof body.usageMode === "string" ? body.usageMode.trim().toLowerCase() : "";
  if (body.usageMode !== undefined && usageMode !== "default" && usageMode !== "unlimited") {
    return fail(400, "usageMode must be default or unlimited.");
  }

  const fullEnv = env as unknown as Cloudflare.Env;
  const auth = createAuth(fullEnv);
  const context = await auth.$context;
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".charAt(byte % 52),
  ).join("");
  // Better Auth 1.7's magic-link record: a `magic-link:`-prefixed identifier
  // holding the token's SHA-256 (base64url, no padding), because auth.ts sets
  // magicLink({ storeToken: "hashed" }), and a typed value.
  const tokenDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const storedToken = btoa(String.fromCharCode(...tokenDigest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  await context.internalAdapter.createVerificationValue({
    identifier: `magic-link:${storedToken}`,
    value: JSON.stringify({ type: "magic-link", email, name: "" }),
    expiresAt: new Date(Date.now() + 5 * 60_000),
  });
  const verified = await auth.api.magicLinkVerify({ query: { token }, headers: new Headers(), returnHeaders: true });
  const sessionToken = verified.headers.get("set-auth-token")?.trim() ?? "";
  const userId = (verified.response as { user?: { id?: unknown } } | null)?.user?.id;
  if (!sessionToken || typeof userId !== "string" || !userId) {
    return fail(500, "Better Auth did not return a test account session.");
  }
  const sessionHeaders = new Headers({ authorization: `Bearer ${sessionToken}` });
  const minted = await auth.api.getToken({ headers: sessionHeaders });
  const oneTimeToken = await auth.api.generateOneTimeToken({ headers: sessionHeaders });

  const ownerId = userId;
  const spendAllowance = body.allowance === "spent";
  const nearLimit = body.allowance === "near";
  if (plan || spendAllowance || nearLimit) {
    await ownerGateStub(env.OWNER_GATES, ownerId).setBillingPlan({
      ...(plan ? { plan: plan as BillingPlan } : {}),
      ...(usageMode ? { usageMode: usageMode as "default" | "unlimited" } : {}),
      ...(spendAllowance ? { spendAllowance: true } : {}),
      ...(nearLimit ? { nearLimit: true } : {}),
    });
  }
  console.log(JSON.stringify({ event: "admin_test_account_session", ownerId, plan: plan || "free" }));
  return json({
    ownerId,
    userId,
    email,
    sessionToken,
    token: minted.token,
    oneTimeToken: oneTimeToken.token,
    plan: plan || "free",
    siteUrl: backendUrl(fullEnv),
  });
};

const claudeCloudLoginsRoute = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  const action = body?.action;
  const actions = ["inspect", "age", "snapshot", "offerSnapshot", "plant", "failNext", "resetToArchive", "takeLease", "profiles"];
  if (!ownerId || !actions.includes(String(action))) {
    return fail(
      400,
      `Need ownerId and action ${actions.join("|")} (key; age, resetToArchive: expiresInMs; plant: email, plan, seatTier; failNext: count, as, only).`,
    );
  }
  const row = await (env as unknown as Cloudflare.Env).DB?.prepare('SELECT "email" FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ email: string | null }>();
  if (!row?.email?.toLowerCase().endsWith("@test.stella.local")) return fail(403, "Test accounts only.");
  const response = await ownerInternal(env, ownerId, "engines.claudeCloudLoginsDebug", {
    action,
    ...(typeof body?.key === "string" ? { key: body.key } : {}),
    ...(typeof body?.expiresInMs === "number" ? { expiresInMs: body.expiresInMs } : {}),
    ...(typeof body?.email === "string" ? { email: body.email } : {}),
    ...(typeof body?.plan === "string" ? { plan: body.plan } : {}),
    ...(typeof body?.seatTier === "string" ? { seatTier: body.seatTier } : {}),
    ...(typeof body?.count === "number" ? { count: body.count } : {}),
    ...(typeof body?.as === "string" ? { as: body.as } : {}),
    ...(typeof body?.only === "string" ? { only: body.only } : {}),
  }).catch((error: unknown) => fail(500, message(error)));
  return response instanceof Response ? response : json(response);
};

const alwaysOnRoute = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  const actions = ["inspect", "check", "fixture", "brief", "end"];
  if (!ownerId || !actions.includes(String(body?.action))) {
    return fail(
      400,
      `Need ownerId and action ${actions.join("|")} (check: force; fixture: { ranAgoMs, activeAgoMs, memorySig, pending, choice, outcomes, startsAgoMs, next }; end: report, outcome).`,
    );
  }
  const row = await (env as unknown as Cloudflare.Env).DB?.prepare('SELECT "email" FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ email: string | null }>();
  if (!row?.email?.toLowerCase().endsWith("@test.stella.local")) return fail(403, "Test accounts only.");
  const response = await ownerInternal(env, ownerId, "alwaysOn.debug", {
    action: body?.action,
    ...(body?.force === true ? { force: true } : {}),
    ...(body?.fixture && typeof body.fixture === "object" ? { fixture: body.fixture } : {}),
    ...(typeof body?.report === "string" ? { report: body.report } : {}),
    ...(body?.outcome === "failed" ? { outcome: "failed" } : {}),
  }).catch((error: unknown) => fail(500, message(error)));
  return response instanceof Response ? response : json(response);
};

const repeatedAsksRoute = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  const actions = ["inspect", "check", "fixture", "brief"];
  if (!ownerId || !actions.includes(String(body?.action))) {
    return fail(400, `Need ownerId and action ${actions.join("|")} (check: force; fixture: { messages, sinceAgoMs, pending }).`);
  }
  const row = await (env as unknown as Cloudflare.Env).DB?.prepare('SELECT "email" FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ email: string | null }>();
  if (!row?.email?.toLowerCase().endsWith("@test.stella.local")) return fail(403, "Test accounts only.");
  const response = await ownerInternal(env, ownerId, "repeatedAsks.debug", {
    action: body?.action,
    ...(body?.force === true ? { force: true } : {}),
    ...(body?.fixture && typeof body.fixture === "object" ? { fixture: body.fixture } : {}),
  }).catch((error: unknown) => fail(500, message(error)));
  return response instanceof Response ? response : json(response);
};

const upstreamFaultsRoute = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  const value = typeof body?.value === "string" ? body.value.trim() : "";
  const ttlMs = typeof body?.ttlMs === "number" ? body.ttlMs : 10 * 60_000;
  if (!ownerId) return fail(400, "Need ownerId, value (x-stella-test-upstreams form; empty clears) and optional ttlMs.");
  const row = await (env as unknown as Cloudflare.Env).DB?.prepare('SELECT "email" FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ email: string | null }>();
  if (!row?.email?.toLowerCase().endsWith("@test.stella.local")) return fail(403, "Test accounts only.");
  const control = (env as unknown as Cloudflare.Env).MODEL_GATEWAY_CONTROL as unknown as
    | { setTestUpstreams(args: { ownerId: string; value: string; ttlMs: number }): Promise<{ expiresAt: number | null }> }
    | undefined;
  if (!control) return fail(503, "MODEL_GATEWAY_CONTROL is not bound.");
  return json(await control.setTestUpstreams({ ownerId, value, ttlMs }));
};

const conversationRestart = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const conversationId = typeof body?.conversationId === "string" ? body.conversationId.trim() : "";
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(conversationId)) return fail(400, "conversationId is required.");
  return json(await env.ORCHESTRATOR_SESSIONS.getByName(conversationId).restartForVerification());
};

const sessionRestart = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : "";
  const ownerId = typeof body?.ownerId === "string" ? body.ownerId.trim() : "";
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(threadId) || !ownerId) return fail(400, "threadId and ownerId are required.");
  const owner = await env.DB?.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(ownerId).first<{ email?: string }>();
  if (!owner?.email?.toLowerCase().endsWith("@test.stella.local")) return fail(403, "Test accounts only.");
  const restarted = await env.BUILD_SESSIONS.getByName(threadId).restartForVerification(ownerId);
  return restarted ? json(restarted) : fail(403, "That task isn't this test account's.");
};

const emailProbeRoute = async (request: Request, env: AdminEnv): Promise<Response> => {
  const { testAccountsEnabled } = await import("../auth/auth.js");
  if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
  const body = await readBody(request);
  const ownerId = ownerIdOf(body?.ownerId);
  const action =
    body?.action === "readNow"
      ? "email.readNow"
      : body?.action === "tool"
        ? "email.tool"
        : body?.action === "import"
          ? "email.testImport"
          : body?.action === "fakeInbox"
            ? "email.testFakeInbox"
            : body?.action === "fakeList"
              ? "email.testFakeList"
              : "";
  if (!ownerId || !action) return fail(400, "Need ownerId and action readNow|tool|import|fakeInbox|fakeList.");
  const row = await (env as unknown as Cloudflare.Env).DB?.prepare('SELECT "email" FROM "user" WHERE "id" = ?')
    .bind(ownerId)
    .first<{ email: string | null }>();
  if (!row?.email?.toLowerCase().endsWith("@test.stella.local")) return fail(403, "Test accounts only.");
  const stub = ownerGateStub(env.OWNER_GATES, ownerId);
  const snapshot = await stub.snapshot();
  const response = (await stub.ownerInternal({
    name: action,
    args: action === "email.readNow" ? {} : (body?.args ?? {}),
    ownerGeneration: snapshot.ownerGeneration,
  })) as unknown as RpcResponse;
  return response.ok ? json(response.value) : fail(rpcErrorStatus(response.error.code), response.error.message);
};

const crewDriveSpaces = async (env: AdminEnv): Promise<Response> => {
  const { results } = await db(env)
    .prepare(
      `SELECT team_id, owner_id, home_folder FROM slack_installations
        WHERE revoked_at IS NULL AND owner_id IS NOT NULL AND home_folder IS NOT NULL`,
    )
    .all<{ team_id: string; owner_id: string; home_folder: string }>();
  const { crewScopeForInstall } = await import("../slack/scope.js");
  const report: Array<Record<string, unknown>> = [];
  for (const row of results) {
    const owner = await ownerGate(env, row.owner_id);
    if (owner.response) {
      report.push({ teamId: row.team_id, error: "owner unavailable" });
      continue;
    }
    const crew = crewScopeForInstall({ teamId: row.team_id, homeFolder: row.home_folder });
    const ownerGeneration = owner.snapshot.ownerGeneration;
    const inSpace = (await owner.gate.ownerInternal({
      name: "drive.turnList",
      args: { prefix: row.home_folder, limit: 200 },
      ownerGeneration,
      crew,
    })) as RpcResponse<{ files: unknown[]; more: boolean }>;
    const personal = (await owner.gate.ownerInternal({
      name: "drive.turnList",
      args: { prefix: row.home_folder, limit: 200 },
      ownerGeneration,
    })) as RpcResponse<{ files: unknown[] }>;
    report.push({
      teamId: row.team_id,
      space: crew.space,
      home: row.home_folder,
      ...(inSpace.ok
        ? { spaceFiles: inSpace.value.files.length, spaceMore: inSpace.value.more }
        : { spaceError: inSpace.error.message }),
      ...(personal.ok ? { personalFilesLeft: personal.value.files.length } : { personalError: personal.error.message }),
    });
  }
  return json({ installations: report });
};

const ROUTES: Record<string, { method: "GET" | "POST"; run: (request: Request, url: URL, env: AdminEnv) => Promise<Response> }> = {
  "/api/admin/gpu/drain": {
    method: "POST",
    run: async (request, _url, env) => {
      const mode = (await readBody(request))?.mode;
      if (mode !== "status" && mode !== "all" && mode !== "vast" && mode !== "runpod" && mode !== "off") {
        return fail(400, "Expected mode: status, all, vast, runpod or off.");
      }
      const { fleet } = await import("../gpu/settings.js");
      return json(await fleet(env as Cloudflare.Env).drain(mode === "status" ? undefined : mode));
    },
  },
  "/api/admin/slack/crew-drive-spaces": { method: "POST", run: (_request, _url, env) => crewDriveSpaces(env) },
  "/api/admin/owners/lookup": { method: "GET", run: (_request, url, env) => lookup(url, env) },
  "/api/admin/owners/top": { method: "GET", run: (_request, url, env) => top(url, env) },
  "/api/admin/owners/drive-objects": { method: "GET", run: (_request, url, env) => auditDrive(url, env) },
  "/api/admin/owners/repair-deleted-content": {
    method: "POST",
    run: async (request, _url, env) => {
      const body = await readBody(request);
      const ownerId = ownerIdOf(body?.ownerId);
      if (!ownerId || body?.confirm !== "repair-deleted-content") return fail(400, "Owner and confirmation required.");
      return json(await ownerGateStub(env.OWNER_GATES, ownerId).repairDeletedContent());
    },
  },
  "/api/admin/owners/storage-stage": {
    method: "POST",
    run: async (request, _url, env) => {
      const body = await readBody(request);
      const ownerId = ownerIdOf(body?.ownerId);
      const { stage, action, minutes } = body ?? {};
      if (!ownerId || !isStorageStage(stage) || !isStageAction(action) || body?.confirm !== `${action} ${stage}`) {
        return fail(400, "Pass one ownerId, a stage, an action (start, release, pause, resume or extend), and confirm as \"<action> <stage>\".");
      }
      // A deadline: the stage pauses itself then unless it is extended first.
      if (minutes !== undefined && !(typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440)) {
        return fail(400, "minutes is a whole number from 1 to 1440.");
      }
      try {
        return json(await ownerGateStub(env.OWNER_GATES, ownerId).storageStage(stage, action, minutes));
      } catch (error) {
        return fail(409, message(error));
      }
    },
  },
  "/api/admin/owners/stores-back": {
    method: "POST",
    run: async (request, _url, env) => {
      const body = await readBody(request);
      const ownerId = ownerIdOf(body?.ownerId);
      const pause = body?.confirm === "pause stores-back";
      if (!ownerId || (!pause && body?.confirm !== "stores-back")) return fail(400, "Owner and confirmation required.");
      try {
        return json(await ownerGateStub(env.OWNER_GATES, ownerId).storesBack(pause));
      } catch (error) {
        return fail(409, message(error));
      }
    },
  },
  "/api/admin/owners/storage": { method: "GET", run: (_request, url, env) => storage(url, env) },
  "/api/admin/owners/agent-invariants": { method: "GET", run: (_request, url, env) => agentInvariantsReport(url, env) },
  "/api/admin/owners/agent-thread": { method: "GET", run: (_request, url, env) => agentThreadEvents(url, env) },
  "/api/admin/anon-trials": {
    method: "GET",
    run: async (_request, _url, env) =>
      json(await (await import("../billing/anon-trial.js")).anonTrialStatus(env as unknown as Cloudflare.Env)),
  },
  "/api/admin/site-guide": {
    method: "GET",
    run: async (_request, url, env) =>
      (await import("../site-guide/route.js")).siteGuideReport(env as unknown as Cloudflare.Env, url),
  },
  "/api/admin/owners/costs": { method: "GET", run: (_request, url, env) => ownerCosts(url, env) },
  "/api/admin/owners/costs/export": { method: "POST", run: (request, _url, env) => ownerCostsExport(request, env) },
  "/api/admin/costs": {
    method: "GET",
    run: async (_request, url, env) => (await import("./costs.js")).costsReport(url, db(env)),
  },
  "/api/admin/owners/enforcement": { method: "POST", run: (request, _url, env) => enforcement(request, env) },
  "/api/admin/owners/account-failover": { method: "POST", run: (request, _url, env) => accountFailover(request, env) },
  "/api/admin/billing/plan": { method: "POST", run: (request, _url, env) => billingPlan(request, env) },
  "/api/admin/billing/credit": { method: "POST", run: (request, _url, env) => billingCredit(request, env) },
  "/api/admin/billing/free-computer": { method: "POST", run: (request, _url, env) => billingFreeComputer(request, env) },
  "/api/admin/delete": { method: "POST", run: (request, _url, env) => remove(request, env) },
  "/api/admin/test-accounts/session": { method: "POST", run: (request, _url, env) => testAccountSession(request, env) },
  "/api/admin/selfhost/owner": {
    method: "POST",
    run: async (request, _url, env) =>
      (await import("../selfhost/owner.js")).bootstrapOwnerRoute(request, env as unknown as Cloudflare.Env),
  },
  "/api/admin/test-accounts/run-account-deletions": {
    method: "POST",
    run: async (_request, _url, env) => {
      const { testAccountsEnabled } = await import("../auth/auth.js");
      if (!testAccountsEnabled(env)) return fail(404, "Test accounts disabled.", { env: "STELLA_TEST_ACCOUNTS" });
      const ran = await (await import("../auth/account-deletion.js")).runAccountDeletions(
        env as unknown as Cloudflare.Env,
      );
      const rows = await (env as unknown as Cloudflare.Env).DB?.prepare(
        "SELECT user_id, email, status, requested_at, due_at, confirmation_sent_at, started_at, owner_closed_at, completed_at, attempts, last_error, notice_state, notice_attempts FROM account_deletions WHERE email IS NULL OR email LIKE '%@test.stella.local' ORDER BY requested_at DESC LIMIT 20",
      ).all();
      return json({ ran, rows: rows?.results ?? [] });
    },
  },
  "/api/admin/test-accounts/upstream-faults": {
    method: "POST",
    run: (request, _url, env) => upstreamFaultsRoute(request, env),
  },
  "/api/admin/test-accounts/conversation-restart": {
    method: "POST",
    run: (request, _url, env) => conversationRestart(request, env),
  },
  "/api/admin/test-accounts/session-restart": {
    method: "POST",
    run: (request, _url, env) => sessionRestart(request, env),
  },
  "/api/admin/test-accounts/email-probe": {
    method: "POST",
    run: (request, _url, env) => emailProbeRoute(request, env),
  },
  "/api/admin/emotes": {
    method: "POST",
    run: async (request, _url, env) => {
      const body = await readBody(request);
      if (!body) return fail(400, "Expected a JSON body.");
      const { setEmoteOverride } = await import("../emotes/route.js");
      const result = await setEmoteOverride(db(env), body, Date.now());
      return result.ok ? json(result.list) : fail(400, result.error);
    },
  },
  "/api/admin/secret-rotation/status": {
    method: "GET",
    run: async (_request, _url, env) =>
      (await import("./secret-rotation.js")).secretRotationStatus(env as unknown as Cloudflare.Env),
  },
  "/api/admin/secret-rotation/reencrypt": {
    method: "POST",
    run: async (_request, _url, env) =>
      (await import("./secret-rotation.js")).secretRotationReencrypt(env as unknown as Cloudflare.Env),
  },
  "/api/admin/test-accounts/always-on": {
    method: "POST",
    run: (request, _url, env) => alwaysOnRoute(request, env),
  },
  "/api/admin/test-accounts/repeated-asks": {
    method: "POST",
    run: (request, _url, env) => repeatedAsksRoute(request, env),
  },
  "/api/admin/test-accounts/claude-cloud-logins": {
    method: "POST",
    run: (request, _url, env) => claudeCloudLoginsRoute(request, env),
  },
};

/** The owner ids a request names, in its query or JSON body. */
const namedOwnerIds = async (request: Request, url: URL): Promise<unknown[]> => {
  const named: unknown[] = [...url.searchParams.getAll("ownerId"), ...url.searchParams.getAll("ownerIds").flatMap((list) => list.split(","))];
  if (request.method !== "GET" && request.method !== "HEAD") {
    const body = await readBody(request.clone());
    if (body && "ownerId" in body) named.push(body.ownerId);
    if (body && Array.isArray(body.ownerIds)) named.push(...body.ownerIds);
  }
  return named.filter((value) => !(typeof value === "string" && value.trim() === ""));
};

/**
 * An admin call reaches only accounts that exist: in D1, or being deleted. Any call to an account's objects creates them,
 * so a wrong or partial id would leave a new, empty account behind.
 */
const unknownOwner = async (request: Request, url: URL, env: AdminEnv): Promise<Response | null> => {
  const named = await namedOwnerIds(request, url);
  if (named.length === 0) return null;
  const ids = named.map(ownerIdOf);
  if (ids.some((id) => id === null)) return fail(400, "Invalid ownerId.");
  const wanted = [...new Set(ids as string[])];
  const { results } = await db(env)
    .prepare(
      `SELECT "id" AS id FROM "user" WHERE "id" IN (SELECT value FROM json_each(?1))
       UNION SELECT user_id FROM account_deletions WHERE user_id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify(wanted))
    .all<{ id: string }>();
  const known = new Set(results.map(({ id }) => id));
  const missing = wanted.find((ownerId) => !known.has(ownerId));
  return missing === undefined ? null : fail(404, "No account has that ownerId.", { ownerId: missing });
};

export const handleAdminRoute = async (request: Request, env: AdminEnv): Promise<Response | null> => {
  const url = new URL(request.url);
  const route = ROUTES[url.pathname];
  if (!route) return null;
  if (request.method !== route.method) return fail(405, "Method not allowed.");
  const accessDenied = await adminAccessDenied(request, env);
  if (accessDenied) return accessDenied;
  const denied = await authorized(request, env);
  if (denied) return denied;
  try {
    const unknown = await unknownOwner(request, url, env);
    if (unknown) return unknown;
    const response = await route.run(request, url, env);
    console.log(
      JSON.stringify({
        event: "admin_route",
        path: url.pathname,
        status: response.status,
      }),
    );
    return response;
  } catch (error) {
    console.error(JSON.stringify({ event: "admin_route_failed", path: url.pathname, message: message(error) }));
    return fail(500, "Admin request failed.", { detail: message(error) });
  }
};
