import type { PackedRequest } from "./packs.js";

/**
 * What all of a workspace's exports hold in memory at once, counted in the bytes they load. Every export used to hold
 * up to 8 MiB of files and more of the gaps between them, so a few dozen helpers starting together (after a release cut
 * all their downloads, say) ran the object out of memory, which cut them all again.
 *
 * They download the same workspace, so a piece of a pack is read once and held once for all of them that need it. The
 * object has six connections to storage: reading everything again for each export made a hundred of them crawl.
 */
export const EXPORT_MEMORY_BYTES = 24 * 1024 * 1024;
/** Packs are read in pieces cut at fixed places, so that two exports ask for the same ones. */
export const EXPORT_PIECE_BYTES = 1024 * 1024;
/** A few exports load as much at a time as a pack holds. */
const GROUP_MAX_BYTES = 8 * 1024 * 1024;
/** A piece, with the end of a file that starts in it. */
const GROUP_MIN_BYTES = EXPORT_PIECE_BYTES + 512 * 1024;
const READS_AT_ONCE = 6;
/** Pauses before a failed read is tried again: its failure would end every export that waits for the piece. */
const READ_AGAIN_MS = [200, 1_000];
/** A read without an answer for this long is given up and tried again: one that never answers would hold its turn. */
const READ_LIMIT_MS = 25_000;
const READ_LOOK_MS = 5_000;
/** A reader that has taken nothing for this long gives its files back while others wait, and gets them again later. */
const IDLE_READER_MS = 5_000;
const LOOK_AGAIN_MS = 1_000;
const REPORT_EVERY_MS = 60_000;

/** Someone an export is sent to: how many had been opened before, and `paused` while a piece is ready and not yet taken. */
export type ExportReader = { order: number; paused?: { since: number } };

/** What a group of files takes: pieces of packs, and bytes from the database that only this export holds. */
export type ExportNeed = { packed: readonly PackedRequest[]; own: number };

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

type Piece = { id: string; key: string; bytes: number; data: Promise<Uint8Array>; loading: boolean; holders: number };

const pieceId = ({ key, offset, length }: PackedRequest): string => `${key}:${offset}:${length}`;

export class ExportShare {
  data: Map<string, Uint8Array> | null = null;
  released = false;

  constructor(
    readonly own: number,
    public pieces: readonly Piece[],
    readonly reader: ExportReader,
    private readonly giveBack: (share: ExportShare) => void,
  ) {}

  release(): void {
    if (this.released) return;
    this.released = true;
    this.data = null;
    this.giveBack(this);
    this.pieces = [];
  }
}

type Waiter = { need: ExportNeed; reader: ExportReader; urgent: boolean; since: number; grant(share: ExportShare): void };

export class ExportMemory {
  /** Everything in memory, and the part of it that nobody needs right now. */
  private held = 0;
  private idle = 0;
  /** In the order they were last needed. */
  private readonly pieces = new Map<string, Piece>();
  private readonly shares = new Set<ExportShare>();
  private readonly queue: Waiter[] = [];
  private reading = 0;
  private readonly readers: (() => void)[] = [];
  private readonly unanswered = new Set<{ since: number; giveUp(): void }>();
  private watching = false;
  private waits = 0;
  private mostWaiting = 0;
  private longestWaitMs = 0;
  private givenBack = 0;
  private reportedAt = -Infinity;

  constructor(
    private readonly now: () => number,
    private readonly exports: () => number,
    private readonly read: (request: PackedRequest, givenUp: () => boolean) => Promise<Uint8Array>,
    private readonly report: (report: ExportWaitReport) => void,
    private readonly total = EXPORT_MEMORY_BYTES,
  ) {}

  /** How much one export loads at a time: less, the more of them are open. */
  groupBytes(): number {
    return Math.max(GROUP_MIN_BYTES, Math.min(GROUP_MAX_BYTES, Math.floor(this.total / Math.max(1, this.exports()))));
  }

  /** A share for reading ahead: only while nobody waits and half of the memory stays free for those who start. */
  spare(need: ExportNeed, reader: ExportReader): ExportShare | null {
    return this.queue.length === 0 && this.fits(need, this.total / 2) ? this.hand(need, reader) : null;
  }

