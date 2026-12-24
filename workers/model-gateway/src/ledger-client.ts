import type { GatewayCapabilityClaims } from "@stella/contracts/gateway/capability";
import type {
  OwnerAdmissionRefusal,
  OwnerRelayGate,
} from "./gates/owner-relay-gate.js";
import type {
  LedgerReserveArgs,
  LedgerReserveResult,
  LedgerSettleArgs,
  LedgerSettleResult,
} from "./ledger-store.js";

import { callStartedObject } from "./gates/object-start.js";

export type OwnerRelayAccounting = Pick<
  OwnerRelayGate,
  | "admitRelay"
  | "admitAndReserve"
  | "settleCapability"
  | "releaseRelay"
  | "reserveTierHold"
  | "finishTierHold"
  | "queueLedgerSettlement"
>;

export type RelaySettlement = Omit<LedgerSettleArgs, "requestId" | "attempt">;

export type HeldReservation = {
  remainingMicroCents: number | null;
  heldMicroCents: number;
  attemptNumber: number;
  settle: (args: RelaySettlement) => Promise<LedgerSettleResult>;
  queueRepair: (args: RelaySettlement) => Promise<void>;
};

export type RelayReservation =
  | Exclude<LedgerReserveResult, { kind: "reserved" }>
  | ({ kind: "refused" } & OwnerAdmissionRefusal)
  | { kind: "reserved"; held: HeldReservation };

export type RelayAccounting = {
  authority: "owner" | "capability";
  reserve: (args: LedgerReserveArgs) => Promise<RelayReservation>;
};

/**
 * Runs `work` on the owner gate this relay uses, and once more on a fresh stub when that fails.
 * A relay running inside the gate keeps running after the gate's isolate is reset (out of memory,
 * Dec 2026), but its storage throws from then on: the settlement and its repair then have to land on
 * the gate's next instance, reached through a new stub, or the call is never recorded in the ledger.
 */
const onGateOrFresh = async <T>(
  env: Env,
  ownerId: string,
  ownerGate: OwnerRelayAccounting,
  label: string,
  work: (gate: OwnerRelayAccounting) => Promise<T>,
): Promise<T> => {
  try {
    return await work(ownerGate);
  } catch (error) {
    const fresh = await callStartedObject("OwnerRelayGate", () =>
      work(env.OWNER_RELAY_GATE.get(env.OWNER_RELAY_GATE.idFromName(ownerId))),
    );
    console.warn(
      JSON.stringify({
        event: "gateway_ledger_fresh_gate",
        label,
        firstError: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      }),
    );
    return fresh;
  }
};

export const relayAccounting = (
  env: Env,
  claims: GatewayCapabilityClaims,
  ownerGate: OwnerRelayAccounting,
  admission: { audience: GatewayCapabilityClaims["audience"]; throttled: boolean; uncapped: boolean },
): RelayAccounting => {
  if (claims.ledgerScope === "owner-relay-v2") {
    return {
      authority: "owner",
      reserve: async (args) => {
        const result = await ownerGate.admitAndReserve({
          audience: admission.audience,
          requestId: args.requestId,
          throttled: admission.throttled,
          uncapped: admission.uncapped,
          generation: claims.gen,
          reservation: args,
        });
        if (result.kind !== "reserved") return result;
        return {
          kind: "reserved",
          held: {
            remainingMicroCents: result.remainingMicroCents,
            heldMicroCents: result.heldMicroCents,
            attemptNumber: result.attemptNumber,
            settle: async (settlement) =>
              await onGateOrFresh(env, claims.sub, ownerGate, "settle", (gate) =>
                gate.settleCapability({
                  ...settlement,
                  requestId: args.requestId,
                  attempt: result.attempt,
                  jti: claims.jti,
                  generation: claims.gen,
                }),
              ),
            queueRepair: async (settlement) =>
              await onGateOrFresh(env, claims.sub, ownerGate, "repair", (gate) =>
                gate.queueLedgerSettlement({
                  kind: "ledger_settle",
                  scope: "owner",
                  generation: claims.gen,
                  jti: claims.jti,
                  requestId: args.requestId,
                  attempt: result.attempt,
                  settlement,
                }),
              ),
          },
        };
      },
    };
  }
  const ledger = env.CAPABILITY_LEDGER.get(
    env.CAPABILITY_LEDGER.idFromName(claims.jti),
  );
  return {
    authority: "capability",
    reserve: async (args) => {
      const result = await ledger.reserve(args);
      if (result.kind !== "reserved") return result;
      return {
        kind: "reserved",
        held: {
          remainingMicroCents: result.remainingMicroCents,
          heldMicroCents: result.heldMicroCents,
          attemptNumber: result.attemptNumber,
          settle: async (settlement) =>
            await ledger.settle({
              ...settlement,
              requestId: args.requestId,
              attempt: result.attempt,
            }),
          queueRepair: async (settlement) =>
            await onGateOrFresh(env, claims.sub, ownerGate, "repair", (gate) =>
              gate.queueLedgerSettlement({
                kind: "ledger_settle",
                scope: "capability",
                jti: claims.jti,
                requestId: args.requestId,
                attempt: result.attempt,
                settlement,
              }),
            ),
        },
      };
    },
  };
};
