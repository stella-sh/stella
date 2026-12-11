import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  BillingControlResult,
  BillingControlRpc,
  OwnerEnforcementState,
  SessionCapabilityRequest,
  EngineAccessRequest,
  EngineAccessResponse,
  EngineAccessResult,
  GatewayConfigSnapshot,
  ProviderAccessRequest,
  ProviderAccessResponse,
  ProviderAccessResult,
  GatewayUsageBatch,
  GatewayUsageBatchResult,
  GatewayUsageEvent,
  GatewayOperatorAlert,
} from "@stella/contracts/gateway/usage";
import type { GatewaySessionCapabilityResponse } from "@stella/contracts/gateway/api";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import { dollarsToMicroCents } from "@stella/model-catalog/pricing";
import { readManagedModelPrices } from "../catalog/prices.js";
import { ownerGateStub } from "../rpc-release.js";
import { reportCharges } from "./charge-telemetry.js";
import { ingestAnonTrialUsage } from "./anon-trial.js";
import { isAnonTrialSubject } from "@stella/contracts/anon-trial";
import { isSiteGuideSubject } from "@stella/contracts/site-guide";

const tierCeilingMicroCents = (env: Env, name: string, defaultUsd: number): number => {
  const raw = (env as unknown as Record<string, unknown>)[name];
  const value = typeof raw === "string" && raw.trim() ? Number(raw.trim()) : defaultUsd;
  if (!Number.isFinite(value) || (value < 0 && value !== -1)) {
    throw new Error(`${name} must be -1 or a non-negative USD amount.`);
  }
  return value === -1 ? -1 : dollarsToMicroCents(value);
};

export class BillingControl extends WorkerEntrypoint<Env> implements BillingControlRpc {
  async issueSessionCapability(
    request: SessionCapabilityRequest,
  ): Promise<BillingControlResult<GatewaySessionCapabilityResponse>> {
    if (typeof request?.ownerId !== "string" || !request.ownerId || request.ownerId.length > 512) {
      return { ok: false, status: 400, code: "bad_request", retryable: false };
    }
    try {
      return await ownerGateStub(this.env.OWNER_GATES, request.ownerId).issueSessionCapability(request);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "billing_session_capability_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return { ok: false, status: null, code: null, retryable: true };
    }
  }

  async gatewayConfig(): Promise<GatewayConfigSnapshot> {
    const { prices, updatedAt } = await readManagedModelPrices(this.env);
    return {
      v: 1,
      prices,
      tierCeilings: [
        {
          audience: "free",
          hourlyMicroCents: tierCeilingMicroCents(this.env, "STELLA_TIER_CEILING_FREE_HOURLY_USD", 100),
          dailyMicroCents: tierCeilingMicroCents(this.env, "STELLA_TIER_CEILING_FREE_DAILY_USD", 1_000),
        },
      ],
      updatedAt: updatedAt || Date.now(),
    };
  }

  /** The gateway's operator alerts (a managed model that stays unavailable), mailed to the alerts inbox. */
  async operatorAlert(alert: GatewayOperatorAlert): Promise<{ sent: boolean }> {
    const kind = typeof alert?.kind === "string" ? alert.kind.slice(0, 80) : "";
    const subject = typeof alert?.subject === "string" ? alert.subject.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    const text = typeof alert?.text === "string" ? alert.text.trim().slice(0, 8_000) : "";
    if (!kind || !subject || !text) throw new Error("The operator alert is invalid.");
    const env = this.env as unknown as Cloudflare.Env;
    const { alertInbox } = await import("./anon-trial.js");
    const to = alertInbox(env);
    console.error(JSON.stringify({ event: "gateway_operator_alert", kind, subject, mailed: Boolean(to) }));
    if (!to) return { sent: false };
    const production = (env as unknown as Record<string, unknown>).TELEMETRY_ENVIRONMENT === "production";
    const fullSubject = `${production ? "" : "[dev] "}${subject}`;
    const html = text
      .split("\n\n")
      .map((part) => `<p>${part.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>")}</p>`)
      .join("");
    const { sendEmail } = await import("../auth/config.js");
    await sendEmail(env, { to, subject: fullSubject, text, html });
    return { sent: true };
  }

  async ownerEnforcement(ownerId: string): Promise<OwnerEnforcementState> {
    if (typeof ownerId !== "string" || !ownerId || ownerId.length > 512) {
      throw new Error("The owner id is invalid.");
    }
    return await ownerGateStub(this.env.OWNER_GATES, ownerId).ownerEnforcement();
  }

