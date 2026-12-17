import type { OwnerDbReader } from "./registry.js";
import { RpcError } from "./errors.js";

// One scratch lane per OwnerStore, including background movers. Queue only
// the right to run, never captured packs, SQL cursors or an RPC response.
// Existing movers use a boolean and re-arm themselves when the lane is busy.
const WORKING = "owner.archiveWorking";
const TAIL = "owner.archiveReadTail";
const BESIDE = "owner.archiveReadBeside";
/** The events mover's name in the lane. Its page is about 96 KiB, so one event read fits beside it. The read takes its
 * live rows before it yields and the page is pinned, so the page can be sealed meanwhile. */
export const EVENT_PAGES = "events.pages";
/** `beside` names the one mover this read need not wait for; everything else still takes its turn. */
export const archiveRead = async <T>(db: OwnerDbReader, work: () => Promise<T>, beside?: string): Promise<T> => {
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
    while (memory.has(WORKING) && memory.get(WORKING) !== beside) await scheduler.wait(25);
    memory.set(memory.has(WORKING) ? BESIDE : WORKING, tail);
    return await work();
  } finally {
    for (const slot of [WORKING, BESIDE]) if (memory.get(slot) === tail) memory.delete(slot);
    if (memory.get(TAIL) === tail) memory.delete(TAIL);
    release();
  }
};
/** A read is queued that cannot go beside the events mover, so the mover should stop after its page. */
export const readWaiting = (memory: Map<string, unknown>): boolean => memory.has(TAIL) && !memory.has(BESIDE);
/** The events mover is done. A read still running beside it takes the lane, so no other mover starts next to that read. */
export const leaveEventPages = (memory: Map<string, unknown>): void => {
  const reader = memory.get(BESIDE);
  memory.delete(BESIDE);
  if (reader) memory.set(WORKING, reader);
  else memory.delete(WORKING);
};
