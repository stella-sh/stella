import { waitUntil } from "cloudflare:workers";
import { isAppIntegrityPurpose } from "@stella/contracts/app-integrity";
import {
  APP_SIGN_IN_PAGE_PATH,
  APP_SIGN_IN_LAUNCH_PATTERN,
  APP_SIGN_IN_REQUEST_PARAM,
  newAppSignInCode,
  normalizeAppSignInCode,
} from "@stella/contracts/app-sign-in";
import {
  MAX_STATUS_ATTEMPT_IDS,
  SIGN_IN_ATTEMPT_ID_PATTERN,
  type SignInHandoffStatus,
  type SignInHandoffStatusEntry,
} from "@stella/contracts/auth-handoff";
import { APIError, type BetterAuthPlugin } from "better-auth";
import { Effect } from "effect";
import { createAuthEndpoint, createAuthMiddleware, sessionMiddleware } from "better-auth/api";
import { makeSignature, symmetricDecrypt, symmetricEncrypt, type SecretConfig } from "better-auth/crypto";
import { isDisposableEmail } from "./disposable-email-domains.js";
import { issueIntegrityNonce } from "./integrity.js";
import { readOttCookie, withClearedOttCookie } from "./ott-cookie.js";
import { revokeSessionOrSkipReplicas } from "../session-revocation.js";

type MagicLinkVerifyQuery = {
  token: string;
  callbackURL?: string;
  errorCallbackURL?: string;
  newUserCallbackURL?: string;
};

export type HandoffApi = {
  signInMagicLink(input: { body: { email: string; callbackURL: string }; headers: Headers }): Promise<unknown>;
  magicLinkVerify(input: { query: MagicLinkVerifyQuery; headers: Headers; asResponse: true }): Promise<Response>;
  verifyOneTimeToken(input: {
    body: { token: string };
    headers: Headers;
    returnHeaders: true;
  }): Promise<{ headers: Headers; response: IssuedSessionBody }>;
};

type IssuedSessionBody = { user?: { id?: unknown; email?: unknown }; session?: { id?: unknown } } | null;

export type HandoffConfig = {
  env: Cloudflare.Env;
  backendUrl: string;
  websiteUrl: string;
  cipherKey: string | SecretConfig;
  browserClientOrigins: readonly string[];
  api: () => HandoffApi;
};

/** How long an emailed sign-in link works. The email says 10 minutes (email-i18n.ts). */
export const MAGIC_LINK_EXPIRY_MS = 10 * 60_000;
const CLAIM_WINDOW_MS = 3 * 60_000;
const APP_BROWSER_CLAIM_WINDOW_MS = 10 * 60_000;
const BROWSER_SOCIAL_HANDOFF_EXPIRY_MS = 3 * 60_000;
const MAX_CLAIM_ATTEMPTS = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CLAIM_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CLAIM_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
const MAGIC_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,256}$/;
const MAGIC_LINK_VERIFY_PATH = "/magic-link/verify";
const LINK_VERIFY_PATH = "/link/verify";
const SOCIAL_VERIFY_PATH = "/desktop-social/verify";
const SOCIAL_FLOW_PREFIX = "desktop-social:";
const APP_BROWSER_PREFIX = "app-browser:";
const MAGIC_LINK_LANDING_PATH = "/link/open";
const OTT_PATTERN = /^[A-Za-z0-9._~-]{8,2048}$/;
const FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";

type AppSignInStep =
  | "started"
  | "approved"
  | "claimed"
  | "refused_other_browser"
  | "refused_expired"
  | "refused_used"
  | "claim_refused";

type LinkRow = {
  request_id: string;
  email: string;
  status: string;
  from_user_id: string | null;
  claim_hash: string;
  token_enc: string | null;
  to_user_id: string | null;
  claim_attempts: number;
  expires_at: number;
  completed_at: number | null;
};

const noStore = {
  "cache-control": "no-store, max-age=0",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
};

const reply = (body: unknown, status = 200): Response => Response.json(body, { status, headers: noStore });
const fail = (status: number, error: string): Response => reply({ error }, status);

const bridgeResponse = (status: number, location?: string): Response =>
  new Response(null, {
    status,
    headers: {
      ...noStore,
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      ...(location ? { location } : {}),
    },
  });

const CONFIRM_COPY = {
  desktop: {
    title: "Finish signing in to Stella on your computer",
    detail: "You started signing in from the Stella app on your computer. Only continue if you did that just now.",
  },
  app: {
    title: "Finish signing in to the Stella app",
    detail: "You started signing in from the Stella app on your computer or phone. Only continue if you did that just now.",
  },
} as const;

const EMAIL_CONFIRM_COPY = {
  title: "Finish signing in to Stella",
  detail: "Continue to sign in with this email link. Only continue if you asked Stella for a sign-in link just now.",
} as const;

const APP_EMAIL_CONFIRM_COPY = {
  title: "Finish signing in to the Stella app",
  detail: "Only continue in the browser Stella opened on your computer. On your phone? If the email includes a code, enter it on your computer instead.",
} as const;

const TWIN_SUBMIT_WAIT_MS = 2_500;

