import {
  BACKFILL_BATCH_BYTES,
  BACKFILL_BATCH_RECORDS,
  DB_PRESSURE_AGGRESSIVE_BYTES,
  DB_PRESSURE_AGGRESSIVE_ROWS,
  DB_PRESSURE_EMERGENCY_BYTES,
  DB_PRESSURE_EMERGENCY_ROWS,
  CUT_SCAN_MAX_ROWS,
  HOT_MAX_BYTES,
  MAX_SEGMENTS_PER_READ,
  RESIDENT_CONTEXT_TOKENS,
  RESIDENT_ROLLOVER_TOKENS,
  utf8Length,
  type ConversationLogger,
  type JournalRange,
  type JournalRecord,
} from "./conversation-types.js";
import { sha256Hex } from "./hash.js";
import { PiEntryArchive, type ArchivedPiEntry } from "./pi-entry-archive.js";
import { piTableSnapshotBytes } from "./pi-table-snapshot.js";
import type {
  Journal,
  JournalRow,
  SegmentRow,
} from "./journal.js";

const SEGMENT_MAX_ROWS = 1_000;
const SEGMENT_MAX_BYTES = 8 * 1024 * 1024;
const SEGMENTS_PER_PASS = 4;
const CUT_BOUNDARY_CANDIDATES = 64;
const ARCHIVE_READ_ROWS = 500;
const SEGMENT_CACHE_ENTRIES = 2;
const SEGMENT_CACHE_BYTES = 12 * 1024 * 1024;
const PURGE_BATCH = 200;
const PURGE_MAX_FAILED_BATCHES = 3;
const R2_TIMEOUT_MS = 30_000;

const pad = (value: number): string => String(value).padStart(12, "0");

const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Archive storage timed out.")),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

export type SegmentHeader = {
  v: 1;
  conversationId: string;
  ownerId: string;
  epoch: number;
  firstSeq: number;
  lastSeq: number;
  rows: number;
  createdAt: number;
};

export class ConversationArchive {
  private ownerHashCache: { ownerId: string; hash: string } | null = null;
  private readonly segmentCache = new Map<string, { bytes: number; rows: JournalRow[] }>();

  private readonly inFlight = new Set<Promise<unknown>>();

  private sealed = false;
  private rolling: Promise<void> | null = null;
  private rerunAt: number | null = null;
  private noBoundaryMemo: {
    epoch: number;
    floor: number;
    ceiling: number;
    hadRowAfterCeiling: boolean;
    latestTerminalTurnIdAtOrBelow: string | null;
  } | null = null;

  seal(): void {
    this.sealed = true;
  }

  constructor(
    private readonly bucket: R2Bucket | undefined,
    private readonly journal: Journal,
    private readonly log: ConversationLogger,
    private readonly checkpointSeq: () => Promise<number | undefined>,
    private readonly storage?: DurableObjectStorage,
  ) {
    this.piEntries =
      bucket && storage
        ? new PiEntryArchive(
            storage.sql,
            storage,
            bucket,
            () => this.journal.ensureCrypto(),
            log,
          )
        : null;
  }

  private readonly piEntries: PiEntryArchive | null;
  private piWrites = Promise.resolve();

  // Erasure must not retire an R2 key while a prior PUT is still in flight.
  private writePi<T>(work: () => Promise<T>): Promise<T> {
    const next = this.piWrites.then(work);
    this.piWrites = next.then(() => undefined, () => undefined);
    return this.track(next);
  }

  async *readColdPiEntry(id: string): AsyncGenerator<Uint8Array> {
    if (this.piEntries) yield* this.piEntries.readColdEntry(id);
  }

