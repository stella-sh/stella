import type { IdentityLevel } from "@stella/contracts/gateway/api";
import type { OwnerDb, OwnerPurgeMode } from "./registry.js";
import { RpcError } from "./errors.js";

export type OwnerState = {
  generation: string;
  writable: boolean;
  closed: boolean;
  deletionHold: boolean;
  identityLevel: IdentityLevel;
  minIatMs: number;
  purge: { requestId: string; mode: OwnerPurgeMode } | null;
};

type OwnerStateRow = {
  generation: string;
  writable: number;
  closed: number;
  is_anonymous: number;
  identity_level: number;
  min_iat_ms: number;
  purge_request_id: string | null;
  purge_mode: string | null;
  deletion_hold?: number;
};

const toIdentityLevel = (value: unknown): IdentityLevel =>
  value === 2 || value === 3 ? value : 1;

const OWNER_STATE_CACHE_KEY = "account:owner_state";

export const invalidateOwnerState = (db: OwnerDb): void => {
  db.memory?.delete(OWNER_STATE_CACHE_KEY);
};


export const readOwnerState = (db: OwnerDb): OwnerState => {
  const cached = db.memory?.get(OWNER_STATE_CACHE_KEY) as OwnerState | undefined;
  if (cached) return cached;
  let row = db.one<OwnerStateRow>("SELECT * FROM owner_state WHERE id = 1");
  if (!row) {
    db.run(
      `INSERT INTO owner_state (id, generation, writable, closed, is_anonymous, identity_level, min_iat_ms)
       VALUES (1, ?, 1, 0, 0, 1, 0)`,
      crypto.randomUUID(),
    );
    row = db.one<OwnerStateRow>("SELECT * FROM owner_state WHERE id = 1")!;
  }
  const state: OwnerState = {
    generation: row.generation,
    writable: row.writable === 1 && row.deletion_hold !== 1,
    closed: row.closed === 1,
    deletionHold: row.deletion_hold === 1,
    identityLevel: toIdentityLevel(row.identity_level),
    minIatMs: row.min_iat_ms,
    purge:
      row.purge_request_id && (row.purge_mode === "reset" || row.purge_mode === "delete")
        ? { requestId: row.purge_request_id, mode: row.purge_mode }
        : null,
  };
  db.memory?.set(OWNER_STATE_CACHE_KEY, state);
  return state;
};

export const ACCOUNT_RESETTING_REASON = "account_resetting";
export const accountResettingError = (): RpcError =>
  new RpcError("UNAVAILABLE", "Stella is still deleting this account's data. Try again in a moment.", {
    retryable: true,
    retryAfterMs: 2_000,
    reason: ACCOUNT_RESETTING_REASON,
  });
