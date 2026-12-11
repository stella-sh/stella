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
  /** Hands a settlement that couldn't be recorded to the owner's gate, which retries it until it lands. */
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

export const relayAccounting = (
  env: Env,
  claims: GatewayCapabilityClaims,
  ownerGate: OwnerRelayAccounting,
  admission: { audience: GatewayCapabilityClaims["audience"]; throttled: boolean },
): RelayAccounting => {
  if (claims.ledgerScope === "owner-relay-v2") {
    return {
      authority: "owner",
      reserve: async (args) => {
        const result = await ownerGate.admitAndReserve({
          audience: admission.audience,
          requestId: args.requestId,
          throttled: admission.throttled,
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
              await ownerGate.settleCapability({
                ...settlement,
                requestId: args.requestId,
                attempt: result.attempt,
                jti: claims.jti,
                generation: claims.gen,
              }),
            queueRepair: async (settlement) =>
              await ownerGate.queueLedgerSettlement({
                kind: "ledger_settle",
                scope: "owner",
                generation: claims.gen,
                jti: claims.jti,
                requestId: args.requestId,
                attempt: result.attempt,
                settlement,
              }),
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
            await ownerGate.queueLedgerSettlement({
              kind: "ledger_settle",
              scope: "capability",
              jti: claims.jti,
              requestId: args.requestId,
              attempt: result.attempt,
              settlement,
            }),
        },
      };
    },
  };
};