const EXPIRED_COPY = {
  title: "This sign-in has expired",
  detail: "Go back to Stella and sign in again.",
} as const;

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const confirmPage = (
  copy: { title: string; detail: string },
  action: string | null,
  websiteUrl: string,
  redirectOrigins: readonly string[] = [],
): Response =>
  new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(copy.title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f2f4f8;--card:#fff;--ink:#161616;--muted:rgba(22,22,22,.6);--line:rgba(22,22,22,.08)}
@media (prefers-color-scheme:dark){:root{--bg:#111214;--card:#1b1c1f;--ink:#f2f2f2;--muted:rgba(242,242,242,.62);--line:rgba(242,242,242,.1)}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{box-sizing:border-box;width:min(440px,calc(100vw - 32px));background:var(--card);border:1px solid var(--line);border-radius:12px;padding:36px 32px}
h1{margin:0 0 8px;font-size:22px;line-height:1.2;letter-spacing:-.01em}
p{margin:0 0 28px;color:var(--muted)}
button{width:100%;padding:12px 16px;border:0;border-radius:999px;background:var(--ink);color:var(--bg);font:inherit;font-weight:600;cursor:pointer}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(copy.title)}</h1>
<p>${escapeHtml(copy.detail)}</p>
${action ? `<form method="post" action="${escapeHtml(action)}"><button type="submit">Continue</button></form>` : ""}
</main>
</body>
</html>`,
    {
      status: 200,
      headers: {
        ...noStore,
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "same-origin",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${["'self'", websiteUrl, ...redirectOrigins].join(" ")}; frame-ancestors 'none'; base-uri 'none'`,
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    },
  );

