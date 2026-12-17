import { DurableObject } from "cloudflare:workers";

export type D1Reader = Pick<D1DatabaseSession, "prepare" | "batch">;

type Read = { sql: string; params: unknown[] };

/**
 * Reads a D1 replica from a chosen region. A session goes to the nearest copy, and for anyone near the
 * primary that is the primary itself, so the caller's own region can't be relied on to miss it.
 */
export class D1ReplicaReader extends DurableObject<Cloudflare.Env> {
  async read(reads: Read[]): Promise<D1Result[] | null> {
    if (!this.env.DB) return null;
    const session = this.env.DB.withSession("first-unconstrained");
    const results = await session.batch(reads.map(({ sql, params }) => session.prepare(sql).bind(...params)));
    return results.every((result) => result.meta.served_by_primary === false) ? results : null;
  }
}
