import {
  PREVIEW_SESSION_CAPABILITY_PATH,
  parseMinimumGrantHint,
  type GatewaySessionCapabilityResponse,
} from "@stella/contracts/gateway/api";
import { isDpopAlgorithm, verifyDeviceKeyProof } from "@stella/contracts/gateway/dpop";
import { isAnonTrialMachine } from "@stella/contracts/anon-trial";
import type { BillingControlResult } from "@stella/contracts/gateway/usage";
import { bearerCredential } from "../../../shared/bearer.js";
import { parseNetworkClass } from "../../../shared/network-class.js";
import { verifyUserToken } from "../auth-jwt.js";
import { ownerGateStub } from "../rpc-release.js";
import { capabilitySigningKid } from "../capability-signer.js";

const PREVIEW_SIGNING_KIDS = new Set(["builder-preview-1", "builder-preview-pq-1"]);
const IP_HASH_PATTERN = /^[0-9a-f]{32}$/u;

type Result = BillingControlResult<GatewaySessionCapabilityResponse>;

const reply = (status: number, body: Result): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const refuse = (status: number, code: "unauthorized" | "bad_request" | "dpop_invalid"): Response =>
  reply(status, { ok: false, status, code, retryable: false });

export async function handlePreviewSessionCapabilityRoute(
  request: Request,
  env: Cloudflare.Env,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== PREVIEW_SESSION_CAPABILITY_PATH) return null;
  if (!PREVIEW_SIGNING_KIDS.has(capabilitySigningKid(env))) {
    return new Response("Not found", { status: 404 });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const token = bearerCredential(request.headers.get("authorization"));
  if (!token) return refuse(401, "unauthorized");
  const verified = await verifyUserToken(token, env);
  if (!verified.ok) {
    return verified.retryable
      ? reply(503, { ok: false, status: null, code: null, retryable: true })
      : refuse(401, "unauthorized");
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse(400, "bad_request");
    body = parsed as Record<string, unknown>;
  } catch {
    return refuse(400, "bad_request");
  }
  const proof = body.deviceKey as Record<string, unknown> | undefined;
  if (
    !proof ||
    typeof proof !== "object" ||
    typeof proof.alg !== "string" ||
    !isDpopAlgorithm(proof.alg) ||
    typeof proof.publicKey !== "string" ||
    typeof proof.signature !== "string" ||
    typeof proof.timestamp !== "number"
  ) {
    return refuse(400, "dpop_invalid");
  }
  const networkClass = parseNetworkClass(typeof body.networkClass === "string" ? body.networkClass : null);
  const minimumMicroCents = parseMinimumGrantHint(body.minimumMicroCents);
  const ipHash = typeof body.ipHash === "string" && IP_HASH_PATTERN.test(body.ipHash) ? body.ipHash : null;
  const turnstileToken = body.turnstileToken;
  if (
    !networkClass ||
    !ipHash ||
    (turnstileToken !== undefined && (typeof turnstileToken !== "string" || turnstileToken.length > 4_096))
  ) {
    return refuse(400, "bad_request");
  }

  const ownerId = verified.token.ownerId;
  const deviceProof = await verifyDeviceKeyProof({
    proof: {
      alg: proof.alg,
      publicKey: proof.publicKey,
      signature: proof.signature,
      timestamp: proof.timestamp,
    },
    ownerId,
    gatewayOrigin: new URL(env.MODEL_GATEWAY_URL).origin,
    now: Date.now(),
  });
  if (!deviceProof.ok) return refuse(400, "dpop_invalid");

  try {
    const result = await ownerGateStub(env.OWNER_GATES, ownerId).issueSessionCapability({
      ownerId,
      sessionId: verified.token.sessionId,
      sessionIssuedAtMs: verified.token.issuedAtMs,
      ipHash,
      networkClass,
      deviceKeyHash: deviceProof.deviceKeyHash,
      ...(isAnonTrialMachine(body.machine) ? { machine: body.machine } : {}),
      ...(turnstileToken !== undefined ? { turnstileToken } : {}),
      ...(minimumMicroCents !== undefined ? { minimumMicroCents } : {}),
    });
    return reply(200, result);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "preview_session_capability_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return reply(503, { ok: false, status: null, code: null, retryable: true });
  }
}
