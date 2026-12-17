import type { OwnerDbReader } from "./registry.js";
import { RpcError } from "./errors.js";

// One scratch lane per OwnerStore, including background movers. Queue only
// the right to run, never captured packs, SQL cursors or an RPC response.
// Existing movers use a boolean and re-arm themselves when the lane is busy.
const WORKING = "owner.archiveWorking";
const TAIL = "owner.archiveReadTail";
const BESIDE = "owner.archiveReadBeside";
/** Movers' names in the lane. Each holds a bounded page (events ~96 KiB, archive ~512 KiB per kind, a cost pack
 * 512 KiB, dormant 384 KiB plus one oversized helper), so one event read fits beside it. An event read takes its live
 * rows before it yields and pages are pinned, so a page can finish meanwhile. */
export const EVENT_PAGES = "events.pages";
export const ARCHIVE_PAGES = "archive.pages";
export const LEDGER_PAGES = "billing.ledgerArchive";
export const DORMANT_PAGES = "dormant.pages";
export const EVENT_READ_PASSES: ReadonlySet<unknown> = new Set([EVENT_PAGES, ARCHIVE_PAGES, LEDGER_PAGES, DORMANT_PAGES]);
/** `beside` names the movers this read need not wait for; everything else still takes its turn. */
export const archiveRead = async <T>(
  db: OwnerDbReader,
  work: () => Promise<T>,
  beside?: ReadonlySet<unknown>,
): Promise<T> => {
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
    while (memory.has(WORKING) && !beside?.has(memory.get(WORKING))) await scheduler.wait(25);
    memory.set(memory.has(WORKING) ? BESIDE : WORKING, tail);
    return await work();
  } finally {
    for (const slot of [WORKING, BESIDE]) if (memory.get(slot) === tail) memory.delete(slot);
    if (memory.get(TAIL) === tail) memory.delete(TAIL);
    release();
  }
};
/** A read is queued that cannot go beside the mover, so the mover should stop after its page. */
export const readWaiting = (memory: Map<string, unknown>): boolean => memory.has(TAIL) && !memory.has(BESIDE);
/** A named mover is done. A read still running beside it takes the lane, so no other mover starts next to that read. */
export const leaveLane = (memory: Map<string, unknown>): void => {
  const reader = memory.get(BESIDE);
  memory.delete(BESIDE);
  if (reader) memory.set(WORKING, reader);
  else memory.delete(WORKING);
};
