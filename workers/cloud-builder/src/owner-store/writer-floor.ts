import type { CostPlatform } from "@stella/contracts/billing-tariffs";
import {
  CLIENT_UPGRADE_REQUIRED,
  OWNER_WRITER_FLOOR,
  type ClientCapability,
} from "@stella/contracts/backend/client-capabilities";
import { RpcError } from "./errors.js";
import type { Migration } from "./registry.js";

// The reader can safely serve and erase the helper-host format. Placement is
// activated separately, after this version is the rollback target.
export const OWNER_WRITER_GENERATION = 12;

export const BASELINE_WRITER_FLOOR = 5;

const DECLARED_FLOORS: Readonly<Record<string, number>> = {
  "email.10-reliability": 1,
  "integrations.6-receipt-results": 1,
  "integrations.7-google-grant-id": 1,
  "drive.7-write-receipts": 1,
  "schedules.13-revision": 1,
};

export const migrationWriterFloor = (migration: Migration): number =>
  Math.max(migration.writerFloor ?? 0, DECLARED_FLOORS[migration.id] ?? 0);

export const WRITER_FLOOR_LEDGER_PREFIX = "owner.writer-floor-";

export const writerFloorLedgerId = (generation: number): string => `${WRITER_FLOOR_LEDGER_PREFIX}${generation}`;

export const writerFloorOfLedgerId = (id: string): number | null => {
  if (!id.startsWith(WRITER_FLOOR_LEDGER_PREFIX)) return null;
  const generation = Number(id.slice(WRITER_FLOOR_LEDGER_PREFIX.length));
  return Number.isSafeInteger(generation) && generation > 0 ? generation : null;
};

export class OwnerWriterFloorError extends RpcError {
  readonly floor: number;
  constructor(floor: number, raisedBy: string | null) {
    super(
      "UNAVAILABLE",
      `This server is older than this account's data needs (writer ${OWNER_WRITER_GENERATION}, needs ${floor}${raisedBy ? ` since ${raisedBy}` : ""}). It refuses to write until a newer version is deployed.`,
      { retryable: true, retryAfterMs: 60_000, reason: OWNER_WRITER_FLOOR },
    );
    this.name = "OwnerWriterFloorError";
    this.floor = floor;
  }
}

export type OwnerClient = { capabilities: ReadonlySet<string>; platform?: CostPlatform };

export const ownerClient = (capabilities: readonly string[], platform?: CostPlatform): OwnerClient => ({
  capabilities: new Set(capabilities),
  ...(platform ? { platform } : {}),
});

export const clientHas = (client: OwnerClient | undefined, capability: ClientCapability): boolean =>
  client === undefined || client.capabilities.has(capability);

export const clientUpgradeRequired = (feature: string): RpcError =>
  new RpcError("UNAVAILABLE", `Update Stella to ${feature}. This version is too old to do it safely.`, {
    retryable: true,
    retryAfterMs: 5 * 60_000,
    reason: CLIENT_UPGRADE_REQUIRED,
  });

export const requireClientCapability = (
  client: OwnerClient | undefined,
  capability: ClientCapability,
  feature: string,
): void => {
  if (!clientHas(client, capability)) throw clientUpgradeRequired(feature);
};
