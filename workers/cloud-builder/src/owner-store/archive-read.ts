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
const HELD_READS = "archive.heldReads";
/** Pages from a helper's own stores arrive whole, where the account's own database hands out one at a time. So the account
 * takes in this many at once, however many helpers are opened, and the rest wait holding nothing. It keeps the account
 * answering everything else: with 200 histories opening at once, helpers got four times as many records in. At two bytes
 * a character an event page is at most 2 MB (512 KB archived and 512 KB live) and a history page 4 MB, so 40 MB of the 128.
 * The two wait apart, so long histories don't hold up event reads. They need no turn in the lane above, since an event
 * read takes its live rows before it yields and pages are pinned. */
const AT_ONCE = { events: 4, history: 8 };
const HELD_WAIT_MS = 20_000;
type Held = { running: number; waiting: Array<() => void> };
export const heldRead = async <T>(db: OwnerDbReader, kind: keyof typeof AT_ONCE, work: () => Promise<T>): Promise<T> => {
  const memory = db.memory;
  if (!memory) throw new RpcError("UNAVAILABLE", "Archive reader unavailable.");
  const key = `${HELD_READS}.${kind}`;
  let reads = memory.get(key) as Held | undefined;
  if (!reads) memory.set(key, (reads = { running: 0, waiting: [] }));
  const { waiting } = reads;
  if (reads.running < AT_ONCE[kind]) reads.running++;
  else {
    // A finished read hands its place over, so the count stays right. A store that hangs must not hold up the rest for good.
    await new Promise<void>((resolve, reject) => {
      waiting.push(resolve);
      const giveUp = () => {
        const at = waiting.indexOf(resolve);
        if (at < 0) return;
        waiting.splice(at, 1);
        reject(new RpcError("UNAVAILABLE", "Too many histories are opening at once. Please retry.", { retryable: true }));
      };
      void scheduler.wait(HELD_WAIT_MS).then(giveUp);
    });
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else reads.running--;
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
