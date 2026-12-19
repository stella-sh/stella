import type { CloudHomeStore } from "./cloud-home-store.js";
import type { MemoryPolicy } from "@stella/contracts/turn-plane/memory-policy";

export type OwnerHomeContext = {
  revision: number;
  builtins?: string;
  worldMemoryEmpty?: boolean;
  memory: Awaited<ReturnType<CloudHomeStore["getMemoryContext"]>>;
  skills: Awaited<ReturnType<CloudHomeStore["loadSkillCatalog"]>>;
};
// v2: entries carry memory.erasedAt. v1 entries are dropped as v2 ones are written.
const CACHE = "homeContext:cache:v2";
const PREVIOUS_CACHE = "homeContext:cache:v1";
const VERSION = "homeContext:revision:v1:";

export class OwnerHomeContextCache {
  private resident?: OwnerHomeContext;
  constructor(private readonly storage: DurableObjectStorage) {}

  async changed(ownerGeneration: string, revision: number): Promise<void> {
    const key = VERSION + ownerGeneration;
    await this.storage.transaction(async (txn) => {
      const current = (await txn.get<number>(key)) ?? 0;
      if (revision <= current) return;
      await txn.put(key, revision);
      const cached = await txn.get<OwnerHomeContext>(CACHE);
      if (cached?.memory.preference.ownerGeneration === ownerGeneration)
        await txn.delete(CACHE);
    });
    this.resident = undefined;
  }

  async load(args: {
    ownerGeneration: string;
    builtins?: string;
    assertPolicy(policy: MemoryPolicy): Promise<void>;
    fetch(): Promise<Omit<OwnerHomeContext, "revision">>;
  }): Promise<OwnerHomeContext> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision =
        (await this.storage.get<number>(VERSION + args.ownerGeneration)) ?? 0;
      const cached =
        this.resident ?? (await this.storage.get<OwnerHomeContext>(CACHE));
      if (
        cached &&
        cached.revision === revision &&
        cached.memory.preference.ownerGeneration === args.ownerGeneration &&
        (cached.builtins ?? "") === (args.builtins ?? "")
      ) {
        try {
          await args.assertPolicy(cached.memory.preference);
          if (
            ((await this.storage.get<number>(VERSION + args.ownerGeneration)) ??
              0) === revision
          ) {
            this.resident = cached;
            return cached;
          }
        } catch {
        }
      }
      const loaded = {
        ...(await args.fetch()),
        revision,
        ...(args.builtins ? { builtins: args.builtins } : {}),
      };
      await args.assertPolicy(loaded.memory.preference);
      if (
        ((await this.storage.get<number>(VERSION + args.ownerGeneration)) ??
          0) !== revision
      )
        continue;
      // SQLite KV values are capped at 128 KiB.
      if (
        new TextEncoder().encode(JSON.stringify(loaded)).byteLength < 100_000
      ) {
        await this.storage.put(CACHE, loaded);
      } else await this.storage.delete(CACHE);
      await this.storage.delete(PREVIOUS_CACHE);
      this.resident = loaded;
      return loaded;
    }
    throw new Error(
      "Cloud home context changed repeatedly during preparation.",
    );
  }
}