const isSameOriginPost = (request: Request | undefined): boolean => {
  if (!request || request.method !== "POST") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  return request.headers.get("origin") === new URL(request.url).origin;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const sha256Base64Url = async (value: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const hashesMatch = (a: string, b: string): boolean => {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let index = 0; index < 64; index += 1) diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return diff === 0;
};

const normalizeReturnTarget = (rawReturnTo: string, requestOrigin: string): string | null => {
  if (!rawReturnTo || !requestOrigin || requestOrigin === "null") return null;
  try {
    const target = new URL(rawReturnTo);
    const origin = new URL(requestOrigin);
    if (origin.pathname !== "/" || origin.search || origin.hash) return null;
    if (target.origin !== origin.origin) return null;
    if (target.username || target.password || target.search || target.hash) return null;
    const loopback =
      target.protocol === "http:" && (target.hostname === "localhost" || target.hostname === "127.0.0.1");
    if (target.protocol !== "https:" && !loopback) return null;
    return target.toString();
  } catch {
    return null;
  }
};

type IssuedSession = { token: string; userId: string; email: string; sessionId: string };

const issuedSessionOf = (headers: Headers, body: IssuedSessionBody): IssuedSession => ({
  token: headers.get("set-auth-token")?.trim() ?? "",
  userId: typeof body?.user?.id === "string" ? body.user.id : "",
  email: typeof body?.user?.email === "string" ? body.user.email.trim().toLowerCase() : "",
  sessionId: typeof body?.session?.id === "string" ? body.session.id : "",
});

const handoffTargetOf = (
  backendUrl: string,
  url: string | URL | undefined,
): { requestId: string; flow: "email" | "social" } | null => {
  if (!url) return null;
  try {
    const target = new URL(url);
    const base = new URL(`${backendUrl}/api/auth`);
    if (target.origin !== base.origin) return null;
    const flow =
      target.pathname === `${base.pathname}${LINK_VERIFY_PATH}`
        ? "email"
        : target.pathname === `${base.pathname}${SOCIAL_VERIFY_PATH}`
          ? "social"
          : null;
    const requestId = target.searchParams.get("requestId") ?? "";
    return flow && REQUEST_ID_PATTERN.test(requestId) ? { requestId, flow } : null;
  } catch {
    return null;
  }
};

const isSocialRequest = (row: Pick<LinkRow, "email">): boolean => row.email.startsWith(SOCIAL_FLOW_PREFIX);

const isAppBrowserRequest = (row: Pick<LinkRow, "email">): boolean => row.email.startsWith(APP_BROWSER_PREFIX);

const appBrowserClaimHash = (claimHash: string, code: string) => sha256Base64Url(`${claimHash}\n${code}`);

type IssuedKind = "magic-link" | "ott";
type IssuedBinding = { identity: string; user_id: string | null };

const issuedHash = (kind: IssuedKind, credential: string) => sha256Base64Url(`${kind}\n${credential}`);

const bindIssued = async (
  db: D1Database,
  kind: IssuedKind,
  credential: string,
  requestId: string,
  identity: string,
  userId: string | null,
): Promise<boolean> => {
  const bound = await db
    .prepare(
      `INSERT INTO auth_link_request_tokens (token_hash, request_id, kind, identity, user_id, expires_at)
       SELECT ?, request_id, ?, email, ?, expires_at FROM auth_link_requests
        WHERE request_id = ? AND status = 'pending' AND expires_at > ? AND email = ?
       ON CONFLICT (token_hash) DO NOTHING`,
    )
    .bind(await issuedHash(kind, credential), kind, userId, requestId, Date.now(), identity)
    .run();
  return (bound.meta.changes ?? 0) > 0;
};

const launchMarker = async (launch: string) =>
  APP_SIGN_IN_LAUNCH_PATTERN.test(launch) ? `${APP_BROWSER_PREFIX}${await sha256Base64Url(launch)}` : null;

const emailCodeId = async (requestId: string, launch: string) =>
  `app-email:${await sha256Base64Url(`${requestId}\n${launch}`)}`;

const appEmailRequestId = (websiteUrl: string, callbackURL: string | null | undefined): string | null => {
  if (!callbackURL) return null;
  try {
    const callback = new URL(callbackURL, websiteUrl);
    const requestId = callback.searchParams.get(APP_SIGN_IN_REQUEST_PARAM) ?? "";
    return callback.origin === new URL(websiteUrl).origin && callback.pathname === APP_SIGN_IN_PAGE_PATH &&
      REQUEST_ID_PATTERN.test(requestId) ? requestId : null;
  } catch {
    return null;
  }
};

export const issueAppEmailCode = async (
  db: D1Database,
  key: HandoffConfig["cipherKey"],
  websiteUrl: string,
  link: { url: string; token: string; email: string },
  launch: string,
): Promise<string | undefined> => {
  const marker = await launchMarker(launch);
  if (!marker) return;
  const requestId = appEmailRequestId(websiteUrl, new URL(link.url).searchParams.get("callbackURL"));
  if (!requestId) return;
  const id = await emailCodeId(requestId, launch);
  const code = newAppSignInCode((count) => crypto.getRandomValues(new Uint8Array(count)));
  const sealed = await symmetricEncrypt({ key, data: JSON.stringify({ code, token: link.token, email: link.email.toLowerCase() }) });
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const stored = await db.prepare(
    `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
     SELECT ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', expires_at / 1000.0, 'unixepoch'), ?, ?
       FROM auth_link_requests WHERE request_id = ? AND email = ? AND status = 'pending' AND expires_at > ?
     ON CONFLICT(id) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt, expiresAt = excluded.expiresAt`,
  ).bind(id, id, JSON.stringify({ sealed, attempts: 0 }), iso, iso, requestId, marker, now).run();
  if (!stored.meta.changes) throw new APIError("BAD_REQUEST", { message: "Go back to Stella and start signing in again." });
  return code;
};

export const bindMagicLinkToRequest = async (
  db: D1Database | undefined,
  backendUrl: string,
  link: { email: string; url: string; token: string },
): Promise<void> => {
  let callbackURL: string | undefined;
  try {
    callbackURL = new URL(link.url).searchParams.get("callbackURL") ?? undefined;
  } catch {
    return;
  }
  const target = handoffTargetOf(backendUrl, callbackURL);
  if (!target) return;
  const refusal = () =>
    new APIError("BAD_REQUEST", { message: "This sign-in has expired. Go back to Stella and sign in again." });
  if (target.flow !== "email" || !db) throw refusal();
  const email = link.email.trim().toLowerCase();
  if (!(await bindIssued(db, "magic-link", link.token, target.requestId, email, null))) throw refusal();
};

export const bindOttToRequest = async (
  db: D1Database | undefined,
  backendUrl: string,
  issued: {
    ott: string;
    redirectTo: URL;
    path: string | undefined;
    providerId: string | undefined;
    user: { id?: unknown; email?: unknown } | undefined;
  },
): Promise<void> => {
  const target = handoffTargetOf(backendUrl, issued.redirectTo);
  if (!target || !db) return;
  const userId = typeof issued.user?.id === "string" ? issued.user.id : "";
  if (!userId) return;
  let identity = "";
  if (target.flow === "social" && issued.path?.startsWith("/callback/") && issued.providerId) {
    identity = `${SOCIAL_FLOW_PREFIX}${issued.providerId}`;
  } else if (target.flow === "email" && issued.path === MAGIC_LINK_VERIFY_PATH && typeof issued.user?.email === "string") {
    identity = issued.user.email.trim().toLowerCase();
  }
  if (!identity) return;
  await bindIssued(db, "ott", issued.ott, target.requestId, identity, userId);
};

export const magicLinkLandingUrl = (verifyUrl: string): string => {
  const url = new URL(verifyUrl);
  url.pathname = url.pathname.replace(new RegExp(`${MAGIC_LINK_VERIFY_PATH}$`), MAGIC_LINK_LANDING_PATH);
  return url.toString();
};

export const stellaHandoff = (config: HandoffConfig) => {
  const db = (): D1Database => {
    if (!config.env.DB) throw new Error("D1 is not bound.");
    return config.env.DB;
  };
  const encrypt = (token: string) => symmetricEncrypt({ key: config.cipherKey, data: token });
  const doneRedirect = (status = 302) => bridgeResponse(status, `${config.websiteUrl}/auth/callback?done=true`);

  const linkRow = (requestId: string) =>
    db().prepare("SELECT * FROM auth_link_requests WHERE request_id = ?").bind(requestId).first<LinkRow>();

  const countAppSignIn = (step: AppSignInStep): void => {
    const write = async () => {
      try {
        await db()
          .prepare(
            `INSERT INTO auth_attempt_daily (day, flow, step, attempts) VALUES (?, 'app_browser', ?, 1)
             ON CONFLICT (day, flow, step) DO UPDATE SET attempts = attempts + 1`,
          )
          .bind(new Date().toISOString().slice(0, 10), step)
          .run();
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "auth_attempt_count_failed",
            step,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    };
    waitUntil(write());
  };

  const issuedFor = async (kind: IssuedKind, credential: string, row: LinkRow): Promise<IssuedBinding | null> =>
    await db()
      .prepare(
        `SELECT identity, user_id FROM auth_link_request_tokens
          WHERE token_hash = ? AND request_id = ? AND kind = ? AND identity = ? AND expires_at > ?`,
      )
      .bind(await issuedHash(kind, credential), row.request_id, kind, row.email, Date.now())
      .first<IssuedBinding>();

  const revokeIssued = async (issued: IssuedSession) => {
    if (!issued.sessionId || !issued.userId) return;
    await revokeSessionOrSkipReplicas(config.env, issued.userId, issued.sessionId).catch(() =>
      console.error("[auth] Couldn't record an unclaimed handoff session as ended"),
    );
    await db()
      .prepare(`DELETE FROM "session" WHERE "id" = ? AND "userId" = ?`)
      .bind(issued.sessionId, issued.userId)
      .run()
      .catch(() => console.error("[auth] Couldn't revoke an unclaimed handoff session"));
  };

  const startLinkRequest = async (row: {
    attemptId: string;
    email: string;
    claimHash: string;
  }): Promise<{ requestId: string; expiresAt: number; repeat: boolean } | null> => {
    const now = Date.now();
    const requestId = row.attemptId || crypto.randomUUID();
    const expiresAt = now + MAGIC_LINK_EXPIRY_MS;
    const inserted = await db()
      .prepare(
        `INSERT INTO auth_link_requests
           (request_id, email, status, from_user_id, claim_hash, token_enc, expires_at, created_at)
         VALUES (?, ?, 'pending', NULL, ?, NULL, ?, ?)
         ON CONFLICT (request_id) DO NOTHING`,
      )
      .bind(requestId, row.email, row.claimHash, expiresAt, now)
      .run();
    if ((inserted.meta.changes ?? 0) > 0) return { requestId, expiresAt, repeat: false };
    const existing = await linkRow(requestId);
    const same =
      existing?.status === "pending" &&
      existing.expires_at > now &&
      existing.email === row.email &&
      hashesMatch(existing.claim_hash, row.claimHash);
    return same ? { requestId, expiresAt: existing.expires_at, repeat: true } : null;
  };

  const started = (requestId: string, expiresAt: number, extra: Record<string, unknown> = {}) =>
    reply({ requestId, ...extra, expiresAt, expiresInMs: Math.max(0, expiresAt - Date.now()) });

  const statusEntry = (row: LinkRow | null, now: number): SignInHandoffStatusEntry => {
    if (!row) return { status: "missing" };
    if (now > row.expires_at) return { status: "expired" };
    const status: SignInHandoffStatus = row.status === "completed" || row.status === "claimed" ? "completed" : "pending";
    return { status, expiresInMs: row.expires_at - now };
  };

  const linkRows = async (requestIds: string[]): Promise<Map<string, LinkRow>> => {
    if (requestIds.length === 0) return new Map();
    // sql-binds: at most MAX_STATUS_ATTEMPT_IDS + 1 (9) ids; linkStatus caps the list
    const { results } = await db()
      .prepare(`SELECT * FROM auth_link_requests WHERE request_id IN (${requestIds.map(() => "?").join(", ")})`)
      .bind(...requestIds)
      .all<LinkRow>();
    return new Map(results.map((row) => [row.request_id, row]));
  };

  const attemptIdOf = (body: Record<string, unknown>): string | null => {
    if (body.attemptId === undefined) return "";
    const attemptId = text(body.attemptId);
    return SIGN_IN_ATTEMPT_ID_PATTERN.test(attemptId) ? attemptId : null;
  };

  const storeIssuedSession = async (
    row: LinkRow,
    binding: IssuedBinding,
    issued: IssuedSession,
  ): Promise<"stored" | "done" | "rejected" | "lost"> => {
    const sameIdentity =
      (binding.user_id === null || binding.user_id === issued.userId) &&
      (isSocialRequest(row) || issued.email === row.email);
    if (!sameIdentity) {
      await revokeIssued(issued);
      return "rejected";
    }
    const now = Date.now();
    const stored = await db()
      .prepare(
        `UPDATE auth_link_requests SET status = 'completed', token_enc = ?, to_user_id = ?, completed_at = ?
          WHERE request_id = ? AND email = ? AND status = 'pending' AND expires_at > ?`,
      )
      .bind(await encrypt(issued.token), issued.userId, now, row.request_id, row.email, now)
      .run();
    if ((stored.meta.changes ?? 0) > 0) return "stored";
    await revokeIssued(issued);
    const after = await linkRow(row.request_id);
    return after && after.status !== "pending" ? "done" : "lost";
  };

  const exchangeOtt = async (ott: string): Promise<IssuedSession> => {
    try {
      const result = await config
        .api()
        .verifyOneTimeToken({ body: { token: ott }, headers: new Headers(), returnHeaders: true });
      return issuedSessionOf(result.headers, result.response);
    } catch {
      // Never log the thrown value: it may echo the one-time credential.
      console.error("[auth] Server-side OTT verification failed");
      return { token: "", userId: "", email: "", sessionId: "" };
    }
  };

  const releaseToApp = async (
    ctx: { query?: Record<string, unknown>; headers?: Headers; request?: Request },
    copy: { title: string; detail: string },
    path: string,
  ): Promise<Response> => {
    const requestId = text(ctx.query?.requestId);
    const ott = readOttCookie(ctx.headers);
    const row = REQUEST_ID_PATTERN.test(requestId) ? await linkRow(requestId) : null;
    const isPost = ctx.request?.method === "POST";
    const stale = row?.status === "pending" ? (row.expires_at <= Date.now() ? "expired" : !ott ? "no_cookie" : null) : null;
    const expiredPage = (reason: string) => {
      console.warn(JSON.stringify({ event: "auth_handoff_stale", path, method: isPost ? "POST" : "GET", reason }));
      return withClearedOttCookie(confirmPage(EXPIRED_COPY, null, config.websiteUrl));
    };
    const bindingOf = async (pending: LinkRow): Promise<IssuedBinding | string> => {
      if (isSocialRequest(pending) !== (path === SOCIAL_VERIFY_PATH)) return "wrong_flow";
      return (await issuedFor("ott", ott, pending)) ?? "not_for_request";
    };
    if (!isPost) {
      if (stale) return expiredPage(stale);
      if (row?.status !== "pending") return withClearedOttCookie(doneRedirect());
      const binding = await bindingOf(row);
      if (typeof binding === "string") return expiredPage(binding);
      const action = `${config.backendUrl}/api/auth${path}?requestId=${encodeURIComponent(requestId)}`;
      return confirmPage(copy, action, config.websiteUrl);
    }
    if (!isSameOriginPost(ctx.request)) return bridgeResponse(403);
    if (stale) return expiredPage(stale);
    if (row?.status === "pending") {
      const binding = await bindingOf(row);
      if (typeof binding === "string") return expiredPage(binding);
      const issued = await exchangeOtt(ott);
      if (issued.token && issued.userId) {
        const outcome = await storeIssuedSession(row, binding, issued);
        if (outcome === "rejected" || outcome === "lost") return expiredPage(`session_${outcome}`);
      } else {
        let after = await linkRow(requestId);
        if (after?.status === "pending") {
          await Effect.runPromise(Effect.sleep(TWIN_SUBMIT_WAIT_MS));
          after = await linkRow(requestId);
        }
        if (after?.status === "pending") return expiredPage("ott_rejected");
      }
    }
    return withClearedOttCookie(doneRedirect(303));
  };

  const landingQuery = (query: Record<string, unknown> | undefined): MagicLinkVerifyQuery | null => {
    const token = text(query?.token);
    if (!MAGIC_LINK_TOKEN_PATTERN.test(token)) return null;
    const out: MagicLinkVerifyQuery = { token };
    for (const key of ["callbackURL", "errorCallbackURL", "newUserCallbackURL"] as const) {
      const value = text(query?.[key]);
      if (value) out[key] = value;
    }
    return out;
  };

  const landingAction = (query: MagicLinkVerifyQuery): string =>
    `${config.backendUrl}/api/auth${MAGIC_LINK_LANDING_PATH}?${new URLSearchParams(query).toString()}`;

  // Read straight from the table: Better Auth's own lookup also prunes expired rows, and a page a
  // mail scanner opens must change nothing.
  const magicLinkUsable = async (token: string): Promise<boolean> => {
    const row = await db()
      .prepare(
        `SELECT "expiresAt" AS expiresAt FROM "verification" WHERE "identifier" = ? ORDER BY "createdAt" DESC LIMIT 1`,
      )
      .bind(`magic-link:${await sha256Base64Url(token)}`)
      .first<{ expiresAt: string | number }>();
    if (!row) return false;
    const at = typeof row.expiresAt === "number" ? row.expiresAt : Date.parse(row.expiresAt);
    return Number.isFinite(at) && at > Date.now();
  };

  const openMagicLink = async (ctx: {
    query?: Record<string, unknown>;
    request?: Request;
    context: { isTrustedOrigin(url: string, settings?: { allowRelativePaths: boolean }): boolean };
  }): Promise<Response> => {
    const isPost = ctx.request?.method === "POST";
    const expiredPage = (reason: string) => {
      console.warn(JSON.stringify({ event: "auth_magic_link_stale", method: isPost ? "POST" : "GET", reason }));
      return confirmPage(EXPIRED_COPY, null, config.websiteUrl);
    };
    const query = landingQuery(ctx.query);
    if (!query) return expiredPage("malformed");
    for (const value of [query.callbackURL, query.errorCallbackURL, query.newUserCallbackURL]) {
      if (!value) continue;
      let decoded = "";
      try {
        decoded = decodeURIComponent(value);
      } catch {
        return bridgeResponse(403);
      }
      if (!ctx.context.isTrustedOrigin(decoded, { allowRelativePaths: true })) return bridgeResponse(403);
    }
    const target = handoffTargetOf(config.backendUrl, query.callbackURL);
    if (target && target.flow !== "email") return expiredPage("wrong_flow");
    const requestId = target?.requestId ?? null;
    const row = requestId ? await linkRow(requestId) : null;
    let binding: IssuedBinding | null = null;
    if (requestId) {
      if (row && row.status !== "pending") return doneRedirect(isPost ? 303 : 302);
      if (!row || row.expires_at <= Date.now()) return expiredPage("request_expired");
      if (isSocialRequest(row)) return expiredPage("wrong_flow");
      binding = await issuedFor("magic-link", query.token, row);
      if (!binding) return expiredPage("link_not_for_request");
    }
    if (!isPost) {
      if (!(await magicLinkUsable(query.token))) return expiredPage("link_used_or_expired");
      // A form's redirect must also pass form-action, so the page allows where the link returns to.
      const redirectOrigins = [query.callbackURL, query.errorCallbackURL, query.newUserCallbackURL].flatMap((value) => {
        try {
          return value ? [new URL(decodeURIComponent(value), config.backendUrl).origin] : [];
        } catch {
          return [];
        }
      });
      const fromApp = appEmailRequestId(config.websiteUrl, query.callbackURL);
      return confirmPage(
        requestId ? CONFIRM_COPY.app : fromApp ? APP_EMAIL_CONFIRM_COPY : EMAIL_CONFIRM_COPY,
        landingAction(query),
        config.websiteUrl,
        redirectOrigins,
      );
    }
    if (!isSameOriginPost(ctx.request)) return bridgeResponse(403);
    const headers = new Headers(ctx.request?.headers);
    if (!requestId || !row || !binding) {
      return await config.api().magicLinkVerify({ query, headers, asResponse: true });
    }
    const verified = await config
      .api()
      .magicLinkVerify({ query: { token: query.token }, headers, asResponse: true })
      .catch(() => null);
    const issued =
      verified?.status === 200
        ? issuedSessionOf(verified.headers, (await verified.json().catch(() => null)) as IssuedSessionBody)
        : null;
    if (issued?.token && issued.userId) {
      const outcome = await storeIssuedSession(row, binding, issued);
      return outcome === "stored" || outcome === "done" ? doneRedirect(303) : expiredPage(`session_${outcome}`);
    }
    let after = await linkRow(requestId);
    if (after?.status === "pending") {
      await Effect.runPromise(Effect.sleep(TWIN_SUBMIT_WAIT_MS));
      after = await linkRow(requestId);
    }
    if (after && after.status !== "pending") return doneRedirect(303);
    return expiredPage("link_rejected");
  };

  return {
    id: "stella-handoff",
    hooks: {
      before: [
        {
          // Better Auth spends the email link on a GET, so a mail scanner opening it would use it
          // up. Browser visits go to the confirming page instead; only its POST spends the link.
          // Server-side calls carry no request and are unaffected.
          matcher: (ctx) => ctx.path === MAGIC_LINK_VERIFY_PATH && Boolean(ctx.request),
          handler: createAuthMiddleware(async (ctx) => {
            const search = ctx.request ? new URL(ctx.request.url).search : "";
            throw ctx.redirect(`${config.backendUrl}/api/auth${MAGIC_LINK_LANDING_PATH}${search}`);
          }),
        },
      ],
    },
    endpoints: {
      linkOpen: createAuthEndpoint(
        MAGIC_LINK_LANDING_PATH,
        { method: ["GET", "POST"], metadata: { allowedMediaTypes: [FORM_MEDIA_TYPE] } },
        async (ctx) => openMagicLink(ctx),
      ),

      linkSend: createAuthEndpoint("/link/send", { method: "POST" }, async (ctx) => {
        const body = isRecord(ctx.body) ? ctx.body : null;
        if (!body) return fail(400, "Invalid JSON body");
        const email = text(body.email).toLowerCase();
        if (!email || !EMAIL_PATTERN.test(email)) return fail(400, "A valid email is required.");
        if (isDisposableEmail(email)) return reply({ error: "email_not_supported" }, 400);
        const claimHash = text(body.claimHash);
        if (!CLAIM_HASH_PATTERN.test(claimHash)) return fail(400, "A valid claimHash is required");
        const attemptId = attemptIdOf(body);
        if (attemptId === null) return fail(400, "A valid attemptId is required");
        const request = await startLinkRequest({ attemptId, email, claimHash });
        if (!request) return reply({ error: "attempt_conflict" }, 409);
        const { requestId, expiresAt } = request;
        try {
          await config.api().signInMagicLink({
            body: { email, callbackURL: `${config.backendUrl}/api/auth/link/verify?requestId=${encodeURIComponent(requestId)}` },
            headers: new Headers({ origin: config.backendUrl }),
          });
        } catch (error) {
          if (error instanceof APIError && error.statusCode === 429) throw error;
          console.error("[auth] Failed to send magic link:", error instanceof Error ? error.message : String(error));
          return fail(500, "Failed to send sign-in email.");
        }
        return started(requestId, expiresAt);
      }),

      linkStatus: createAuthEndpoint("/link/status", { method: "GET" }, async (ctx) => {
        const requestId = text(ctx.query?.requestId);
        if (!requestId) return fail(400, "requestId is required");
        const now = Date.now();
        const others = text(ctx.query?.requestIds)
          .split(",")
          .map((id) => id.trim())
          .filter((id) => REQUEST_ID_PATTERN.test(id));
        const asked = [...new Set([requestId, ...others].filter((id) => REQUEST_ID_PATTERN.test(id)))].slice(
          0,
          MAX_STATUS_ATTEMPT_IDS + 1,
        );
        const rows = await linkRows(asked);
        const row = rows.get(requestId) ?? null;
        if (others.length === 0) {
          if (!row) return fail(404, "Request not found");
          return reply(statusEntry(row, now));
        }
        const attempts = Object.fromEntries(asked.map((id) => [id, statusEntry(rows.get(id) ?? null, now)]));
        return reply({ ...statusEntry(row, now), attempts });
      }),

      linkClaim: createAuthEndpoint("/link/claim", { method: "POST" }, async (ctx) => {
        const body = isRecord(ctx.body) ? ctx.body : {};
        const requestId = text(body.requestId);
        const claimSecret = text(body.claimSecret);
        if (!REQUEST_ID_PATTERN.test(requestId) || !CLAIM_SECRET_PATTERN.test(claimSecret)) {
          return fail(400, "Unable to claim sign-in");
        }
        const row = await linkRow(requestId);
        if (!row) return fail(400, "Unable to claim sign-in");
        const attempts = row.claim_attempts + 1;
        if (attempts > MAX_CLAIM_ATTEMPTS) {
          await db().prepare("DELETE FROM auth_link_requests WHERE request_id = ?").bind(requestId).run();
          if (isAppBrowserRequest(row)) countAppSignIn("claim_refused");
          return fail(400, "Unable to claim sign-in");
        }
        const now = Date.now();
        const fresh =
          (row.status === "completed" || row.status === "claimed") &&
          row.completed_at !== null &&
          now <= row.completed_at + (isAppBrowserRequest(row) ? APP_BROWSER_CLAIM_WINDOW_MS : CLAIM_WINDOW_MS) &&
          now <= row.expires_at;
        let proof: string | null = await sha256Base64Url(claimSecret);
        if (isAppBrowserRequest(row)) {
          const code = normalizeAppSignInCode(text(body.code));
          proof = code ? await appBrowserClaimHash(proof, code) : null;
        }
        if (!fresh || !row.token_enc || !proof || !hashesMatch(row.claim_hash, proof)) {
          await db()
            .prepare("UPDATE auth_link_requests SET claim_attempts = ? WHERE request_id = ?")
            .bind(attempts, requestId)
            .run();
          if (isAppBrowserRequest(row)) countAppSignIn("claim_refused");
          return fail(400, "Unable to claim sign-in");
        }
        let firstClaim = false;
        if (row.status === "claimed") {
          console.log(JSON.stringify({ event: "auth_link_claim_repeat" }));
        } else {
          const claimed = await db()
            .prepare("UPDATE auth_link_requests SET status = 'claimed' WHERE request_id = ? AND status = 'completed'")
            .bind(requestId)
            .run();
          firstClaim = (claimed.meta.changes ?? 0) > 0;
        }
        try {
          const token = await symmetricDecrypt({ key: config.cipherKey, data: row.token_enc });
          if (!token.trim()) throw new Error("empty token");
          if (firstClaim && isAppBrowserRequest(row)) countAppSignIn("claimed");
          return reply({ token });
        } catch {
          console.error("[auth] Sign-in claim decryption failed");
          return fail(500, "Unable to claim sign-in");
        }
      }),

      linkVerify: createAuthEndpoint(
        "/link/verify",
        { method: ["GET", "POST"], metadata: { allowedMediaTypes: [FORM_MEDIA_TYPE] } },
        async (ctx) => releaseToApp(ctx, CONFIRM_COPY.app, "/link/verify"),
      ),

      desktopSocialStart: createAuthEndpoint("/desktop-social/start", { method: "POST" }, async (ctx) => {
        const body = isRecord(ctx.body) ? ctx.body : null;
        if (!body) return fail(400, "Invalid JSON body");
        const claimHash = text(body.claimHash);
        if (!CLAIM_HASH_PATTERN.test(claimHash)) return fail(400, "A valid claimHash is required");
        const attemptId = attemptIdOf(body);
        if (attemptId === null) return fail(400, "A valid attemptId is required");
        const request = await startLinkRequest({ attemptId, email: "desktop-social:google", claimHash });
        if (!request) return reply({ error: "attempt_conflict" }, 409);
        const { requestId, expiresAt } = request;
        const callbackURL = `${config.backendUrl}/api/auth/desktop-social/verify?requestId=${encodeURIComponent(requestId)}`;
        return started(requestId, expiresAt, { callbackURL });
      }),

      desktopSocialVerify: createAuthEndpoint(
        "/desktop-social/verify",
        { method: ["GET", "POST"], metadata: { allowedMediaTypes: [FORM_MEDIA_TYPE] } },
        async (ctx) => releaseToApp(ctx, CONFIRM_COPY.desktop, "/desktop-social/verify"),
      ),

      appEmailVerify: createAuthEndpoint("/link/app-email", { method: "POST" }, async (ctx) => {
        const body = isRecord(ctx.body) ? ctx.body : {};
        const requestId = text(body.requestId);
        const launch = text(body.launch);
        const marker = await launchMarker(launch);
        const code = normalizeAppSignInCode(text(body.code));
        if (!marker || !REQUEST_ID_PATTERN.test(requestId) || !code) return fail(400, "invalid_code");
        const now = Date.now();
        // Reserve the attempt atomically, including concurrent guesses. Better Auth spends the
        // same one-use credential for the link and the code, whichever is verified first.
        const challenge = await db().prepare(
          `UPDATE verification SET value = json_set(value, '$.attempts', json_extract(value, '$.attempts') + 1)
           WHERE id = ? AND expiresAt > ? AND json_extract(value, '$.attempts') < ?
             AND EXISTS (SELECT 1 FROM auth_link_requests WHERE request_id = ? AND email = ?
                         AND status = 'pending' AND expires_at > ?)
           RETURNING json_extract(value, '$.sealed') AS sealed, json_extract(value, '$.attempts') AS attempts`,
        ).bind(await emailCodeId(requestId, launch), new Date(now).toISOString(), MAX_CLAIM_ATTEMPTS, requestId, marker, now)
          .first<{ sealed: string; attempts: number }>();
        if (!challenge) return fail(410, "code_unavailable");
        const saved = JSON.parse(await symmetricDecrypt({ key: config.cipherKey, data: challenge.sealed })) as {
          code: string; token: string; email: string;
        };
        if (!hashesMatch(saved.code, code) || saved.email !== text(body.email).toLowerCase()) {
          return challenge.attempts >= MAX_CLAIM_ATTEMPTS ? fail(410, "code_unavailable") : fail(400, "invalid_code");
        }
        const verified = await config.api().magicLinkVerify({
          query: { token: saved.token }, headers: new Headers(ctx.request?.headers), asResponse: true,
        });
        const bearer = verified.headers.get("set-auth-token");
        if (!verified.ok || !bearer) return fail(410, "code_unavailable");
        return Response.json({ status: true }, { headers: { ...noStore, "set-auth-token": bearer } });
      }),

      appSignInStart: createAuthEndpoint("/app-sign-in/start", { method: "POST" }, async (ctx) => {
        const body = isRecord(ctx.body) ? ctx.body : null;
        if (!body) return fail(400, "Invalid JSON body");
        const claimHash = text(body.claimHash);
        if (!CLAIM_HASH_PATTERN.test(claimHash)) return fail(400, "A valid claimHash is required");
        const launchHash = text(body.launchHash);
        if (!CLAIM_HASH_PATTERN.test(launchHash)) return fail(400, "A valid launchHash is required");
        const attemptId = attemptIdOf(body);
        if (!attemptId) return fail(400, "A valid attemptId is required");
        const request = await startLinkRequest({ attemptId, email: `${APP_BROWSER_PREFIX}${launchHash}`, claimHash });
        if (!request) return reply({ error: "attempt_conflict" }, 409);
        if (!request.repeat) countAppSignIn("started");
        const { requestId, expiresAt } = request;
        const signInURL = new URL(APP_SIGN_IN_PAGE_PATH, config.websiteUrl);
        signInURL.searchParams.set(APP_SIGN_IN_REQUEST_PARAM, requestId);
        return started(requestId, expiresAt, { signInURL: signInURL.toString() });
      }),

      appSignInApprove: createAuthEndpoint(
        "/app-sign-in/approve",
        { method: "POST", use: [sessionMiddleware], requireHeaders: true },
        async (ctx) => {
          const body = isRecord(ctx.body) ? ctx.body : {};
          const requestId = text(body.requestId);
          if (!REQUEST_ID_PATTERN.test(requestId)) return fail(400, "A valid requestId is required");
          const launch = text(body.launch);
          const { user } = ctx.context.session;
          if ((user as { isAnonymous?: boolean | null }).isAnonymous === true) {
            return reply({ error: "sign_in_required" }, 403);
          }
          const row = await linkRow(requestId);
          const now = Date.now();
          if (!row || !isAppBrowserRequest(row) || row.expires_at <= now) {
            if (!row || isAppBrowserRequest(row)) countAppSignIn("refused_expired");
            return reply({ error: "expired" }, 410);
          }
          if (row.status !== "pending") {
            countAppSignIn("refused_used");
            return reply({ error: "already_used" }, 409);
          }
          const marker = await launchMarker(launch);
          if (!marker || !hashesMatch(row.email, marker)) {
            countAppSignIn("refused_other_browser");
            return reply({ error: "other_browser" }, 403);
          }
          const userAgent = ctx.request?.headers.get("user-agent")?.slice(0, 400);
          const ipAddress = ctx.request?.headers.get("cf-connecting-ip") ?? undefined;
          const session = (await ctx.context.internalAdapter.createSession(user.id, false, {
            ...(userAgent ? { userAgent } : {}),
            ...(ipAddress ? { ipAddress } : {}),
          })) as { id: string; token: string } | null;
          if (!session?.token) return fail(500, "Couldn't finish signing in.");
          const issued: IssuedSession = {
            token: encodeURIComponent(`${session.token}.${await makeSignature(session.token, ctx.context.secret)}`),
            userId: user.id,
            email: "",
            sessionId: session.id,
          };
          const code = newAppSignInCode((count) => crypto.getRandomValues(new Uint8Array(count)));
          const stored = await db()
            .prepare(
              `UPDATE auth_link_requests
                  SET status = 'completed', token_enc = ?, to_user_id = ?, completed_at = ?, claim_hash = ?, email = ?
                WHERE request_id = ? AND email = ? AND status = 'pending' AND expires_at > ? AND claim_hash = ?`,
            )
            .bind(
              await encrypt(issued.token),
              user.id,
              now,
              await appBrowserClaimHash(row.claim_hash, code),
              APP_BROWSER_PREFIX,
              requestId,
              marker,
              now,
              row.claim_hash,
            )
            .run();
          if ((stored.meta.changes ?? 0) === 0) {
            await revokeIssued(issued);
            countAppSignIn("refused_used");
            return reply({ error: "already_used" }, 409);
          }
          countAppSignIn("approved");
          return reply({ code, expiresInMs: Math.max(0, row.expires_at - now) });
        },
      ),

      browserSocialStart: createAuthEndpoint("/browser-social/start", { method: "POST" }, async (ctx) => {
        const origin = ctx.headers?.get("origin") ?? "";
        const body = isRecord(ctx.body) ? ctx.body : null;
        if (!body) return fail(400, "Invalid JSON body");
        if (!config.browserClientOrigins.includes(origin)) return fail(400, "Invalid browser auth return target.");
        const returnTo = normalizeReturnTarget(text(body.returnTo), origin);
        if (!returnTo) return fail(400, "Invalid browser auth return target.");
        const requestId = crypto.randomUUID();
        const now = Date.now();
        const callbackURL = `${config.backendUrl}/api/auth/browser-social/verify?requestId=${encodeURIComponent(requestId)}`;
        await db()
          .prepare(
            `INSERT INTO auth_browser_handoffs
               (request_id, provider, from_user_id, return_origin, return_to, status, expires_at, created_at)
             VALUES (?, 'google', '', ?, ?, 'pending', ?, ?)`,
          )
          .bind(requestId, origin, returnTo, now + BROWSER_SOCIAL_HANDOFF_EXPIRY_MS, now)
          .run();
        return reply({ callbackURL });
      }),

      browserSocialVerify: createAuthEndpoint("/browser-social/verify", { method: "GET" }, async (ctx) => {
        const requestId = text(ctx.query?.requestId);
        const ott = readOttCookie(ctx.headers);
        if (!REQUEST_ID_PATTERN.test(requestId) || !ott || !OTT_PATTERN.test(ott)) return bridgeResponse(400);
        const consumed = await db()
          .prepare(
            `UPDATE auth_browser_handoffs SET status = 'consumed', consumed_at = ?
              WHERE request_id = ? AND status = 'pending' AND expires_at > ?
              RETURNING return_origin AS returnOrigin, return_to AS returnTo`,
          )
          .bind(Date.now(), requestId, Date.now())
          .first<{ returnOrigin: string; returnTo: string }>();
        if (!consumed) return bridgeResponse(410);
        const returnTo = normalizeReturnTarget(consumed.returnTo, consumed.returnOrigin);
        if (!returnTo) return bridgeResponse(400);
        const target = new URL(returnTo);
        target.hash = new URLSearchParams({ ott }).toString();
        return withClearedOttCookie(bridgeResponse(302, target.toString()));
      }),

      integrityChallenge: createAuthEndpoint("/integrity/challenge", { method: "POST" }, async (ctx) => {
        const purpose = isRecord(ctx.body) ? ctx.body.purpose : undefined;
        if (!isAppIntegrityPurpose(purpose)) return reply({ error: "invalid_purpose" }, 400);
        return reply(await issueIntegrityNonce(config.env, purpose));
      }),
    },
  } satisfies BetterAuthPlugin;
};
