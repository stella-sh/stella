import { waitUntil } from "cloudflare:workers";
import { APP_INTEGRITY_HEADER } from "@stella/contracts/app-integrity";
import { AUTH_CAPTCHA_HEADER } from "@stella/contracts/auth-challenge";
import { createAuth, trustedOrigins } from "./auth.js";
import { tryFastAuthToken } from "./fast-token.js";
import { replicaGetSession } from "./replica-session.js";
import { primaryOrReplica } from "../d1-replica.js";
import { resignLegacySessionCredentials, withMigratedBearer } from "./legacy-session-signature.js";
import { betterAuthKeys } from "../secret-rotation.js";
import { loadPublicJwks } from "../auth-jwt.js";
import { patientD1 } from "../patient-d1.js";
import { hybridSessionJwt } from "./session-jwt.js";

const ALLOWED_HEADERS = ["authorization", "content-type", AUTH_CAPTCHA_HEADER, APP_INTEGRITY_HEADER].join(", ");
const EXPOSED_HEADERS = "set-auth-token, set-auth-jwt, x-stella-email-code";

const corsHeaders = (origin: string): Record<string, string> => ({
  "access-control-allow-origin": origin,
  "access-control-allow-credentials": "true",
  "access-control-expose-headers": EXPOSED_HEADERS,
  vary: "Origin",
});

/** Better Auth's own answer takes about five trips to D1, which far from the primary is over a second. */
const GET_SESSION_WAIT_MS = 2_000;

const betterAuthHandled = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const handled = createAuth(env, { request }).handler(request);
  if (request.method !== "GET" || new URL(request.url).pathname !== "/api/auth/get-session" || !env.DB) return await handled;
  // It also extends the session once a day, so it runs to its end whichever copy answers.
  waitUntil(handled.catch(() => undefined));
  return await primaryOrReplica(
    "get-session",
    env,
    handled,
    (db) => replicaGetSession(request, env, db),
    GET_SESSION_WAIT_MS,
  );
};

const betterAuthResponse = async (request: Request, env: Cloudflare.Env): Promise<Response> => {
  const keys = betterAuthKeys(env);
  const resigned = keys ? await resignLegacySessionCredentials(request, keys) : { request, bearer: null };
  const deleting =
    request.method === "POST" && new URL(request.url).pathname === "/api/auth/delete-user";
  const fastToken =
    !deleting && keys
      ? await tryFastAuthToken(resigned.request, env, keys).catch(() => null)
      : null;
  return withMigratedBearer(
    request,
    fastToken ??
      (deleting
        ? await (await import("./account-deletion.js")).requestAccountDeletion(resigned.request, env)
        : await betterAuthHandled(resigned.request, env)),
    resigned.bearer,
  );
};

export const handleAuthRoute = async (request: Request, workerEnv: Cloudflare.Env): Promise<Response> => {
  let failed = false;
  const env = workerEnv.DB
    ? { ...workerEnv, DB: patientD1(workerEnv.DB, undefined, () => (failed = true)) }
    : workerEnv;
  if (
    (request.method === "GET" || request.method === "POST") &&
    new URL(request.url).pathname === "/api/auth/link/check"
  ) {
    return await (await import("./legacy-link-challenge.js")).handleLegacyLinkChallenge(request, env);
  }
  const origin = request.headers.get("origin");
  const allowed = origin !== null && trustedOrigins(env).includes(origin);
  if (request.method === "OPTIONS") {
    if (!allowed) return new Response(null, { status: 403, headers: { vary: "Origin" } });
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders(origin),
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": ALLOWED_HEADERS,
        "access-control-max-age": "7200",
      },
    });
  }
  let response: Response;
  try {
    response =
      request.method === "GET" && new URL(request.url).pathname === "/api/auth/jwks" && hybridSessionJwt(env)
        ? Response.json(await loadPublicJwks(env))
        : await betterAuthResponse(request, env);
    // Better Auth takes a session it couldn't look up or extend for no session, and apps sign out on a 401.
    if (failed && response.status === 401) {
      response = Response.json({ error: "Sign-in is unavailable right now. Try again shortly." }, { status: 503 });
    }
  } catch (error) {
    console.error(
      JSON.stringify({ event: "auth_request_failed", message: error instanceof Error ? error.message : String(error) }),
    );
    response = Response.json({ error: "Sign-in is unavailable right now. Try again shortly." }, { status: 503 });
  }
  if (!allowed) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(origin))) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};