  async engineAccess(
    request: EngineAccessRequest,
  ): Promise<BillingControlResult<EngineAccessResponse>> {
    if (
      typeof request?.ownerId !== "string" ||
      !request.ownerId ||
      request.ownerId.length > 512 ||
      typeof request.ownerGeneration !== "string" ||
      !request.ownerGeneration ||
      request.provider !== "chatgpt"
    ) {
      return { ok: false, status: 400, code: "bad_request", retryable: false };
    }
    try {
      const response = (await ownerGateStub(this.env.OWNER_GATES, request.ownerId).ownerCredential({
        kind: "chatgpt",
        args: { provider: request.provider },
        ownerGeneration: request.ownerGeneration,
      })) as unknown as RpcResponse;
      if (response.ok) {
        const access = response.value as EngineAccessResult;
        if (access && "needsSignIn" in access) {
          return { ok: false, status: 403, code: "engine_sign_in_required", retryable: false };
        }
        return access
          ? { ok: true, body: access }
          : { ok: false, status: 404, code: null, retryable: false };
      }
      if (response.error.reason === "owner_generation_stale") {
        return { ok: false, status: 409, code: "generation_stale", retryable: false };
      }
      return { ok: false, status: 503, code: null, retryable: response.error.retryable };
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "billing_engine_access_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return { ok: false, status: null, code: null, retryable: true };
    }
  }

  async providerAccess(
    request: ProviderAccessRequest,
  ): Promise<BillingControlResult<ProviderAccessResponse>> {
    if (
      typeof request?.ownerId !== "string" ||
      !request.ownerId ||
      request.ownerId.length > 512 ||
      typeof request.ownerGeneration !== "string" ||
      !request.ownerGeneration ||
      typeof request.provider !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(request.provider)
    ) {
      return { ok: false, status: 400, code: "bad_request", retryable: false };
    }
    try {
      const response = (await ownerGateStub(this.env.OWNER_GATES, request.ownerId).ownerCredential({
        kind: "provider",
        args: { provider: request.provider },
        ownerGeneration: request.ownerGeneration,
      })) as unknown as RpcResponse;
      if (response.ok) {
        const access = response.value as ProviderAccessResult;
        if (access && "needsSignIn" in access) {
          return { ok: false, status: 403, code: "engine_sign_in_required", retryable: false };
        }
        return access
          ? { ok: true, body: access }
          : { ok: false, status: 404, code: null, retryable: false };
      }
      if (response.error.reason === "owner_generation_stale") {
        return { ok: false, status: 409, code: "generation_stale", retryable: false };
      }
      return { ok: false, status: 503, code: null, retryable: response.error.retryable };
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "billing_provider_access_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return { ok: false, status: null, code: null, retryable: true };
    }
  }

  async ingestUsage(batch: GatewayUsageBatch): Promise<GatewayUsageBatchResult> {
    const byOwner = new Map<string, GatewayUsageEvent[]>();
    const trialEvents: GatewayUsageEvent[] = [];
    const siteGuideEvents: GatewayUsageEvent[] = [];
    for (const event of batch.events) {
      if (isAnonTrialSubject(event.ownerId)) {
        trialEvents.push(event);
        continue;
      }
      if (isSiteGuideSubject(event.ownerId)) {
        siteGuideEvents.push(event);
        continue;
      }
      const events = byOwner.get(event.ownerId) ?? [];
      events.push(event);
      byOwner.set(event.ownerId, events);
    }
    const results = await Promise.all([
      ...(trialEvents.length > 0 ? [ingestAnonTrialUsage(this.env, trialEvents)] : []),
      ...(siteGuideEvents.length > 0
        ? [(async () => (await import("../site-guide/route.js")).ingestSiteGuideUsage(this.env, siteGuideEvents))()]
        : []),
      ...[...byOwner].map(async ([ownerId, events]) => {
        const result = await ownerGateStub(this.env.OWNER_GATES, ownerId).applyGatewayUsage(events);
        const accepted = new Set(result.accepted);
        this.ctx.waitUntil(
          reportCharges(
            this.env,
            { ownerId, ownerGeneration: events[0]?.ownerGeneration ?? "" },
            events.filter((event) => accepted.has(event.requestId)),
          ),
        );
        return result;
      }),
    ]);
    return {
      accepted: results.flatMap((result) => result.accepted),
      duplicate: results.flatMap((result) => result.duplicate),
      rejected: results.flatMap((result) => result.rejected),
    };
  }
}
