// The passkey stack's tsyringe needs this evaluating ahead of it in this chunk.
import "reflect-metadata";
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  sensitiveSessionMiddleware,
  sessionMiddleware,
} from "better-auth/api";
import { bearer, jwt, magicLink, oneTimeToken } from "better-auth/plugins";
import { expo } from "@better-auth/expo";

// Loaded after this module's static imports (reflect-metadata first): the
// SimpleWebAuthn stack's tsyringe container throws at evaluation time when
// the Reflect polyfill has not run yet, and bundler chunk order does not
// otherwise guarantee it.
const { passkey } = await import("@better-auth/passkey");
import { importPKCS8, SignJWT } from "jose";
import { bearerCredential } from "../../../shared/bearer.js";
import { isDisposableEmail } from "./disposable-email-domains.js";
import {
  buildMagicLinkEmail,
  buildNewSignInAlertEmail,
  getMagicLinkSubject,
  NEW_SIGN_IN_SUBJECT,
} from "./email-templates.js";
import { MAGIC_LINK_EXPIRY_MS, bindMagicLinkToRequest, bindOttToRequest, issueAppEmailCode, magicLinkLandingUrl, stellaHandoff, type HandoffApi } from "./handoff.js";
import { integrityErrorMessage, integrityPurposeForPath, verifyAuthRequestProof } from "./integrity.js";
import { wrapLegacyConfirmationUrl } from "./legacy-link-challenge.js";
import { reserveAuthMail } from "./mail-admission.js";
import { oauthStateBinding } from "./oauth-binding.js";
import { ottCookieHeader } from "./ott-cookie.js";
import { ownerGateStub } from "../rpc-release.js";
import { revokeOwnerSessions, revokeSessionOrSkipReplicas } from "../session-revocation.js";
import { signOutEverywhere } from "./sign-out-everywhere.js";
import { ownerModeRefusesAuthPath } from "../selfhost/owner-mode.js";
import { betterAuthCipherKey, betterAuthKeys } from "../secret-rotation.js";
import { hybridSessionSigner, signHybridSessionJwt } from "./session-jwt.js";
import {
  authUrl,
  backendUrl,
  browserClientOrigins,
  configured,
  escapeHtmlAttribute,
  parseMailbox,
  sendAccountEmail,
  sendEmail,
  SESSION_EXPIRES_IN_SECONDS,
  SESSION_UPDATE_AGE_SECONDS,
  STELLA_JWT_AUDIENCE,
  STELLA_JWT_TTL_SECONDS,
  stellaJwtClaims,
  TEST_ACCOUNT_EMAIL_SUFFIX,
  testAccountsEnabled,
  trustedOrigins,
  websiteUrl,
  type OutgoingEmail,
} from "./config.js";

export {
  authUrl,
  backendUrl,
  browserClientOrigins,
  sendAccountEmail,
  sendEmail,
  testAccountsEnabled,
  trustedOrigins,
  websiteUrl,
  type OutgoingEmail,
};

type AuthEnv = Cloudflare.Env;

const DAY_SECONDS = 24 * 60 * 60;
const APPLE_CLIENT_SECRET_TTL_SECONDS = 180 * DAY_SECONDS;

const APPLE_CLIENT_SECRET_REUSE_MS = DAY_SECONDS * 1000;

let appleClientSecret: { signer: string; value: string; reuseUntilMs: number } | undefined;

const signedAppleClientSecret = async (clientId: string, teamId: string, keyId: string, privateKey: string) => {
  const signer = `${clientId}\n${teamId}\n${keyId}\n${privateKey}`;
  const cached = appleClientSecret;
  if (cached && cached.signer === signer && Date.now() < cached.reuseUntilMs) return cached.value;
  const key = await importPKCS8(privateKey.replace(/\\n/g, "\n"), "ES256");
  const now = Math.floor(Date.now() / 1000);
  const value = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: keyId })
    .setIssuer(teamId)
    .setSubject(clientId)
    .setAudience("https://appleid.apple.com")
    .setIssuedAt(now)
    .setExpirationTime(now + APPLE_CLIENT_SECRET_TTL_SECONDS)
    .sign(key);
  appleClientSecret = { signer, value, reuseUntilMs: now * 1000 + APPLE_CLIENT_SECRET_REUSE_MS };
  return value;
};

