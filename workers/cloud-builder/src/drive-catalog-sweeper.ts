import { DriveCatalog as MovedDrive, RETRY } from "./drive-catalog.js";
import { unavailable } from "./owner-store/drive-format.js";
import { abortDriveUploads, SLOW_WRITE_MS } from "./owner-store/drive-grants.js";

/** The cloud builder's own class. It also keeps the watch over a deleted account's bucket prefix, which needs the R2 API
 * token and everything that comes with it, so that stays out of the small Worker. */
export class DriveCatalog extends MovedDrive {
  // This named instance is a deletion tombstone, not a file catalog. No
  // cleartext owner, path, capability or Gate job survives the final erase.
  // A lost scheduling reply can be replayed before the Gate is erased.
  async watchDeleted(prefix: string): Promise<void> {
    await this.serial(async () => {
      const { storage } = this.ctx;
      if (!/^drive\/[0-9a-f]{64}\/$/.test(prefix) || this.ctx.id.name !== `deleted:${prefix}` || storage.kv.get("identity")) throw unavailable();
      const prior = storage.kv.get<{ prefix: string; due: number }>("sweep");
      const sweep = prior ?? { prefix, due: Date.now() + SLOW_WRITE_MS };
      storage.kv.put("sweep", sweep);
      await storage.setAlarm(sweep.due);
    });
  }

  async alarm(): Promise<void> {
    await this.serial(async () => {
      const { storage } = this.ctx;
      const sweep = storage.kv.get<{ prefix: string; due: number }>("sweep");
      if (!sweep) return;
      const { prefix, due } = sweep;
      if (Date.now() < due) return await storage.setAlarm(due);
      // Re-arm before any R2 I/O, including the multipart check. Keep the
      // marker until a subsequent empty listing proves every page drained.
      await storage.setAlarm(Date.now() + RETRY);
      if (await abortDriveUploads({ env: this.env }, prefix)) return;
      const bucket = this.env.DRIVE;
      if (!bucket) throw unavailable();
      const listed = await bucket.list({ prefix, limit: 1_000 });
      if (listed.objects.length) await bucket.delete(listed.objects.map((row) => row.key));
      if (listed.truncated || listed.objects.length) return await storage.setAlarm(Date.now() + 1_000);
      storage.kv.delete("sweep");
      await storage.deleteAlarm();
    });
  }
}
