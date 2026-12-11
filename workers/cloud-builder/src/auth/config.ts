type AuthEnv = Cloudflare.Env;

export const TEST_ACCOUNT_EMAIL_SUFFIX = "@test.stella.local";
const DEFAULT_WEBSITE_URL = "https://stella.sh";

export const configured = (env: unknown, name: string): string | undefined => {
  const value = (env as Record<string, unknown>)[name];
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
};

export const backendUrl = (env: Pick<AuthEnv, "CLOUD_BUILDER_PUBLIC_URL">): string =>
  (env.CLOUD_BUILDER_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");

export const authUrl = (env: AuthEnv): string =>
  (configured(env, "STELLA_AUTH_URL") ?? backendUrl(env)).replace(/\/+$/, "");

const localDevOriginsEnabled = (env: unknown): boolean => configured(env, "STELLA_LOCAL_DEV_ORIGINS") === "1";

export const websiteUrl = (env: unknown): string =>
  (configured(env, "STELLA_WEBSITE_URL") ?? DEFAULT_WEBSITE_URL).replace(/\/+$/, "");

export const browserClientOrigins = (env: unknown): string[] => [
  websiteUrl(env),
  DEFAULT_WEBSITE_URL,
  ...(localDevOriginsEnabled(env) ? ["http://localhost:3000", "http://localhost:57314"] : []),
  "http://127.0.0.1:57314",
  "stella-app://desktop",
];

export const testAccountsEnabled = (env: unknown): boolean => configured(env, "STELLA_TEST_ACCOUNTS") === "1";

const DAY_SECONDS = 24 * 60 * 60;
export const SESSION_EXPIRES_IN_SECONDS = 7 * DAY_SECONDS;
export const SESSION_UPDATE_AGE_SECONDS = DAY_SECONDS;
export const STELLA_JWT_AUDIENCE = "stella";
export const STELLA_JWT_TTL_SECONDS = 15 * 60;

export const stellaJwtClaims = (
  env: unknown,
  user: { isAnonymous?: unknown; identityLevel?: unknown; email?: string | null },
  session: { id: string },
): Record<string, unknown> => ({
  sid: session.id,
  ...(user.isAnonymous === true ? { anon: true } : {}),
  idl: typeof user.identityLevel === "number" ? user.identityLevel : 0,
  ...(testAccountsEnabled(env) && user.email?.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX) ? { tst: true } : {}),
});

export const trustedOrigins = (env: AuthEnv): string[] => {
  const scheme = configured(env, "STELLA_MOBILE_SCHEME") ?? "stella-mobile";
  return Array.from(
    new Set([
      backendUrl(env),
      authUrl(env),
      ...browserClientOrigins(env),
      // Native callbacks; platforms serialize the empty path with two or three slashes.
      `${scheme}://`,
      `${scheme}:///`,
      "https://appleid.apple.com",
    ]),
  );
};

export const escapeHtmlAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const parseMailbox = (value: string): string | { email: string; name: string } => {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (!match) return value.trim();
  const name = match[1]!.trim();
  return name ? { email: match[2]!.trim(), name } : match[2]!.trim();
};

export type OutgoingEmail = {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
};

export type EmailTransport = "cloudflare" | "resend";

type TransportConfig = { binding?: SendEmail; cloudflareFrom?: string; resendKey?: string; resendFrom?: string };

const transportConfig = (env: AuthEnv): TransportConfig => {
  const binding = (env as { EMAIL?: SendEmail }).EMAIL;
  const cloudflareFrom = binding ? configured(env, "STELLA_EMAIL_FROM") : undefined;
  const resendKey = configured(env, "RESEND_API_KEY");
  const resendFrom = resendKey ? configured(env, "RESEND_FROM") ?? configured(env, "STELLA_EMAIL_FROM") : undefined;
  return { binding, cloudflareFrom, resendKey, resendFrom };
};

/** The transports this Stella can send through, idempotent ones (Resend honours Idempotency-Key for 24 h) first. */
export const emailTransports = (env: AuthEnv): EmailTransport[] => {
  const config = transportConfig(env);
  return [
    ...(config.resendFrom ? (["resend"] as const) : []),
    ...(config.binding && config.cloudflareFrom ? (["cloudflare"] as const) : []),
  ];
};

