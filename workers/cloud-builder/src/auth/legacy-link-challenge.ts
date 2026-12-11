// Old clients keep their existing handoff: the email contains a sealed link instead
// of the usable credential until the recipient passes Turnstile in their browser.
import { readBoundedRequestText } from "../bounded-body.js";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { authUrl, configured } from "./config.js";
import { turnstileSecret, verifyTurnstile } from "./integrity.js";
import { betterAuthCipherKey, betterAuthKeys } from "../secret-rotation.js";

export const LEGACY_LINK_CHALLENGE_PATH = "/api/auth/link/check";

const LANDING_PATH = "/api/auth/link/open";
const PURPOSE = "stella.legacy-email-link.v1";
const LINK_TTL_MS = 5 * 60_000;
const MAX_SEALED_LENGTH = 4096;
const MAX_FORM_BYTES = 8192;
const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const SEALED_PATTERN = /^(?:v\d{1,4}|l)\.[A-Za-z0-9_-]{40,4096}$/;
const FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";
const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
const TURNSTILE_SCRIPT_URL = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;
const TURNSTILE_ACTION = "legacy-email-link";
const ENVELOPE_PATTERN = /^\$ba\$(\d{1,4})\$([0-9a-f]+)$/;
const HEX_PATTERN = /^[0-9a-f]+$/;

export class LegacyLinkChallengeUnavailableError extends Error {
  constructor(reason: string) {
    super(`The email link check can't be used: ${reason}`);
    this.name = "LegacyLinkChallengeUnavailableError";
  }
}

type Sealed = { p: string; q: string; e: number };

const turnstileSiteKey = (env: unknown): string | undefined => configured(env, "TURNSTILE_SITE_KEY");

/** The auth host's origin and base path, when it is HTTPS (or plain HTTP on loopback for local runs). */
const authBase = (env: Cloudflare.Env): URL | null => {
  try {
    const base = new URL(authUrl(env));
    const loopback = base.hostname === "localhost" || base.hostname === "127.0.0.1";
    if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) return null;
    if (base.username || base.password || base.search || base.hash) return null;
    return base;
  } catch {
    return null;
  }
};

const pathOn = (base: URL, path: string): string => `${base.pathname.replace(/\/+$/, "")}${path}`;

const unavailableReason = (env: Cloudflare.Env): string | null => {
  if (!turnstileSiteKey(env)) return "TURNSTILE_SITE_KEY is not set";
  if (!turnstileSecret(env)) return "TURNSTILE_SECRET_KEY is not set";
  if (!betterAuthKeys(env)) return "BETTER_AUTH_SECRET is not set";
  if (!authBase(env)) return "the auth URL is not HTTPS";
  return null;
};

/** Whether deferred legacy sends can be wrapped (and their links released) on this deployment. */
export const legacyLinkChallengeReady = (env: Cloudflare.Env): boolean => unavailableReason(env) === null;

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const fromBase64Url = (value: string): Uint8Array => {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const hexToBytes = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
};

const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Better Auth's `$ba$<version>$<hex>` (or bare hex) as a shorter URL-safe `v<version>.<base64url>` (or `l.`). */
const compact = (sealed: string): string => {
  const envelope = ENVELOPE_PATTERN.exec(sealed);
  if (envelope) return `v${envelope[1]}.${toBase64Url(hexToBytes(envelope[2]!))}`;
  if (HEX_PATTERN.test(sealed) && sealed.length % 2 === 0) return `l.${toBase64Url(hexToBytes(sealed))}`;
  throw new Error("Unexpected sealed format.");
};

const expand = (value: string): string | null => {
  if (value.length > MAX_SEALED_LENGTH || !SEALED_PATTERN.test(value)) return null;
  const dot = value.indexOf(".");
  try {
    const hex = bytesToHex(fromBase64Url(value.slice(dot + 1)));
    const tag = value.slice(0, dot);
    return tag === "l" ? hex : `$ba$${tag.slice(1)}$${hex}`;
  } catch {
    return null;
  }
};

/** The landing URL's query, when it is exactly this auth host's `/api/auth/link/open` with a token. */
const landingQuery = (base: URL, url: string): string | null => {
  try {
    const target = new URL(url);
    if (target.origin !== base.origin || target.pathname !== pathOn(base, LANDING_PATH)) return null;
    if (target.username || target.password || target.hash) return null;
    if (!target.searchParams.get("token")) return null;
    return target.search.slice(1);
  } catch {
    return null;
  }
};

/**
 * Seals a sign-in landing URL (`magicLinkLandingUrl(...)`, the URL the email would otherwise carry)
 * into an opaque link to the human check on the auth host. Call it only for deferred legacy sends.
 */
