import { PACK_BYTES } from "./packs.js";

/**
 * What all of a workspace's exports hold in memory at once, counted in the bytes they load. Every export used to hold
 * up to 8 MiB of files and more of the gaps between them, so a few dozen helpers starting together (after a release cut
 * all their downloads, say) ran the object out of memory, which cut them all again.
 */
export const EXPORT_MEMORY_BYTES = 32 * 1024 * 1024;
/** A few exports load as much at a time as a pack holds: files near each other there come with one request. */
const GROUP_MAX_BYTES = PACK_BYTES;
const GROUP_MIN_BYTES = 256 * 1024;
/** A reader that has taken nothing for this long gives its files back while others wait, and gets them again later. */
const IDLE_READER_MS = 5_000;
const LOOK_AGAIN_MS = 1_000;
const REPORT_EVERY_MS = 60_000;

/** Someone an export is sent to; `paused` while a piece is ready and not yet taken. */
export type ExportReader = { paused?: { since: number } };

export type ExportWaitReport = {
  /** Exports open, and those of them waiting for memory. */
  exports: number;
  waiting: number;
  heldBytes: number;
  waits: number;
  longestWaitMs: number;
  /** Times a slow reader gave its files back. */
  givenBack: number;
};

export class ExportShare {
  data: Map<string, Uint8Array> | null = null;
  released = false;

  constructor(
    readonly bytes: number,
    readonly reader: ExportReader,
    private readonly giveBack: (share: ExportShare) => void,
  ) {}

  release(): void {
    if (this.released) return;
    this.released = true;
    this.data = null;
    this.giveBack(this);
  }
}

type Waiter = { bytes: number; reader: ExportReader; since: number; grant(share: ExportShare): void };

export class ExportMemory {
  private held = 0;
  private readonly shares = new Set<ExportShare>();
  private readonly queue: Waiter[] = [];
  private waits = 0;
  private mostWaiting = 0;
  private longestWaitMs = 0;
  private givenBack = 0;
  private reportedAt = -Infinity;

  constructor(
    private readonly now: () => number,
    private readonly exports: () => number,
    private readonly report: (report: ExportWaitReport) => void,
    private readonly total = EXPORT_MEMORY_BYTES,
  ) {}

  /** How much one export loads at a time: small enough that every open export can hold that much at once. */
  groupBytes(): number {
    return Math.max(GROUP_MIN_BYTES, Math.min(GROUP_MAX_BYTES, Math.floor(this.total / Math.max(1, this.exports()))));
  }

  /** A share for reading ahead: only while nobody waits and half of the memory stays free for those who start. */
  spare(bytes: number, reader: ExportReader): ExportShare | null {
    return this.queue.length === 0 && this.held + bytes <= this.total / 2 ? this.hand(bytes, reader) : null;
  }

  /**
   * First come, first served. `urgent` goes ahead: that export is in the middle of a file, where nothing can be sent
   * to keep its connection alive.
   */
  async take(bytes: number, reader: ExportReader, gone: () => boolean, urgent = false): Promise<ExportShare> {
    const wanted = Math.min(bytes, this.total);
    if (this.queue.length === 0 && this.held + wanted <= this.total) return this.hand(wanted, reader);
    let share: ExportShare | null = null;
    let wake!: () => void;
    const granted = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const waiter: Waiter = {
      bytes: wanted,
      reader,
      since: this.now(),
      grant: (granted) => {
        share = granted;
        wake();
      },
    };
    if (urgent) this.queue.unshift(waiter);
    else this.queue.push(waiter);
    this.waits += 1;
    this.mostWaiting = Math.max(this.mostWaiting, this.queue.length);
    try {
      while (!share) {
        this.takeFromIdle();
        this.admit();
        if (share) break;
        // Its own clock, not one shared by all: a shared one would end with the request that started it.
        await Promise.race([granted, scheduler.wait(LOOK_AGAIN_MS)]);
        if (gone()) throw new Error("The export's reader has gone.");
      }
      return share;
    } catch (error) {
      (share as ExportShare | null)?.release();
      throw error;
    } finally {
      const at = this.queue.indexOf(waiter);
      if (at >= 0) this.queue.splice(at, 1);
      this.longestWaitMs = Math.max(this.longestWaitMs, this.now() - waiter.since);
      this.admit();
      this.tell();
    }
  }

  private hand(bytes: number, reader: ExportReader): ExportShare {
    const share = new ExportShare(bytes, reader, (returned) => {
      this.shares.delete(returned);
      this.held -= returned.bytes;
      this.admit();
    });
    this.shares.add(share);
    this.held += bytes;
    return share;
  }

  private admit(): void {
    while (this.queue.length > 0 && this.held + this.queue[0]!.bytes <= this.total) {
      const next = this.queue.shift()!;
      next.grant(this.hand(next.bytes, next.reader));
    }
  }

  /** Only shares whose files have arrived: one still being read from storage would go on filling memory uncounted. */
  private takeFromIdle(): void {
    const oldest = this.now() - IDLE_READER_MS;
    for (const share of [...this.shares]) {
      if (!share.data || !share.reader.paused || share.reader.paused.since > oldest) continue;
      this.givenBack += 1;
      share.release();
    }
  }

  private tell(): void {
    if (this.now() - this.reportedAt < REPORT_EVERY_MS) return;
    this.reportedAt = this.now();
    this.report({
      exports: this.exports(),
      waiting: this.mostWaiting,
      heldBytes: this.held,
      waits: this.waits,
      longestWaitMs: this.longestWaitMs,
      givenBack: this.givenBack,
    });
    this.waits = this.mostWaiting = this.longestWaitMs = this.givenBack = 0;
  }
}