import { IncrementalSha256 } from "./sha256.js";
import type { WorldSqlStore } from "./store.js";

// One RPC has its own CPU allowance. Network waits yield to unrelated saves.
// Only an incremental digest and offset survive between slices, never the body.
const SLICE_BYTES = 128 * 1024 * 1024;
const MAX_CHECKS = 16;
// The existing client can wait up to 30 s between attempts. A hibernatable
// object goes cold after just 10 s. A bounded expiry timer also keeps the
// session warm across that backoff; an actual restart still drops the hash.
const IDLE_MS = 45_000;
type Check = {
  sha256: string;
  key: string;
  hash: IncrementalSha256;
  offset: number;
  busy: boolean;
};
export type CheckResult = "stored" | "gone" | "invalid" | "more" | "busy";

/** Volatile by design. A cold WorldStore rechecks the same immutable key from
 * byte zero. A client or a different Worker cannot supply or resume a digest. */
export class UploadChecks {
  constructor(private readonly ctx: DurableObjectState) {}
  private readonly checks = new Map<string, Check>();

  async step(
    world: WorldSqlStore, bucket: R2Bucket, sha256: string, uploadId: string, until: number,
  ): Promise<CheckResult> {
    const target = world.r2UploadTarget(sha256);
    if (!target || target.uploadId !== uploadId) return await world.blobLocation(sha256) ? "stored" : "gone";
    let check = this.checks.get(uploadId);
    if (!check) {
      if (this.checks.size >= MAX_CHECKS) return "busy";
      check = { sha256, key: target.r2Key, hash: new IncrementalSha256(), offset: 0, busy: false };
      this.checks.set(uploadId, check);
    }
    if (check.key !== target.r2Key || check.sha256 !== sha256) return "gone";
    if (check.busy) return "busy";
    check.busy = true;
    try {
      const offset = check.offset;
      const length = Math.min(SLICE_BYTES, target.size - offset);
      const object = await bucket.get(check.key, { range: { offset, length } });
      if (object && object.size === target.size) {
        const reader = object.body.getReader({ mode: "byob" });
        let buffer = new Uint8Array(1024 * 1024);
        for (;;) {
          const { done, value } = await reader.readAtLeast(buffer.byteLength, buffer);
          if (done) break;
          check.hash.update(value);
          check.offset += value.byteLength;
          if (check.offset < offset + length && Date.now() >= until) {
            await reader.cancel().catch(() => undefined);
            return "more";
          }
          buffer = new Uint8Array(value.buffer);
        }
        if (check.offset !== offset + length) throw new Error("Truncated workspace verification read.");
        if (check.offset < target.size) return "more";
        if (check.hash.digestHex() === sha256) {
          return await world.finishR2Upload(sha256, uploadId) ? "stored" : "gone";
        }
      } else if (object) {
        await object.body.cancel();
      }
      this.checks.delete(uploadId);
      await world.discardR2Upload(sha256, uploadId);
      return "invalid";
    } catch (error) {
      // A failed stream cannot be used to establish the next offset.
      this.checks.delete(uploadId);
      throw error;
    } finally {
      check.busy = false;
      if (check.offset >= target.size) this.checks.delete(uploadId);
      else if (this.checks.get(uploadId) === check) {
        const paused = check;
        const offset = paused.offset;
        this.ctx.waitUntil(scheduler.wait(IDLE_MS).then(() => {
          if (!paused.busy && paused.offset === offset && this.checks.get(uploadId) === paused) {
            this.checks.delete(uploadId);
          }
        }));
      }
    }
  }
}