export const wrapLegacyConfirmationUrl = async (
  env: Cloudflare.Env,
  landingUrl: string,
): Promise<string> => {
  const reason = unavailableReason(env);
  if (reason) throw new LegacyLinkChallengeUnavailableError(reason);
  const base = authBase(env)!;
  const q = landingQuery(base, landingUrl);
  if (q === null) throw new LegacyLinkChallengeUnavailableError("the link is not this server's email sign-in link");
  const payload: Sealed = { p: PURPOSE, q, e: Date.now() + LINK_TTL_MS };
  const sealed = await symmetricEncrypt({ key: betterAuthCipherKey(betterAuthKeys(env)!), data: JSON.stringify(payload) });
  const wrapped = new URL(base.origin);
  wrapped.pathname = pathOn(base, LEGACY_LINK_CHALLENGE_PATH);
  const compacted = compact(sealed);
  if (compacted.length > MAX_SEALED_LENGTH) throw new LegacyLinkChallengeUnavailableError("the sign-in link is too long");
  wrapped.searchParams.set("c", compacted);
  return wrapped.toString();
};

type Opened = { kind: "ok"; target: string } | { kind: "expired" } | { kind: "invalid" };

const openSealed = async (env: Cloudflare.Env, base: URL, value: string): Promise<Opened> => {
  const data = expand(value);
  const keys = betterAuthKeys(env);
  if (!data || !keys) return { kind: "invalid" };
  let payload: unknown;
  try {
    payload = JSON.parse(await symmetricDecrypt({ key: betterAuthCipherKey(keys), data }));
  } catch {
    return { kind: "invalid" };
  }
  const sealed = payload as Partial<Sealed> | null;
  if (!sealed || sealed.p !== PURPOSE || typeof sealed.q !== "string" || typeof sealed.e !== "number") {
    return { kind: "invalid" };
  }
  if (!(sealed.e > Date.now())) return { kind: "expired" };
  const target = `${base.origin}${pathOn(base, LANDING_PATH)}?${sealed.q}`;
  // The same check as when it was sealed: only this host's landing page is ever a destination.
  if (landingQuery(base, target) === null) return { kind: "invalid" };
  return { kind: "ok", target };
};

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const securityHeaders = {
  "cache-control": "no-store, max-age=0",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
};

const COPY = {
  check: {
    title: "Confirm it's you",
    detail: "Complete the check below to open your Stella sign-in link.",
  },
  retry: {
    title: "Confirm it's you",
    detail: "That check didn't go through. Try it again to open your Stella sign-in link.",
  },
  expired: {
    title: "This sign-in has expired",
    detail: "Go back to Stella and sign in again.",
  },
  unavailable: {
    title: "Sign-in is unavailable",
    detail: "This sign-in link can't be opened right now. Go back to Stella and sign in again.",
  },
} as const;

const STYLE = `:root{color-scheme:light dark;--bg:#f2f4f8;--card:#fff;--ink:#161616;--muted:rgba(22,22,22,.6);--line:rgba(22,22,22,.08)}
@media (prefers-color-scheme:dark){:root{--bg:#111214;--card:#1b1c1f;--ink:#f2f2f2;--muted:rgba(242,242,242,.62);--line:rgba(242,242,242,.1)}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{box-sizing:border-box;width:min(440px,calc(100vw - 32px));background:var(--card);border:1px solid var(--line);border-radius:12px;padding:36px 32px}
h1{margin:0 0 8px;font-size:22px;line-height:1.2;letter-spacing:-.01em}
p{margin:0 0 24px;color:var(--muted)}
.widget{min-height:65px;margin:0 0 20px}
button{width:100%;padding:12px 16px;border:0;border-radius:999px;background:var(--ink);color:var(--bg);font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.4;cursor:default}`;