  get available(): boolean {
    return this.bucket !== undefined;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => {
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
    return tracked;
  }

  async quiesce(): Promise<void> {
    for (let pass = 0; pass < 4 && this.inFlight.size > 0; pass += 1) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private async prefix(): Promise<string | null> {
    const meta = this.journal.meta();
    if (!meta.owner_id || !meta.conversation_id) return null;
    if (this.ownerHashCache?.ownerId !== meta.owner_id) {
      this.ownerHashCache = {
        ownerId: meta.owner_id,
        hash: await sha256Hex(meta.owner_id),
      };
    }
    return `conversations/${this.ownerHashCache.hash}/${meta.conversation_id}`;
  }

  async writeSpill(
    writerKey: string,
    payloadJson: string,
  ): Promise<string | null> {
    if (!this.bucket) return null;
    if (this.sealed || this.journal.isDeleted()) return null;
    return this.track(this.spill(writerKey, payloadJson));
  }

  private async spill(
    writerKey: string,
    payloadJson: string,
  ): Promise<string | null> {
    const prefix = await this.prefix();
    if (!this.bucket || !prefix) return null;
    const key = `${prefix}/spill/${(await sha256Hex(writerKey)).slice(0, 32)}.json.gz`;
    const stored = this.journal.encodePayload(payloadJson);
    const body = await gzip([new TextEncoder().encode(stored)]);
    await withTimeout(this.bucket.put(key, body), R2_TIMEOUT_MS);
    this.journal.recordSpill(key, utf8Length(stored), Date.now());
    return key;
  }

  async readSpill(key: string): Promise<unknown | null> {
    if (!this.bucket) return null;
    const object = await withTimeout(this.bucket.get(key), R2_TIMEOUT_MS);
    if (!object) return null;
    const text = await new Response(
      object.body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    try {
      return JSON.parse(this.journal.decodePayload(text));
    } catch {
      return null;
    }
  }

  async maybeRollover(now: number): Promise<void> {
    if (!this.bucket) return;
    if (this.sealed || this.journal.isDeleted()) return;
    if (this.rolling) {
      this.rerunAt = Math.max(this.rerunAt ?? now, now);
      return await this.rolling;
    }
    const rolling = this.track(
      (async () => {
        for (let at: number | null = now; at !== null; ) {
          this.rerunAt = null;
          await this.rollover(at);
          await this.archivePiEntries(at);
          at = this.sealed || this.journal.isDeleted() ? null : this.rerunAt;
        }
      })().finally(() => {
        this.rolling = null;
        this.rerunAt = null;
      }),
    );
    this.rolling = rolling;
    return await rolling;
  }

  private async archivePiEntries(now: number): Promise<void> {
    if (!this.piEntries) return;
    try {
      const prefix = await this.prefix();
      if (!prefix) return;
      await this.writePi(async () => {
        await this.piEntries?.prune(prefix, () => this.sealed || this.journal.isDeleted(), now);
        if (this.journal.purgePending()) await this.drainPurge();
      });
    } catch (error) {
      this.log("error", "pi_entries_archive_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // An older build may have removed the manifest without deleting sidecars.
  // After seal + quiesce, R2 itself is the retry cursor: remove the first
  // page until empty, and keep the journal identity on any failure.
  async sweepPiEntries(): Promise<boolean> {
    if (!this.bucket) return true;
    const conversation = await this.prefix();
    if (!conversation) return true;
    const prefix = `${conversation}/pi-entries/`;
    try {
      for (;;) {
        const page = await withTimeout(this.bucket.list({ prefix, limit: 1000 }), R2_TIMEOUT_MS);
        if (page.objects.length === 0) return !page.truncated;
        await withTimeout(this.bucket.delete(page.objects.map(({ key }) => key)), R2_TIMEOUT_MS);
        if (!page.truncated) return true;
      }
    } catch (error) {
      this.log("error", "conversation_pi_sweep_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  piEntryArchiveKeys(): string[] {
    return this.piEntries?.allKeys() ?? [];
  }

  async readPiEntries(
    piConversationId: number,
    options: { beforeId?: number; limit?: number } = {},
  ): Promise<{ entries: ArchivedPiEntry[]; hasOlder: boolean }> {
    if (!this.piEntries) return { entries: [], hasOlder: false };
    return await this.piEntries.read(piConversationId, options);
  }

  hasArchivedPiEntries(piConversationId: number, beforeId?: number): boolean {
    return this.piEntries?.hasArchived(piConversationId, beforeId) ?? false;
  }

  private async rollover(now: number): Promise<void> {
    try {
      await this.finishPendingSegment();
      if (this.sealed || this.journal.isDeleted()) return;
      const checkpoint = await this.checkpointSeq();
      if (this.sealed || this.journal.isDeleted()) return;
      const plan = this.residencyCeiling(checkpoint);
      if (!plan) return;
      const belowContext = plan.reason !== "checkpoint";
      const meta = this.journal.meta();
      const latest = this.journal.latestTerminalTurn();
      const effectiveCeiling =
        belowContext && latest?.ctx_start_seq != null
          ? Math.min(plan.ceiling, latest.ctx_start_seq - 1)
          : plan.ceiling;
      const noBoundaryKey = {
        epoch: meta.epoch,
        floor: meta.hot_min_seq,
        ceiling: effectiveCeiling,
        hadRowAfterCeiling: meta.next_seq - 1 > effectiveCeiling,
        latestTerminalTurnIdAtOrBelow:
          latest &&
          (latest.last_seq === null || latest.last_seq <= effectiveCeiling)
            ? latest.turn_id
            : null,
      };
      const memo = this.noBoundaryMemo;
      if (
        memo &&
        memo.epoch === noBoundaryKey.epoch &&
        memo.floor === noBoundaryKey.floor &&
        memo.ceiling === noBoundaryKey.ceiling &&
        memo.hadRowAfterCeiling === noBoundaryKey.hadRowAfterCeiling &&
        memo.latestTerminalTurnIdAtOrBelow ===
          noBoundaryKey.latestTerminalTurnIdAtOrBelow
      ) {
        return;
      }
      for (let pass = 0; pass < SEGMENTS_PER_PASS; pass += 1) {
        const cutSeq = this.resolveCut(plan.ceiling, belowContext);
        if (cutSeq === null) {
          if (pass === 0) {
            this.noBoundaryMemo = noBoundaryKey;
            this.log("info", "rollover_no_boundary", {
              ceiling: plan.ceiling,
              reason: plan.reason,
              hotRows: plan.hot.rows,
              hotBytes: plan.hot.bytes,
              hotTokens: plan.hot.tokens,
            });
          }
          return;
        }
        this.noBoundaryMemo = null;
        const committed = await this.cut(cutSeq, now);
        if (!committed || this.sealed || this.journal.isDeleted()) return;
        if (committed >= cutSeq) return;
      }
    } catch (error) {
      this.log("error", "conversation_rollover_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private residencyCeiling(checkpoint: number | undefined): {
    ceiling: number;
    reason: string;
    hot: { rows: number; bytes: number; tokens: number };
  } | null {
    const hot = this.journal.hotStats();
    const databaseBytes = this.journal.databaseSize();
    const copyBytes = databaseBytes > DB_PRESSURE_AGGRESSIVE_BYTES && this.storage ? piTableSnapshotBytes(this.storage) : 0;
    const dbBytes = databaseBytes - copyBytes;
    if (dbBytes > DB_PRESSURE_AGGRESSIVE_BYTES) {
      const tier =
        dbBytes > DB_PRESSURE_EMERGENCY_BYTES ? "emergency" : "aggressive";
      this.log("error", "conversation_storage_pressure", {
        tier,
        databaseBytes,
        piCopyBytes: copyBytes,
        hotRows: hot.rows,
        checkpoint: checkpoint ?? null,
      });
      const desired = this.journal.desiredCutSeq(
        tier === "emergency"
          ? DB_PRESSURE_EMERGENCY_ROWS
          : DB_PRESSURE_AGGRESSIVE_ROWS,
        0,
      );
      if (desired === null) return null;
      const ceiling =
        tier === "aggressive" && checkpoint !== undefined
          ? Math.min(desired, checkpoint)
          : desired;
      return { ceiling, reason: tier, hot };
    }
    const floor = this.journal.meta().hot_min_seq;
    const overBytes = hot.bytes > HOT_MAX_BYTES;
    let ceiling: number | null = null;
    let reason = "checkpoint";
    if (checkpoint !== undefined && checkpoint >= floor) ceiling = checkpoint;
    if (overBytes || (checkpoint === undefined && hot.tokens > RESIDENT_ROLLOVER_TOKENS)) {
      const windowCut = this.journal.seqBeforeContextTokens(
        RESIDENT_CONTEXT_TOKENS,
        CUT_SCAN_MAX_ROWS,
      );
      if (windowCut !== null && (ceiling === null || windowCut > ceiling)) {
        ceiling = windowCut;
        reason = overBytes ? "backstop" : "window";
        if (checkpoint !== undefined && windowCut > checkpoint) {
          this.log("error", "rollover_past_checkpoint", {
            checkpoint,
            ceiling: windowCut,
            hotBytes: hot.bytes,
            hotTokens: hot.tokens,
          });
        }
      }
    }
    if (ceiling === null || ceiling < floor) return null;
    return { ceiling, reason, hot };
  }

  private resolveCut(desired: number, belowContext: boolean): number | null {
    const latest = belowContext ? this.journal.latestTerminalTurn() : null;
    const ceiling =
      latest?.ctx_start_seq != null
        ? Math.min(desired, latest.ctx_start_seq - 1)
        : desired;
    const floor = this.journal.meta().hot_min_seq;
    if (ceiling < floor) return null;
    for (const candidate of this.journal.terminalTurnBoundariesAtOrBelow(
      ceiling,
      CUT_BOUNDARY_CANDIDATES,
    )) {
      if (candidate.last_seq < floor) return null;
      if (this.journal.isCutBoundary(candidate.last_seq)) {
        return candidate.last_seq;
      }
    }
    return null;
  }

  private async cut(cutSeq: number, now: number): Promise<number | null> {
    const meta = this.journal.meta();
    const prefix = await this.prefix();
    if (!this.bucket || !prefix) return null;
    if (this.sealed || this.journal.isDeleted()) return null;
    const firstSeq = meta.hot_min_seq;
    if (cutSeq < firstSeq) return null;
    const rows = this.journal.rowsForArchive(
      firstSeq,
      cutSeq,
      SEGMENT_MAX_ROWS,
    );
    if (rows.length === 0) return null;
    let bytes = 0;
    let lastSeq = rows[0]!.seq;
    let count = 0;
    for (const row of rows) {
      if (count > 0 && bytes + row.bytes > SEGMENT_MAX_BYTES) break;
      bytes += row.bytes;
      lastSeq = row.seq;
      count += 1;
    }
    while (lastSeq > firstSeq && !this.journal.isCutBoundary(lastSeq)) {
      lastSeq -= 1;
    }
    if (lastSeq < firstSeq || !this.journal.isCutBoundary(lastSeq)) return null;
    count = 0;
    bytes = 0;
    for (const row of rows) {
      if (row.seq > lastSeq) break;
      count += 1;
      bytes += row.bytes;
    }
    const key = `${prefix}/seg/${pad(firstSeq)}-${pad(lastSeq)}.jsonl.gz`;
    const header: SegmentHeader = {
      v: 1,
      conversationId: meta.conversation_id,
      ownerId: meta.owner_id,
      epoch: meta.epoch,
      firstSeq,
      lastSeq,
      rows: count,
      createdAt: now,
    };
    const claimed = this.journal.insertSegment({
      first_seq: firstSeq,
      last_seq: lastSeq,
      rows: count,
      bytes,
      r2_key: key,
      state: "uploading",
      created_at: now,
    });
    if (!claimed) return null;
    await this.upload(key, header, firstSeq, lastSeq);
    if (!this.journal.commitSegment(firstSeq, lastSeq, key)) return null;
    this.log("info", "conversation_segment_committed", {
      firstSeq,
      lastSeq,
      rows: count,
      bytes,
    });
    return lastSeq;
  }

  private async finishPendingSegment(): Promise<void> {
    const pending = this.journal.pendingSegment();
    if (!pending) return;
    const meta = this.journal.meta();
    await this.upload(
      pending.r2_key,
      {
        v: 1,
        conversationId: meta.conversation_id,
        ownerId: meta.owner_id,
        epoch: meta.epoch,
        firstSeq: pending.first_seq,
        lastSeq: pending.last_seq,
        rows: pending.rows,
        createdAt: pending.created_at,
      },
      pending.first_seq,
      pending.last_seq,
    );
    if (!this.journal.commitSegment(pending.first_seq, pending.last_seq, pending.r2_key)) return;
    this.log("info", "conversation_segment_recovered", {
      firstSeq: pending.first_seq,
      lastSeq: pending.last_seq,
    });
  }

  private async upload(
    key: string,
    header: SegmentHeader,
    firstSeq: number,
    lastSeq: number,
  ): Promise<void> {
    if (!this.bucket) throw new Error("No conversation archive bucket bound.");
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [
      encoder.encode(`${JSON.stringify(header)}\n`),
    ];
    let cursor = firstSeq;
    for (;;) {
      const batch = this.journal.rowsForArchive(
        cursor,
        lastSeq,
        ARCHIVE_READ_ROWS,
      );
      if (batch.length === 0) break;
      let text = "";
      for (const row of batch) text += `${JSON.stringify(row)}\n`;
      chunks.push(encoder.encode(text));
      cursor = batch[batch.length - 1]!.seq + 1;
      if (cursor > lastSeq) break;
    }
    const body = await gzip(chunks);
    await withTimeout(this.bucket.put(key, body), R2_TIMEOUT_MS);
  }

  /** Reads a committed segment as stored, for a scan. */
  async segmentRows(segment: SegmentRow): Promise<JournalRow[]> {
    return await this.readSegment(segment);
  }

  /** Writes a segment again under its own key with `rewrite` applied to its rows; its header stays as it was. */
  async rewriteSegment(segment: SegmentRow, rewrite: (row: JournalRow) => JournalRow): Promise<void> {
    if (!this.bucket) throw new Error("No conversation archive bucket bound.");
    const object = await withTimeout(this.bucket.get(segment.r2_key), R2_TIMEOUT_MS);
    if (!object) return;
    const text = await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
    const lines = text.split("\n").filter((line) => line.length > 0);
    const out = [lines[0] ?? ""];
    for (const line of lines.slice(1)) {
      try {
        out.push(JSON.stringify(rewrite(JSON.parse(line) as JournalRow)));
      } catch {
        out.push(line);
      }
    }
    const body = await gzip([new TextEncoder().encode(`${out.join("\n")}\n`)]);
    await withTimeout(this.bucket.put(segment.r2_key, body), R2_TIMEOUT_MS);
    this.segmentCache.delete(segment.r2_key);
  }

  /** Each archived pi entry object, rewritten without the entries `drop` names (given that object's entries in order). */
  async rewritePiEntries(drop: (entries: ArchivedPiEntry[]) => Promise<Set<number>>, discarding?: (entries: ArchivedPiEntry[]) => Promise<void>): Promise<number> {
    return this.writePi(async () => {
      if (this.sealed || this.journal.isDeleted() || !this.piEntries) return 0;
      const count = await this.piEntries.rewrite(drop, discarding);
      if (this.journal.purgePending()) await this.drainPurge();
      return count;
    });
  }
  async readRange(
    fromSeq: number,
    toSeq: number,
    limit: number,
  ): Promise<JournalRange> {
    const head = this.journal.head();
    const start = Math.max(0, fromSeq);
    const end = Math.min(toSeq, head.headSeq);
    if (end < start) return { records: [], complete: true };
    const maxRecords = Math.min(limit, BACKFILL_BATCH_RECORDS);
    const records: JournalRecord[] = [];
    let missingBelowSeq: number | undefined;
    let cursor = start;

    if (cursor < head.windowStartSeq) {
      const coldEnd = Math.min(end, head.windowStartSeq - 1);
      const segments = this.journal.segmentsCovering(
        cursor,
        coldEnd,
        MAX_SEGMENTS_PER_READ,
      );
      const lowestCovered = segments[0]?.first_seq;
      if (lowestCovered === undefined || lowestCovered > cursor) {
        missingBelowSeq = lowestCovered ?? head.windowStartSeq;
        cursor = missingBelowSeq;
      }
      for (const segment of segments) {
        if (records.length >= maxRecords) break;
        const rows = await this.readCachedSegment(segment);
        for (const row of rows) {
          if (row.seq < cursor || row.seq > coldEnd) continue;
          if (records.length >= maxRecords) break;
          records.push(this.journal.rowToRecord(row));
          cursor = row.seq + 1;
        }
      }
      if (
        cursor <= coldEnd ||
        (cursor <= end && cursor < this.journal.head().windowStartSeq)
      ) {
        return {
          records,
          complete: false,
          ...(missingBelowSeq !== undefined ? { missingBelowSeq } : {}),
        };
      }
    }

    if (records.length < maxRecords && cursor <= end) {
      const resident = this.journal.readResident(
        Math.max(cursor, head.windowStartSeq),
        end,
        maxRecords - records.length,
        BACKFILL_BATCH_BYTES,
      );
      records.push(...resident.records);
      return {
        records,
        complete: resident.complete,
        ...(missingBelowSeq !== undefined ? { missingBelowSeq } : {}),
      };
    }

    return {
      records,
      complete: cursor > end,
      ...(missingBelowSeq !== undefined ? { missingBelowSeq } : {}),
    };
  }

  async reindexArchivedSearch(): Promise<void> {
    if (!this.bucket || this.sealed || this.journal.isDeleted()) return;
    const running = this.reindexing;
    if (running) return await running;
    const work = this.track(
      (async () => {
        for (const segment of await this.journal.searchReindexPending()) {
          if (this.sealed || this.journal.isDeleted()) return;
          const rows = await this.readSegment(segment);
          await this.journal.reindexArchivedSegment(segment.first_seq, rows);
        }
      })().finally(() => {
        this.reindexing = null;
      }),
    );
    this.reindexing = work;
    await work;
  }

  private reindexing: Promise<void> | null = null;

  private async readCachedSegment(segment: SegmentRow): Promise<JournalRow[]> {
    const cached = this.segmentCache.get(segment.r2_key);
    if (cached) {
      this.segmentCache.delete(segment.r2_key);
      this.segmentCache.set(segment.r2_key, cached);
      return cached.rows;
    }
    const rows = await this.readSegment(segment);
    if (rows.length === 0 || segment.bytes > SEGMENT_CACHE_BYTES) return rows;
    this.segmentCache.set(segment.r2_key, { bytes: segment.bytes, rows });
    let total = 0;
    for (const entry of this.segmentCache.values()) total += entry.bytes;
    for (const [key, entry] of this.segmentCache) {
      if (this.segmentCache.size <= SEGMENT_CACHE_ENTRIES && total <= SEGMENT_CACHE_BYTES) break;
      this.segmentCache.delete(key);
      total -= entry.bytes;
    }
    return rows;
  }

  private async readSegment(segment: SegmentRow): Promise<JournalRow[]> {
    if (!this.bucket) return [];
    const object = await withTimeout(
      this.bucket.get(segment.r2_key),
      R2_TIMEOUT_MS,
    );
    if (!object) {
      this.log("error", "conversation_segment_missing", {
        r2Key: segment.r2_key,
        firstSeq: segment.first_seq,
      });
      return [];
    }
    const text = await new Response(
      object.body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    const rows: JournalRow[] = [];
    let first = true;
    for (const line of text.split("\n")) {
      if (!line) continue;
      if (first) {
        first = false;
        continue;
      }
      try {
        rows.push(JSON.parse(line) as JournalRow);
      } catch {
      }
    }
    return rows;
  }

  async drainPurge(): Promise<{ pending: number }> {
    if (!this.bucket) {
      for (;;) {
        const keys = this.journal.purgeBatch(PURGE_BATCH);
        if (keys.length === 0) break;
        this.journal.purgeDone(keys);
      }
      return { pending: this.journal.purgePending() };
    }
    let failures = 0;
    for (;;) {
      const keys = this.journal.purgeBatch(PURGE_BATCH);
      if (keys.length === 0) break;
      try {
        await withTimeout(this.bucket.delete(keys), R2_TIMEOUT_MS);
        this.journal.purgeDone(keys);
      } catch (error) {
        this.journal.purgeFailed(keys);
        this.log("error", "conversation_purge_delete_failed", {
          keys: keys.length,
          message: error instanceof Error ? error.message : String(error),
        });
        failures += 1;
        if (failures >= PURGE_MAX_FAILED_BATCHES) break;
      }
    }
    return { pending: this.journal.purgePending() };
  }
}

const gzip = async (chunks: Uint8Array[]): Promise<ArrayBuffer> => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return await new Response(
    source.pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
};