/**
 * The provider may or may not have accepted the message (the request timed out or the
 * connection broke after it was sent). Only an idempotent retry with the same key is safe.
 */
export class EmailOutcomeUnknownError extends Error {}

/**
 * Sends through exactly one transport, never falling over to another: a caller that must
 * not send twice decides what to do after a failure. `idempotencyKey` is passed to Resend.
 */
export const sendEmailVia = async (
  env: AuthEnv,
  transport: EmailTransport,
  message: OutgoingEmail,
  options: { idempotencyKey?: string } = {},
): Promise<void> => {
  const { binding, cloudflareFrom, resendKey, resendFrom } = transportConfig(env);
  const { replyTo, ...content } = message;
  if (transport === "cloudflare") {
    if (!binding || !cloudflareFrom) throw new Error("Cloudflare email is not set up on this Stella.");
    await binding.send({ from: parseMailbox(cloudflareFrom), ...content, ...(replyTo ? { replyTo } : {}) });
    return;
  }
  if (!resendFrom) throw new Error("Resend is not set up on this Stella.");
  let response: Response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${resendKey}`,
        "content-type": "application/json",
        ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
      },
      body: JSON.stringify({ from: resendFrom, ...content, ...(replyTo ? { reply_to: replyTo } : {}) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new EmailOutcomeUnknownError(`Resend did not answer (${error instanceof Error ? error.message : String(error)}).`);
  }
  // 5xx, and 409 for a request with the same key still in flight, may have been accepted.
  if (response.status >= 500 || response.status === 409) {
    throw new EmailOutcomeUnknownError(`Resend failed (${response.status}).`);
  }
  if (!response.ok) throw new Error(`Resend refused the email (${response.status}).`);
};

export const sendEmail = async (env: AuthEnv, message: OutgoingEmail): Promise<EmailTransport> => {
  const { binding, cloudflareFrom, resendFrom } = transportConfig(env);
  if (!cloudflareFrom && !resendFrom) throw new Error("Email is not set up on this Stella.");
  if (binding && cloudflareFrom) {
    try {
      await sendEmailVia(env, "cloudflare", message);
      return "cloudflare";
    } catch (error) {
      if (!resendFrom) throw error;
    }
  }
  await sendEmailVia(env, "resend", message);
  return "resend";
};

export const sendAccountEmail = async (
  env: AuthEnv,
  email: string,
  build: (logoSrc: string) => { subject: string; html: string },
  event: string,
): Promise<void> => {
  if (testAccountsEnabled(env) && email.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX)) {
    console.log(JSON.stringify({ event, provider: "test_account_log", subject: build("").subject }));
    return;
  }
  const logo = configured(env, "STELLA_EMAIL_LOGO_URL") ?? `${websiteUrl(env)}/stella-logo.png`;
  const provider = await sendEmail(env, { to: email, ...build(escapeHtmlAttribute(logo)) });
  console.log(JSON.stringify({ event, provider }));
};

const isLoggedTestEmail = (env: AuthEnv, email: string): boolean =>
  testAccountsEnabled(env) && email.endsWith(TEST_ACCOUNT_EMAIL_SUFFIX);

/** `sendAccountEmail` through one named transport with an idempotency key; test accounts are only logged. */
export const sendAccountEmailVia = async (
  env: AuthEnv,
  email: string,
  build: (logoSrc: string) => { subject: string; html: string },
  event: string,
  transport: EmailTransport,
  idempotencyKey: string,
): Promise<void> => {
  if (isLoggedTestEmail(env, email)) {
    console.log(JSON.stringify({ event, provider: "test_account_log", transport, subject: build("").subject }));
    return;
  }
  const logo = configured(env, "STELLA_EMAIL_LOGO_URL") ?? `${websiteUrl(env)}/stella-logo.png`;
  await sendEmailVia(env, transport, { to: email, ...build(escapeHtmlAttribute(logo)) }, { idempotencyKey });
  console.log(JSON.stringify({ event, provider: transport }));
};