const page = (
  copy: { title: string; detail: string },
  status: number,
  challenge?: { sealed: string; action: string; siteKey: string },
): Response => {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const form = challenge
    ? `<form id="f" method="post" action="${escapeHtml(challenge.action)}">
<input type="hidden" name="c" value="${escapeHtml(challenge.sealed)}">
<input type="hidden" id="t" name="cf-turnstile-response" value="">
<div class="widget" id="w"></div>
<noscript><p>Turn on JavaScript to continue.</p></noscript>
<button id="b" type="submit" disabled>Continue</button>
</form>
<script nonce="${nonce}">
(function(){var f=document.getElementById("f"),t=document.getElementById("t"),b=document.getElementById("b"),sent=false;
window.onStellaTurnstile=function(){window.turnstile.render("#w",{sitekey:${JSON.stringify(challenge.siteKey)},action:${JSON.stringify(TURNSTILE_ACTION)},theme:"auto",
callback:function(token){t.value=token;b.disabled=false;if(!sent){sent=true;f.submit();}},
"expired-callback":function(){t.value="";b.disabled=true;sent=false;},
"error-callback":function(){t.value="";b.disabled=true;sent=false;}});};
f.addEventListener("submit",function(e){if(!t.value){e.preventDefault();}else{sent=true;}});})();
</script>
<script nonce="${nonce}" src="${TURNSTILE_SCRIPT_URL}&amp;onload=onStellaTurnstile" async defer></script>`
    : "";
  const csp = challenge
    ? `default-src 'none'; script-src 'nonce-${nonce}' ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
    : "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(copy.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${escapeHtml(copy.title)}</h1>
<p>${escapeHtml(copy.detail)}</p>
${form}
</main>
</body>
</html>`,
    {
      status,
      headers: {
        ...securityHeaders,
        "content-type": "text/html; charset=utf-8",
        // Origin only, never the sealed link: the form's POST still carries an Origin header
        // (no-referrer would make it "null"), and Turnstile's frame sees only this host.
        "referrer-policy": challenge ? "strict-origin" : "no-referrer",
        "content-security-policy": csp,
      },
    },
  );
};

const bare = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(null, {
    status,
    headers: {
      ...securityHeaders,
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      ...headers,
    },
  });

const isSameOriginPost = (request: Request): boolean => {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  return request.headers.get("origin") === new URL(request.url).origin;
};

const log = (event: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ event: `auth_legacy_link_${event}`, ...detail }));

const readForm = async (request: Request): Promise<URLSearchParams | null> => {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== FORM_MEDIA_TYPE) return null;
  return new URLSearchParams(await readBoundedRequestText(request, MAX_FORM_BYTES, { requireBody: true }));
};

// Key this by the decrypted destination, not by a spelling of its ciphertext. Only
// an issued, unexpired envelope can reserve an attempt. The normal auth sweep prunes it.
const reserveCheck = async (db: D1Database, target: string): Promise<boolean> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(target));
  const key = `link-check:${toBase64Url(new Uint8Array(digest))}`;
  const result = await db.prepare(`INSERT INTO "rateLimit"(id, key, count, lastRequest) VALUES (?1, ?1, 1, ?2)
    ON CONFLICT(key) DO UPDATE SET count = count + 1, lastRequest = excluded.lastRequest WHERE count < 8`)
    .bind(key, Date.now()).run();
  return result.meta.changes === 1;
};

/** GET shows the check (changes nothing); a same-origin POST with a solved check goes to the sign-in link. */
export const handleLegacyLinkChallenge = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "POST") return bare(405, { allow: "GET, POST" });
  const reason = unavailableReason(env);
  if (reason) {
    console.error(JSON.stringify({ event: "auth_legacy_link_unavailable", reason }));
    return page(COPY.unavailable, 503);
  }
  const base = authBase(env)!;
  const siteKey = turnstileSiteKey(env)!;
  const action = pathOn(base, LEGACY_LINK_CHALLENGE_PATH);
  const requestPath = new URL(request.url).pathname;
  if (requestPath !== action && requestPath !== LEGACY_LINK_CHALLENGE_PATH) return bare(404);

  if (request.method === "GET") {
    const sealed = new URL(request.url).searchParams.get("c") ?? "";
    const opened = await openSealed(env, base, sealed);
    if (opened.kind !== "ok") {
      log("stale", { method: "GET", reason: opened.kind });
      return page(COPY.expired, 200);
    }
    return page(COPY.check, 200, { sealed, action, siteKey });
  }

  if (!isSameOriginPost(request)) {
    log("refused", { reason: "cross_origin" });
    return bare(403);
  }
  const form = await readForm(request).catch(() => null);
  if (!form) return bare(400);
  const sealed = form.get("c") ?? "";
  const opened = await openSealed(env, base, sealed);
  if (opened.kind !== "ok") {
    log("stale", { method: "POST", reason: opened.kind });
    return page(COPY.expired, 200);
  }
  const token = (form.get("cf-turnstile-response") ?? "").trim();
  if (token.length > 0 && token.length <= MAX_TURNSTILE_TOKEN_LENGTH && (!env.DB || !await reserveCheck(env.DB, opened.target))) {
    return page(COPY.expired, 429);
  }
  const passed = await verifyTurnstile(env, token, request.headers.get("cf-connecting-ip") ?? undefined);
  if (!passed) {
    log("challenge_failed", { hadToken: token.length > 0 });
    return page(COPY.retry, 403, { sealed, action, siteKey });
  }
  log("released");
  return bare(303, { location: opened.target });
};
