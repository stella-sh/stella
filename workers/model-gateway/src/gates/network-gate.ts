import { DurableObject } from "cloudflare:workers";
import { GATEWAY_NETWORK_LIMITS, limitsAudienceFor } from "@stella/contracts/gateway/api";
import type { ManagedModelAudience } from "@stella/contracts/gateway/capability";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const BUCKET_MS = 10 * 60_000;
const PRUNE_INTERVAL_MS = HOUR_MS;

export type NetworkAdmission =
  | { ok: true }
  | { ok: false; refused: "rate_limited"; resetAt: number };

type BucketRow = { bucket: number; count: number };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS relay_buckets (
    bucket INTEGER PRIMARY KEY,
    count INTEGER NOT NULL
  )`,
  `DROP TABLE IF EXISTS mint_admissions`,
  `DROP TABLE IF EXISTS mint_refusals`,
];

export class NetworkGate extends DurableObject<Env> {
  private lastPrunedAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
      // Preserve any live 24h free-tier counts from the legacy per-request table before dropping it.
      const legacy = this.ctx.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_admissions'")
        .toArray();
      if (legacy.length > 0) {
        const cutoff = Date.now() - DAY_MS;
        this.ctx.storage.sql.exec(
          `INSERT INTO relay_buckets (bucket, count)
             SELECT CAST(admitted_at / ? AS INTEGER), COUNT(*)
               FROM relay_admissions
              WHERE audience = 'free' AND admitted_at > ?
              GROUP BY CAST(admitted_at / ? AS INTEGER)
           ON CONFLICT(bucket) DO UPDATE SET count = relay_buckets.count + excluded.count`,
          BUCKET_MS,
          cutoff,
          BUCKET_MS,
        );
        this.ctx.storage.sql.exec("DROP TABLE IF EXISTS relay_admissions");
      }
    });
  }

  async admitRelay(args: {
    audience: ManagedModelAudience;
    capShare: number;
  }): Promise<NetworkAdmission> {
    const audience = limitsAudienceFor(args.audience);
    if (audience !== "free") return { ok: true };

    const now = Date.now();
    const minBucket = Math.floor((now - DAY_MS) / BUCKET_MS);
    if (now - this.lastPrunedAt >= PRUNE_INTERVAL_MS) {
      this.ctx.storage.sql.exec("DELETE FROM relay_buckets WHERE bucket <= ?", minBucket);
      this.lastPrunedAt = now;
    }

    const rows = this.ctx.storage.sql
      .exec<BucketRow>("SELECT bucket, count FROM relay_buckets WHERE bucket > ? ORDER BY bucket ASC", minBucket)
      .toArray();
    let dayCount = 0;
    for (const row of rows) dayCount += row.count;

    const capShare = Number.isFinite(args.capShare)
      ? Math.min(1, Math.max(0, args.capShare))
      : 0;
    const dayLimit = Math.floor(GATEWAY_NETWORK_LIMITS.free.relayPerDay * capShare);
    if (dayCount >= dayLimit) {
      const oldestBucket = rows[0]?.bucket;
      return {
        ok: false,
        refused: "rate_limited",
        resetAt: oldestBucket !== undefined ? (oldestBucket + 1) * BUCKET_MS + DAY_MS : now + DAY_MS,
      };
    }

    const bucket = Math.floor(now / BUCKET_MS);
    this.ctx.storage.sql.exec(
      `INSERT INTO relay_buckets (bucket, count) VALUES (?, 1)
       ON CONFLICT(bucket) DO UPDATE SET count = relay_buckets.count + 1`,
      bucket,
    );
    return { ok: true };
  }
}