const appleProvider = async (env: AuthEnv) => {
  const clientId = configured(env, "APPLE_CLIENT_ID");
  const teamId = configured(env, "APPLE_TEAM_ID");
  const keyId = configured(env, "APPLE_KEY_ID");
  const privateKey = configured(env, "APPLE_PRIVATE_KEY");
  const enabled = Boolean(clientId && teamId && keyId && privateKey);
  const clientSecret = enabled ? await signedAppleClientSecret(clientId!, teamId!, keyId!, privateKey!) : "";
  return {
    clientId: clientId ?? "",
    clientSecret,
    appBundleIdentifier: configured(env, "APPLE_APP_BUNDLE_IDENTIFIER") ?? "com.stella.mobile",
    enabled,
  };
};

const sendMagicLinkEmail = async (env: AuthEnv, email: string, url: string, code?: string): Promise<void> => {
  if (isDisposableEmail(email)) {
    throw new APIError("BAD_REQUEST", { message: "That email provider isn't supported. Use a different address." });
  }
  if (testAccountsEnabled(env) && email.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX)) {
    console.log(JSON.stringify({ event: "auth_magic_link_test_account", email, url }));
    return;
  }
  const binding = (env as { EMAIL?: SendEmail }).EMAIL;
  const cloudflareFrom = binding ? configured(env, "STELLA_EMAIL_FROM") : undefined;
  const resendKey = configured(env, "RESEND_API_KEY");
  const resendFrom = resendKey ? configured(env, "RESEND_FROM") ?? configured(env, "STELLA_EMAIL_FROM") : undefined;
  if (!cloudflareFrom && !resendFrom) {
    throw new APIError("SERVICE_UNAVAILABLE", { message: "Email sign-in isn't set up on this Stella." });
  }
  const logo = configured(env, "STELLA_EMAIL_LOGO_URL") ?? `${websiteUrl(env)}/stella-logo.png`;
  const message = {
    subject: getMagicLinkSubject(undefined),
    html: buildMagicLinkEmail(escapeHtmlAttribute(logo), escapeHtmlAttribute(url), undefined, code),
  };
  if (binding && cloudflareFrom) {
    try {
      const sent = await binding.send({ from: parseMailbox(cloudflareFrom), to: email, ...message });
      console.log(JSON.stringify({ event: "auth_magic_link_sent", provider: "cloudflare", messageId: sent.messageId }));
      return;
    } catch (error) {
      const { code, message: detail } = error as { code?: unknown; message?: unknown };
      console.error(JSON.stringify({
        event: "auth_magic_link_email_service_failed",
        code: typeof code === "string" ? code : null,
        detail: typeof detail === "string" ? detail.slice(0, 300) : null,
      }));
      if (!resendFrom) {
        throw new APIError("SERVICE_UNAVAILABLE", { message: "Stella couldn't send the sign-in email. Try again in a moment." });
      }
    }
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: resendFrom, to: email, ...message }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Resend refused the magic link (${response.status}).`);
  console.log(JSON.stringify({ event: "auth_magic_link_sent", provider: "resend" }));
};

const sendNewSignInAlertEmail = async (
  env: AuthEnv,
  email: string,
  userAgent: string | null,
  ipAddress: string | null,
): Promise<void> => {
  try {
    const binding = (env as { EMAIL?: SendEmail }).EMAIL;
    const cloudflareFrom = binding ? configured(env, "STELLA_EMAIL_FROM") : undefined;
    const resendKey = configured(env, "RESEND_API_KEY");
    const resendFrom = resendKey ? configured(env, "RESEND_FROM") ?? configured(env, "STELLA_EMAIL_FROM") : undefined;
    if (!cloudflareFrom && !resendFrom) return;
    const logo = configured(env, "STELLA_EMAIL_LOGO_URL") ?? `${websiteUrl(env)}/stella-logo.png`;
    const device = [userAgent, ipAddress].filter(Boolean).join(" · ") || "Unknown device";
    const message = {
      subject: NEW_SIGN_IN_SUBJECT,
      html: buildNewSignInAlertEmail(
        escapeHtmlAttribute(logo),
        escapeHtmlAttribute(device),
        escapeHtmlAttribute(new Date().toUTCString()),
      ),
    };
    if (binding && cloudflareFrom) {
      await binding.send({ from: parseMailbox(cloudflareFrom), to: email, ...message });
    } else if (resendKey && resendFrom) {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${resendKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from: resendFrom, to: email, ...message }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Resend refused the alert (${response.status}).`);
    }
    console.log(JSON.stringify({ event: "auth_new_sign_in_alert_sent" }));
  } catch (error) {
    console.error(JSON.stringify({
      event: "auth_new_sign_in_alert_failed",
      detail: error instanceof Error ? error.message.slice(0, 300) : null,
    }));
  }
};

