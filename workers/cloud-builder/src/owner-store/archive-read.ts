import type { OwnerDbReader } from "./registry.js";
import { RpcError } from "./errors.js";

// One scratch lane per OwnerStore, including background movers. Queue only
// the right to run, never captured packs, SQL cursors or an RPC response.
// Existing movers use a boolean and re-arm themselves when the lane is busy.
const WORKING = "owner.archiveWorking";
const TAIL = "owner.archiveReadTail";
export const archiveRead = async <T>(db: OwnerDbReader, work: () => Promise<T>): Promise<T> => {
  const memory = db.memory;
  if (!memory) throw new RpcError("UNAVAILABLE", "Archive reader unavailable.");
  const previous = memory.get(TAIL) as Promise<void> | undefined;
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  memory.set(TAIL, tail);
  try {
    if (previous) {
      await previous;
      // Let Live encode and release the preceding value before reserving
      // another page (including when both reads are entirely local).
      await scheduler.wait(0);
    }
    while (memory.has(WORKING)) await scheduler.wait(25);
    memory.set(WORKING, tail);
    return await work();
  } finally {
    if (memory.get(WORKING) === tail) memory.delete(WORKING);
    if (memory.get(TAIL) === tail) memory.delete(TAIL);
    release();
  }
};
