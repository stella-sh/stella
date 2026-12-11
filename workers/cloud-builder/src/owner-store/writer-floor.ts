import type { CostPlatform } from "@stella/contracts/billing-tariffs";
import {
  CLIENT_UPGRADE_REQUIRED,
  OWNER_WRITER_FLOOR,
  type ClientCapability,
} from "@stella/contracts/backend/client-capabilities";
import { RpcError } from "./errors.js";
import type { Migration } from "./registry.js";

/**
 * The owner writer generation this code implements. Raise it, and declare the new value as
 * `writerFloor` on the migration that brings the new semantics, whenever a change makes old-shape
 * writes unsafe (a receipt, a revision or a grant an older writer would ignore or overwrite).
 *
 * 1: Round 4 (email reliability, connector receipts, Google grant ids, Drive write receipts, schedule
 *    revisions, share links bound to their page): older code sends without receipts, settles edited
 *    schedules, lets a stale refresh overwrite a relinked Google account and changes a page's link by
 *    its file's name.
 * 2: Stella #64 final review (Gmail sends keyed by their approval): older code keys a send by the
 *    call's wording and would send a saved draft again that this code recorded as sent.
 * 3: Drive's Recently deleted (drive.10-trash): older code hard-deletes the files this code keeps
 *    restorable, and drops the job that empties Recently deleted when it's due.
 * 4: Drive transfers and unlisted device copies (drive.11-unlisted-copies): older code lists device
 *    copies again and drops the jobs that delete expired transfers and unlist existing copies.
 */
export const OWNER_WRITER_GENERATION = 4;

/**
 * Migrations that shipped before `Migration.writerFloor` existed, with the generation their semantics
 * need. New migrations declare `writerFloor` themselves.
 */
const DECLARED_FLOORS: Readonly<Record<string, number>> = {
  "email.10-reliability": 1,
  "integrations.6-receipt-results": 1,
  "integrations.7-google-grant-id": 1,
  "drive.7-write-receipts": 1,
  "schedules.13-revision": 1,
};

export const migrationWriterFloor = (migration: Migration): number =>
  Math.max(migration.writerFloor ?? 0, DECLARED_FLOORS[migration.id] ?? 0);

/**
 * The floor is also kept as a ledger row marked as a contraction. Workers that predate the floor only
 * know the ledger's rule (an applied contraction they don't know means "this Worker is too old"), so
 * this row makes them refuse the owner instead of writing past the new rules. Newer workers read the
 * generation from the id.
 */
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

/**
 * What an HTTP client said it understands, and which kind of app it is (from its request; see `requestPlatform`).
 * Absent for the cloud's own internal callers, which ship with this code.
 */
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

/**
 * Refuses a request whose client lacks `capability` with a retryable upgrade error. Internal callers
 * (no client) always pass.
 */
export const requireClientCapability = (
  client: OwnerClient | undefined,
  capability: ClientCapability,
  feature: string,
): void => {
  if (!clientHas(client, capability)) throw clientUpgradeRequired(feature);
};
