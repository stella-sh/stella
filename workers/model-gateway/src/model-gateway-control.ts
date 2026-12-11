import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  GatewayCapabilityCloseRequest,
  GatewayCapabilityCloseResult,
} from "@stella/contracts/gateway/capability";
import { authenticateCapability } from "./capability.js";
import { GatewayError } from "./errors.js";
import { managedCancellationIdentity } from "./managed-cancellation.js";
import { applyOwnerEnforcementPush } from "./owner-enforcement.js";
import { isGatewayRequestId } from "./request-util.js";

export class ModelGatewayControl extends WorkerEntrypoint<Env> {
  async capabilities(): Promise<{ managedModels: boolean; webSearch: boolean }> {
    const env = this.env as unknown as Record<string, unknown>;
    const configured = (name: string) => typeof env[name] === "string" && (env[name] as string).trim() !== "";
    return {
      managedModels: configured("OPENROUTER_API_KEY"),
      webSearch: configured("OPENROUTER_API_KEY"),
    };
  }

  async prepareOwner(args: { ownerId: string }): Promise<void> {
    const ownerId = typeof args?.ownerId === "string" ? args.ownerId : "";
    if (!ownerId || ownerId.length > 512) {
      throw new GatewayError(
        400,
        "bad_request",
        "The owner preparation request is invalid.",
      );
    }
    await this.env.OWNER_RELAY_GATE.get(
      this.env.OWNER_RELAY_GATE.idFromName(ownerId),
    ).prepare(ownerId);
  }

  /** Stops a session capability that its device has replaced from taking new requests. */
  async closeSessionCapability(args: GatewayCapabilityCloseRequest): Promise<GatewayCapabilityCloseResult> {
    if (
      typeof args?.jti !== "string" ||
      args.jti.length === 0 ||
      args.jti.length > 256 ||
      !Number.isSafeInteger(args.budgetMicroCents) ||
      !Number.isSafeInteger(args.expiresAt)
    ) {
      throw new GatewayError(400, "bad_request", "The capability close request is invalid.");
    }
    if (
      (args.ownerId !== undefined && (typeof args.ownerId !== "string" || !args.ownerId || args.ownerId.length > 512)) ||
      (args.generation !== undefined && (typeof args.generation !== "string" || !args.generation || args.generation.length > 512))
    ) {
      throw new GatewayError(400, "bad_request", "The capability close request is invalid.");
    }
    // A session capability is accounted either in its own ledger or, when it
    // carries the owner relay scope, in the owner's relay gate; close it in both.
    const closed = await Promise.all([
      this.env.CAPABILITY_LEDGER.get(this.env.CAPABILITY_LEDGER.idFromName(args.jti)).close(args),
      ...(args.ownerId && args.generation
        ? [
            this.env.OWNER_RELAY_GATE.get(this.env.OWNER_RELAY_GATE.idFromName(args.ownerId)).closeCapability({
              ...args,
              generation: args.generation,
            }),
          ]
        : []),
    ]);
    return {
      spentMicroCents: closed.reduce((sum, result) => sum + result.spentMicroCents, 0),
      reservedMicroCents: closed.reduce((sum, result) => sum + result.reservedMicroCents, 0),
    };
  }

  /** Dev only: steer a test owner's managed requests (see `x-stella-test-upstreams` in managed-lane). */
  async setTestUpstreams(args: { ownerId: string; value: string; ttlMs: number }): Promise<{ expiresAt: number | null }> {
    if (this.env.STELLA_TEST_ACCOUNTS !== "1") {
      throw new GatewayError(404, "bad_request", "Test upstream switches are off on this gateway.");
    }
    const ownerId = typeof args?.ownerId === "string" ? args.ownerId : "";
    if (!ownerId || ownerId.length > 512) {
      throw new GatewayError(400, "bad_request", "The owner id is invalid.");
    }
    return await this.env.OWNER_RELAY_GATE.get(this.env.OWNER_RELAY_GATE.idFromName(ownerId)).setTestUpstreams({
      value: typeof args.value === "string" ? args.value : "",
      ttlMs: typeof args.ttlMs === "number" ? args.ttlMs : 10 * 60_000,
    });
  }

  async applyOwnerEnforcement(input: unknown): Promise<void> {
    await applyOwnerEnforcementPush(this.env, input, Date.now());
  }

  async cancelManagedRequest(args: {
    capability: string;
    requestId: string;
  }): Promise<{ canceled: boolean }> {
    if (
      typeof args.capability !== "string" ||
      args.capability.length === 0 ||
      args.capability.length > 16_384 ||
      !isGatewayRequestId(args.requestId)
    ) {
      throw new GatewayError(
        400,
        "bad_request",
        "The cancellation request is invalid.",
      );
    }
    const auth = await authenticateCapability(
      new Request("https://gateway.invalid", {
        headers: { authorization: `Bearer ${args.capability}` },
      }),
      this.env,
      { allowProbe: false },
    );
    const identity = managedCancellationIdentity({
      claims: auth.claims,
      requestId: args.requestId,
    });
    if (!identity) {
      throw new GatewayError(
        403,
        "capability_invalid",
        "This capability cannot cancel a managed request.",
      );
    }
    return await this.env.OWNER_RELAY_GATE.get(
      this.env.OWNER_RELAY_GATE.idFromName(identity.ownerId),
    ).cancelManagedRequest(identity);
  }
}