  /**
   * The export opened first goes first: with more of them than storage can feed, some should be done early instead of
   * all of them late. Nobody waits for what is in memory already. `urgent` goes ahead: that export is in the middle of
   * a file, where nothing can be sent to keep its connection alive.
   */
  async take(need: ExportNeed, reader: ExportReader, gone: () => boolean, urgent = false): Promise<ExportShare> {
    if (this.queue.length === 0 ? this.fits(need) : this.missing(need) === 0) return this.hand(need, reader);
    let share: ExportShare | null = null;
    let wake!: () => void;
    const granted = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const waiter: Waiter = {
      need,
      reader,
      urgent,
      since: this.now(),
      grant: (given) => {
        share = given;
        wake();
      },
    };
    const behind = this.queue.findIndex((other) =>
      other.urgent === urgent ? other.reader.order > reader.order : urgent);
    this.queue.splice(behind < 0 ? this.queue.length : behind, 0, waiter);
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

  /** The packs of which a piece is in memory or on its way. */
  packs(): Set<string> {
    const keys = new Set<string>();
    for (const { key } of this.pieces.values()) keys.add(key);
    return keys;
  }

  /** Pieces stay for the exports that come behind, and go with the last of them. */
  exportEnded(): void {
    if (this.exports() === 0) this.makeRoom(Infinity);
  }

  private missing(need: ExportNeed): number {
    return need.packed.reduce((sum, request) => sum + (this.pieces.has(pieceId(request)) ? 0 : request.length), need.own);
  }

  private fits(need: ExportNeed, limit = this.total): boolean {
    let wanted = this.missing(need);
    // Idle pieces make room, but not the ones this need is about to use.
    for (const request of need.packed) {
      const piece = this.pieces.get(pieceId(request));
      if (piece && piece.holders === 0 && !piece.loading) wanted += piece.bytes;
    }
    const kept = this.held - this.idle;
    return kept === 0 || kept + wanted <= limit;
  }

  private hand(need: ExportNeed, reader: ExportReader): ExportShare {
    const pieces: Piece[] = [];
    // The ones already here first, so that making room for the others can't drop them.
    for (const request of need.packed) {
      const piece = this.pieces.get(pieceId(request));
      if (!piece) continue;
      if (piece.holders === 0 && !piece.loading) this.idle -= piece.bytes;
      piece.holders += 1;
    }
    for (const request of need.packed) {
      const id = pieceId(request);
      let piece = this.pieces.get(id);
      if (piece) {
        this.pieces.delete(id);
        this.pieces.set(id, piece);
      } else {
        this.makeRoom(request.length);
        piece = this.load(id, request);
      }
      pieces.push(piece);
    }
    this.makeRoom(need.own);
    this.held += need.own;
    const share = new ExportShare(need.own, pieces, reader, (returned) => {
      this.shares.delete(returned);
      this.held -= returned.own;
      for (const piece of returned.pieces) {
        piece.holders -= 1;
        if (piece.holders === 0 && !piece.loading && this.pieces.get(piece.id) === piece) this.idle += piece.bytes;
      }
      this.exportEnded();
      this.admit();
    });
    this.shares.add(share);
    return share;
  }

  private makeRoom(bytes: number): void {
    for (const [id, piece] of this.pieces) {
      if (this.held + bytes <= this.total) return;
      if (piece.holders > 0 || piece.loading) continue;
      this.pieces.delete(id);
      this.held -= piece.bytes;
      this.idle -= piece.bytes;
    }
  }

  private load(id: string, request: PackedRequest): Piece {
    const piece: Piece = { id, key: request.key, bytes: request.length, data: this.readInTurn(request), loading: true, holders: 1 };
    this.pieces.set(id, piece);
    this.held += piece.bytes;
    piece.data.then(
      () => {
        piece.loading = false;
        if (piece.holders > 0) return;
        this.idle += piece.bytes;
        this.exportEnded();
        this.admit();
      },
      () => {
        piece.loading = false;
        this.pieces.delete(id);
        this.held -= piece.bytes;
        this.admit();
      },
    );
    return piece;
  }

  private async readInTurn(request: PackedRequest): Promise<Uint8Array> {
    if (this.reading >= READS_AT_ONCE) await new Promise<void>((resolve) => this.readers.push(resolve));
    else this.reading += 1;
    try {
      for (let tries = 0; ; tries += 1) {
        try {
          return await this.readInTime(request);
        } catch (error) {
          const pause = READ_AGAIN_MS[tries];
          if (pause === undefined) throw error;
          await scheduler.wait(pause);
        }
      }
    } finally {
      const next = this.readers.shift();
      if (next) next();
      else this.reading -= 1;
    }
  }

  /** An answer that comes too late goes nowhere: the promise it would settle is settled. */
  private async readInTime(request: PackedRequest): Promise<Uint8Array> {
    let givenUp = false;
    let giveUp!: () => void;
    const limit = new Promise<never>((_, reject) => {
      giveUp = () => {
        givenUp = true;
        reject(new Error("Workspace storage did not answer in time."));
      };
    });
    const entry = { since: this.now(), giveUp };
    this.unanswered.add(entry);
    void this.watchReads();
    try {
      return await Promise.race([this.read(request, () => givenUp), limit]);
    } finally {
      this.unanswered.delete(entry);
    }
  }

  /** One clock for all reads, and none while there are no reads. */
  private async watchReads(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    try {
      while (this.unanswered.size > 0) {
        await scheduler.wait(READ_LOOK_MS);
        for (const entry of this.unanswered) if (this.now() - entry.since >= READ_LIMIT_MS) entry.giveUp();
      }
    } finally {
      this.watching = false;
    }
  }

  private admit(): void {
    for (;;) {
      const at = this.queue.findIndex((waiter, index) => index === 0 ? this.fits(waiter.need) : this.missing(waiter.need) === 0);
      if (at < 0) return;
      const [next] = this.queue.splice(at, 1);
      next!.grant(this.hand(next!.need, next!.reader));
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
      heldBytes: this.held - this.idle,
      waits: this.waits,
      longestWaitMs: this.longestWaitMs,
      givenBack: this.givenBack,
    });
    this.waits = this.mostWaiting = this.longestWaitMs = this.givenBack = 0;
  }
}