/**
 * Keep Expo's authorization proxy and origin handling without its after-hook,
 * which puts the session cookie in the native callback URL. The one-time
 * token below carries the native return instead.
 */
const expoOAuthProxy = (): BetterAuthPlugin => {
  const { hooks: _cookieRedirect, ...proxy } = expo();
  return proxy as BetterAuthPlugin;
};

const nativeOttRedirect = (env: AuthEnv): BetterAuthPlugin => ({
  id: "stella-native-ott-redirect",
  hooks: {
    after: [
      {
        matcher: (ctx) =>
          Boolean(
            ctx.path?.startsWith("/callback") ||
              ctx.path?.startsWith("/oauth2/callback") ||
              ctx.path?.startsWith("/magic-link/verify"),
          ),
        handler: createAuthMiddleware(async (ctx) => {
          const token = ctx.context.responseHeaders?.get("set-ott")?.trim();
          const redirectTo = ctx.context.responseHeaders?.get("location");
          if (!token || !redirectTo) return;
          const redirectUrl = new URL(redirectTo);
          ctx.context.responseHeaders?.delete("set-ott");
          const requestOrigin = ctx.request ? new URL(ctx.request.url).origin : new URL(ctx.context.baseURL).origin;
          if (redirectUrl.origin === requestOrigin) {
            await bindOttToRequest(env.DB, authUrl(env), {
              ott: token,
              redirectTo: redirectUrl,
              path: ctx.path,
              providerId: typeof ctx.params?.id === "string" ? ctx.params.id : undefined,
              user: ctx.context.newSession?.user,
            });
            ctx.context.responseHeaders?.append("set-cookie", ottCookieHeader(token));
          } else if (redirectUrl.protocol !== "https:" && redirectUrl.protocol !== "http:") {
            // A native app scheme (stella://) never reaches a server, and every
            // shipped mobile build reads the token from the query.
            redirectUrl.searchParams.set("ott", token);
          } else {
            const fragment = new URLSearchParams(redirectUrl.hash.replace(/^#/, ""));
            fragment.set("ott", token);
            redirectUrl.hash = fragment.toString();
          }
          throw ctx.redirect(redirectUrl.toString());
        }),
      },
    ],
  },
});

type EndingSession = { userId: string; sessionId: string };

/** Clients send the signed session token URI-encoded, as bearer() expects. */
const bearerToken = (headers: Headers | null | undefined): string => {
  const credential = bearerCredential(headers?.get("authorization")) ?? "";
  try {
    return decodeURIComponent(credential);
  } catch {
    return "";
  }
};

const endingSession = async (ctx: {
  headers?: Headers | null;
  context: { internalAdapter: { findSession(token: string): Promise<unknown> } };
}): Promise<EndingSession | null> => {
  const bearer = bearerToken(ctx.headers);
  const resolved =
    (await getSessionFromCtx(ctx as never).catch(() => null)) ??
    (bearer ? await ctx.context.internalAdapter.findSession(bearer.split(".")[0]!).catch(() => null) : null);
  const record = resolved as { user?: { id?: unknown }; session?: { id?: unknown } } | null;
  const userId = typeof record?.user?.id === "string" ? record.user.id : "";
  const sessionId = typeof record?.session?.id === "string" ? record.session.id : "";
  if (!userId) return null;
  return { userId, sessionId };
};

/** Better Auth's sign-out deletes a session it failed to read, so end it here, where the row says whose it was. */
const endUnreadSession = async (
  env: AuthEnv,
  ctx: Parameters<Parameters<typeof createAuthMiddleware>[0]>[0],
): Promise<EndingSession | null> => {
  const cookie = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
  const token = cookie || bearerToken(ctx.headers).split(".")[0];
  if (!token || !env.DB) return null;
  return await env.DB.prepare('DELETE FROM "session" WHERE "token" = ? RETURNING "id" AS "sessionId", "userId"')
    .bind(token)
    .first<EndingSession>();
};

export const ownerInternalCall = async (
  env: AuthEnv,
  userId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<void> => {
  const gate = ownerGateStub(env.OWNER_GATES, userId);
  const { ownerGeneration } = await gate.snapshot();
  await gate.ownerInternal({ name, args, ownerGeneration });
};

const signOutEverywhereEndpoint = (env: AuthEnv): BetterAuthPlugin => ({
  id: "stella-sign-out-everywhere",
  endpoints: {
    revokeSessions: createAuthEndpoint(
      "/revoke-sessions",
      { method: "POST", use: [sensitiveSessionMiddleware], requireHeaders: true },
      async (ctx) => {
        await signOutEverywhere(env, ctx.context.session.user.id);
        return ctx.json({ status: true });
      },
    ),
  },
});

const endOwnerSession = async (env: AuthEnv, userId: string, sessionId: string) => {
  await revokeOwnerSessions(env, userId, { sessionId });
  await ownerInternalCall(env, userId, "devices.pushSessionEnded", { sessionId }).catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: "auth_revoke_session_push_teardown_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  });
};

const revokedSessionTeardown = (env: AuthEnv): BetterAuthPlugin => ({
  id: "stella-revoked-session-teardown",
  hooks: {
    before: [
      {
        matcher: (ctx) => ctx.path === "/revoke-session",
        handler: createAuthMiddleware(async (ctx) => {
          const caller = await endingSession(ctx as never);
          const token = typeof (ctx.body as { token?: unknown } | undefined)?.token === "string"
            ? (ctx.body as { token: string }).token
            : "";
          if (!caller) throw new APIError("UNAUTHORIZED");
          if (!token) return;
          const target = (await ctx.context.internalAdapter.findSession(token)) as
            | { session?: { id?: unknown; userId?: unknown } }
            | null;
          const sessionId = typeof target?.session?.id === "string" ? target.session.id : "";
          if (!sessionId || target?.session?.userId !== caller.userId) return;
          await endOwnerSession(env, caller.userId, sessionId);
        }),
      },
      {
        matcher: (ctx) => ctx.path === "/revoke-other-sessions",
        handler: createAuthMiddleware(async (ctx) => {
          const caller = await endingSession(ctx as never);
          if (!caller?.sessionId) throw new APIError("UNAUTHORIZED");
          const sessions = await ctx.context.internalAdapter.listSessions(caller.userId);
          for (const { id } of sessions) if (id !== caller.sessionId) await endOwnerSession(env, caller.userId, id);
        }),
      },
    ],
  },
});

// Better Auth's own /list-sessions only answers a session younger than
// `freshAge` (a day) and hands out every session's token.
const signedInDevices = (env: AuthEnv): BetterAuthPlugin => ({
  id: "stella-signed-in-devices",
  endpoints: {
    listDevices: createAuthEndpoint(
      "/devices",
      { method: "GET", use: [sessionMiddleware], requireHeaders: true },
      async (ctx) => {
        const { session } = ctx.context.session;
        const now = Date.now();
        const sessions = await ctx.context.internalAdapter.listSessions(session.userId, {
          onlyActiveSessions: true,
        });
        const active = sessions.filter(row => new Date(row.expiresAt).getTime() > now);
        const linkedFileCopiesAllowed = active.length > 1 &&
          !(ctx.context.session.user as { isAnonymous?: boolean }).isAnonymous &&
          await ownerGateStub(env.OWNER_GATES, session.userId).linkedFileCopiesAllowed(active.map(row => ({
            id: row.id, createdAt: new Date(row.createdAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(),
          }))).catch(() => false);
        return ctx.json(
          active.map((row) => ({
            id: row.id,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            expiresAt: row.expiresAt,
            ipAddress: row.ipAddress ?? null,
            userAgent: row.userAgent ?? null,
            current: row.id === session.id,
            linkedFileCopiesAllowed,
          })),
        );
      },
    ),
    revokeDevice: createAuthEndpoint(
      "/devices/revoke",
      { method: "POST", use: [sensitiveSessionMiddleware], requireHeaders: true },
      async (ctx) => {
        const sessionId = (ctx.body as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !sessionId) {
          throw new APIError("BAD_REQUEST", { message: "A session id is required." });
        }
        const { session } = ctx.context.session;
        const sessions = await ctx.context.internalAdapter.listSessions(session.userId);
        const target = sessions.find((row) => row.id === sessionId);
        if (!target) throw new APIError("NOT_FOUND", { message: "That session is no longer active." });
        await endOwnerSession(env, session.userId, target.id);
        await ctx.context.internalAdapter.deleteSession(target.token);
        return ctx.json({ ok: true });
      },
    ),
  },
});

const pushSignOutTeardown = (env: AuthEnv): BetterAuthPlugin => ({
  id: "stella-push-sign-out-teardown",
  hooks: {
    before: [
      {
        matcher: (ctx) => ctx.path === "/sign-out",
        handler: createAuthMiddleware(async (ctx) => {
          const ending = (await endingSession(ctx as never)) ?? (await endUnreadSession(env, ctx));
          if (!ending?.sessionId) {
            console.warn(JSON.stringify({ event: "auth_push_teardown_skipped", reason: "no_session" }));
            return;
          }
          // Apps forget the session whatever the answer, so its row goes even when nothing could record it.
          await revokeSessionOrSkipReplicas(env, ending.userId, ending.sessionId).catch(
            (error: unknown) => {
              console.error(
                JSON.stringify({
                  event: "auth_sign_out_revoke_failed",
                  message: error instanceof Error ? error.message : String(error),
                }),
              );
            },
          );
          await ownerInternalCall(env, ending.userId, "devices.pushSessionEnded", {
            sessionId: ending.sessionId,
          }).catch((error: unknown) => {
            console.error(
              JSON.stringify({
                event: "auth_push_teardown_failed",
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          });
        }),
      },
    ],
  },
});

type MailIngress = { request: Request; slackHandoff?: true };

const buildOptions = (env: AuthEnv, api: () => HandoffApi, ingress?: MailIngress) => {
  const backend = backendUrl(env);
  const hybridSigner = hybridSessionSigner(env);
  if (!backend) throw new Error("CLOUD_BUILDER_PUBLIC_URL is required for auth.");
  if (!env.DB) throw new Error("D1 is not bound.");
  const db = env.DB;
  const authKeys = betterAuthKeys(env);
  if (!authKeys) throw new Error("Missing required auth secret: BETTER_AUTH_SECRET");
  const googleClientSecret = configured(env, "GOOGLE_CLIENT_SECRET");

  // Better Auth's in-process handoff calls have no HTTP request. Keep the outer
  // decision on this request's auth instance, never on a client-forwarded header.
  let mailProof: ReturnType<typeof verifyAuthRequestProof> | undefined;
  const deliveryFor = async (mayDefer: boolean) => {
    if (!ingress) throw new APIError("FORBIDDEN", { message: "Sign-in verification is unavailable." });
    const result = await (mailProof ??= verifyAuthRequestProof({
      env, request: ingress.request, purpose: "magic-link", mayDefer: mayDefer || ingress.slackHandoff === true,
    }));
    if (!result.ok) throw new APIError(result.code === "integrity_required" ? "BAD_REQUEST" : "FORBIDDEN", {
      code: result.code, message: integrityErrorMessage(result.code),
    });
    return result.delivery;
  };

  return {
    appName: "Stella",
    secret: authKeys.previous ?? authKeys.current,
    ...(authKeys.versioned ? { secrets: [{ version: 2, value: authKeys.current }] } : {}),
    baseURL: authUrl(env),
    basePath: "/api/auth",
    database: env.DB,
    trustedOrigins: trustedOrigins(env),
    telemetry: { enabled: false },
    session: { expiresIn: SESSION_EXPIRES_IN_SECONDS, updateAge: SESSION_UPDATE_AGE_SECONDS },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/link/send": { window: 60 * 60, max: 10 },
        "/link/status": { window: 60, max: 60 },
        "/link/claim": { window: 60, max: 10 },
        "/desktop-social/start": { window: 60, max: 3 },
        "/link/app-email": { window: 60, max: 20 },
        "/app-sign-in/start": { window: 60, max: 10 },
        "/app-sign-in/approve": { window: 60, max: 10 },
        "/browser-social/start": { window: 60, max: 3 },
        "/integrity/challenge": { window: 60, max: 30 },
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      database: { validateSchema: false },
    },
    user: {
      additionalFields: {
        isAnonymous: { type: "boolean", required: false, defaultValue: false, input: false },
        identityLevel: { type: "number", required: false, defaultValue: 0, input: false },
      },
      deleteUser: { enabled: false },
    },
    account: {
      // Desktop starts Google in the app and finishes in the system browser,
      // and the website sends no cookies, so Better Auth's state cookie never
      // comes back. State is checked against the verification table, and
      // oauthStateBinding() binds it to the browser with its own cookie.
      storeStateStrategy: "database",
      skipStateCookieCheck: true,
      accountLinking: { enabled: true, allowDifferentEmails: true },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ownerModeRefusesAuthPath(env, ctx.path)) {
          throw new APIError("FORBIDDEN", {
            code: "owner_mode",
            message: "This Stella server connects devices by pairing. Ask its owner for a pairing code.",
          });
        }
        const purpose = integrityPurposeForPath(ctx.path);
        if (!purpose || !ctx.request) return;
        await deliveryFor(ctx.path === "/link/send");
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            const social = ctx?.path?.startsWith("/callback") === true;
            return { data: { ...user, isAnonymous: false, identityLevel: social ? 2 : 1 } };
          },
        },
      },
      account: {
        create: {
          after: async (account, ctx) => {
            if (account.providerId !== "google" && account.providerId !== "apple") return;
            await ctx?.context.internalAdapter.updateUser(account.userId, { identityLevel: 2 });
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const deleting = await db.prepare("SELECT 1 FROM account_deletions WHERE user_id = ? AND status = 'deleting'")
              .bind(session.userId).first();
            if (deleting) throw new APIError("FORBIDDEN", { message: "This account is being deleted." });
          },
          after: async (session, ctx) => {
            try {
              const { cancelAccountDeletion } = await import("./account-deletion.js");
              await cancelAccountDeletion(env, session.userId);
            } catch (error) {
              console.error(JSON.stringify({
                event: "account_deletion_cancel_failed",
                message: error instanceof Error ? error.message.slice(0, 300) : String(error),
              }));
            }
            try {
              const adapter = ctx?.context.internalAdapter as
                | {
                    listSessions(userId: string): Promise<Array<{ id: string; userAgent?: string | null }>>;
                    findUserById(userId: string): Promise<{ email?: string; isAnonymous?: boolean } | null>;
                  }
                | undefined;
              if (!adapter) return;
              const user = await adapter.findUserById(session.userId).catch(() => null);
              const email = typeof user?.email === "string" ? user.email : "";
              if (!email || user?.isAnonymous || email.endsWith(".stella.local")) return;
              if (testAccountsEnabled(env) && email.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX)) return;
              const sessions = await adapter.listSessions(session.userId).catch(() => []);
              const prior = sessions.filter((candidate) => candidate.id !== session.id);
              if (prior.length === 0) return;
              const userAgent =
                typeof session.userAgent === "string" ? session.userAgent : null;
              if (userAgent && prior.some((candidate) => candidate.userAgent === userAgent)) return;
              const ipAddress =
                typeof session.ipAddress === "string" ? session.ipAddress : null;
              await sendNewSignInAlertEmail(env, email, userAgent, ipAddress);
            } catch {
            }
          },
        },
      },
    },
    socialProviders: {
      google: {
        clientId: configured(env, "GOOGLE_CLIENT_ID") ?? "",
        clientSecret: googleClientSecret ?? "",
        enabled: Boolean(googleClientSecret),
      },
      apple: () => appleProvider(env),
    },
    plugins: [
      expoOAuthProxy(),
      oauthStateBinding(),
      bearer({ requireSignature: true }),
      signOutEverywhereEndpoint(env),
      revokedSessionTeardown(env),
      signedInDevices(env),
      pushSignOutTeardown(env),
      oneTimeToken({ storeToken: "hashed", expiresIn: 3, disableClientRequest: true, setOttHeaderOnNewSession: true }),
      nativeOttRedirect(env),
      magicLink({
        storeToken: "hashed",
        expiresIn: MAGIC_LINK_EXPIRY_MS / 1000,
        sendMagicLink: async ({ email, url, token, metadata }, ctx) => {
          const delivery = await deliveryFor(false);
          const landing = magicLinkLandingUrl(url);
          const deferred = delivery === "deferred";
          const link = deferred ? await wrapLegacyConfirmationUrl(env, landing) : landing;
          if (!ingress || !env.DB || !await reserveAuthMail(env.DB, authKeys.current, ingress.request, email, deferred)) {
            throw new APIError("TOO_MANY_REQUESTS", { code: "mail_rate_limited", message: "Too many sign-in emails. Use an email you already requested or try again later." });
          }
          await bindMagicLinkToRequest(env.DB, authUrl(env), { email, url, token });
          const code = typeof metadata?.launch === "string" && !deferred
            ? await issueAppEmailCode(env.DB, betterAuthCipherKey(authKeys), websiteUrl(env), { email, url, token }, metadata.launch)
            : undefined;
          await sendMagicLinkEmail(env, email, link, code);
          if (code) ctx?.setHeader("x-stella-email-code", "1");
        },
      }),
      jwt({
        jwks: {
          keyPairConfig: { alg: "RS256", modulusLength: 2048 },
          ...(hybridSigner ? { remoteUrl: `${backend}/api/auth/jwks` } : {}),
        },
        jwt: {
          issuer: backend,
          audience: STELLA_JWT_AUDIENCE,
          expirationTime: `${STELLA_JWT_TTL_SECONDS}s`,
          definePayload: ({ user, session }) => stellaJwtClaims(env, user, session),
          ...(hybridSigner ? { sign: (payload) => signHybridSessionJwt(payload, hybridSigner) } : {}),
        },
      }),
      // Passkeys bind to the auth domain.
      passkey({
        rpID: (() => {
          try {
            return new URL(authUrl(env)).hostname;
          } catch {
            return "localhost";
          }
        })(),
        rpName: "Stella",
        origin: Array.from(
          new Set([authUrl(env), backend, websiteUrl(env)]),
        ),
      }),
      stellaHandoff({
        env,
        backendUrl: authUrl(env),
        websiteUrl: websiteUrl(env),
        cipherKey: betterAuthCipherKey(authKeys),
        browserClientOrigins: browserClientOrigins(env),
        api,
      }),
    ],
  } satisfies BetterAuthOptions;
};

const makeAuth = (env: AuthEnv, ingress?: MailIngress) => {
  const self: { auth?: { api: unknown } } = {};
  const auth = betterAuth(buildOptions(env, () => self.auth!.api as HandoffApi, ingress));
  self.auth = auth;
  return auth;
};

export type Auth = ReturnType<typeof makeAuth>;

/**
 * A new Better Auth for every request. One kept across requests holds promises
 * started by whichever request built it (its `$context` init, its verification
 * locks); once that request ends while one is still pending, every later request
 * in the isolate fails with "This promise was created by a request that has
 * since ended". Call it once per request and pass the instance along.
 */
export const createAuth = (env: AuthEnv, ingress?: MailIngress): Auth => makeAuth(env, ingress);
