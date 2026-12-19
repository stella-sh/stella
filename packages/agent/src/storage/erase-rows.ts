import type { Database } from "bun:sqlite";
import { AssistantEntry, CompactionEntry, ResetEntry, ToolResultEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { isStandingSummary, summaryWrittenAt, withoutSummary } from "@stella/contracts/erased-summary";
import { ErasedRuns, erasedReportText, namesErased, personText, withoutErasedQuotes, withoutQuotes, type ErasedMarks } from "@stella/contracts/erased-quotes";
import { MEMORY_MERGE_THREAD_PREFIX, reportedThreadOf } from "@stella/contracts/memory-merge-traces";
import { erasedThreads, type ErasedHere } from "../stella/erased-threads.ts";
import { journalSeqOf } from "../stella/journal-sync.ts";
import { materialize, parse, reportTurnEntries, STELLA_AGENT_DOC, STELLA_AGENTS_DOC, type Revision } from "./agent-thread-scrub.ts";

/**
 * Takes erased agent threads out of a chat's stored file on a computer, which can be many gigabytes: what goes is found
 * first, reading only, while the chat stays open (`findErasedRows`), and then changed by id in short rounds while nothing
 * has the store open (`EraseJob.apply`). Runs in a process of its own (runtime/worker/erase-rows.ts).
 */
export type EraseScope = { erased: ErasedHere } | { threadPrefix: string };

/** `stale`: the chat went on in a way that changes what goes, so it has to be looked through again. */
export type EraseRound = "done" | "more" | "stale";

type EntryRow = { id: number; conversation_id: number; head: number | null; kind: string | null; stop: string | null; report: string | null };
type Rows = { entries: number[]; tasks: number[]; submissions: number[]; documents: number[] };
type HeadChange = { id: number; head: number; standIn: boolean };

const PAGE_ROWS = 500;
/** Whole records, which can be long. */
const HELD_PAGE_ROWS = 50;
/** Keeps entries that may quote a report out of the context until this store is clean, and goes with the last step of that. */
export const ERASED_HELD_BACK_ENTRY = "stella.erased-held-back";

const isSummaryKind = (kind: string | null) => kind === CompactionEntry.kind || kind === ResetEntry.kind;

const ENTRY_COLUMNS = `id, conversation_id, head, json_extract(record, '$.kind') AS kind, json_extract(record, '$.model[0].stopReason') AS stop,
  CASE WHEN instr(record, ?) > 0 AND json_extract(record, '$.kind') = '${UserEntry.kind}' THEN record END AS report`;

/** Page by page, so a long look never keeps the chat's own log from being written back. */
function* rowsOf<T extends { id: number }>(db: Database, columns: string, table: string, params: string[] = [], after = 0): Generator<T> {
  const page = db.query<T, (string | number)[]>(`SELECT ${columns} FROM ${table} WHERE id > ? ORDER BY id LIMIT ${PAGE_ROWS}`);
  for (let last = after; ; ) {
    const rows = page.all(...params, last);
    yield* rows;
    if (rows.length < PAGE_ROWS) return;
    last = rows[rows.length - 1]!.id;
  }
}

const maxId = (db: Database): number => db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM record_ids").get()?.id ?? 0;

const reportOf = (row: EntryRow) => ({ ...(parse(row.report!) as Pick<EntryRecord, "kind" | "model" | "data">), id: row.id as EntryRecord["id"] });

const revisionsOf = (db: Database, documentId: number): Revision[] =>
  db
    .query<Revision, [number]>("SELECT document_id, seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq")
    .all(documentId);

type Registry = {
  agents?: Record<string, { conversationId?: unknown }>;
  calls?: Record<string, { threadId?: unknown; reporter?: unknown }>;
};

/** An agents registry without those threads, and the tasks that reported them; undefined when it names none. */
const withoutThreads = (registry: Registry, goes: (threadId: string, conversationId?: unknown) => boolean) => {
  const agents = Object.entries(registry.agents ?? {});
  const calls = Object.entries(registry.calls ?? {});
  const goneAgents = agents.filter(([threadId, agent]) => goes(threadId, agent?.conversationId));
  const goneCalls = calls.filter(([, call]) => typeof call?.threadId === "string" && goes(call.threadId));
  if (goneAgents.length + goneCalls.length === 0) return undefined;
  return {
    threads: goneAgents.map(([threadId]) => threadId),
    reporters: goneCalls.flatMap(([, call]) => (typeof call.reporter === "number" ? [call.reporter] : [])),
    value: {
      ...registry,
      agents: Object.fromEntries(agents.filter((agent) => !goneAgents.includes(agent))),
      ...(registry.calls ? { calls: Object.fromEntries(calls.filter((call) => !goneCalls.includes(call))) } : {}),
    },
  };
};

export class EraseJob {
  constructor(
    readonly threads: readonly string[],
    private readonly goes: (threadId: string, conversationId?: unknown) => boolean,
    private readonly covers: (id: number, conversationId: number, record: unknown) => boolean,
    private readonly registries: number[],
    private readonly heads: HeadChange[],
    /** Out of conversations that stay: goes in one piece, with the registries and heads that named it. */
    private readonly loose: Rows,
    /** Whole conversations, children first. Each loses its agent document last, so a job that stops halfway finds it again. */
    private readonly whole: Array<Rows & { id: number }>,
    private readonly dropped: ReadonlySet<number>,
    private through: number,
    /** What stays and quotes a report; its marks are held here and nowhere else. */
    readonly quoted: Quoted,
  ) {}

  get rows(): number {
    const count = (rows: Rows) => rows.entries.length + rows.tasks.length + rows.submissions.length + rows.documents.length;
    return this.registries.length + this.heads.length + this.quoted.entries.length + count(this.loose) + this.whole.reduce((sum, rows) => sum + count(rows) + 1, 0);
  }

  /** Changes rows for about `budgetMs`. Run while nothing has the store open. */
  apply(db: Database, budgetMs: number): EraseRound {
    const started = performance.now();
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA secure_delete = ON");
    if (this.wentOn(db)) return "stale";
    this.through = maxId(db);
    const until = started + budgetMs;
    // First, while the reports are still there: a job that stops halfway reads from them again what to look for.
    while (this.quoted.entries.length > 0 && performance.now() < until) {
      db.transaction(() => {
        for (let id = this.quoted.entries.pop(); id !== undefined; id = this.quoted.entries.pop()) {
          const record = withoutQuotes(recordOf(db, id), this.quoted.marks, this.quoted.after.has(id));
          if (record) db.query("UPDATE entries SET record = ? WHERE id = ?").run(JSON.stringify(record), id);
          if (performance.now() >= until) return;
        }
      }).immediate();
    }
    if (this.quoted.entries.length > 0) {
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      return "more";
    }
    if (this.registries.length + this.heads.length + Object.values(this.loose).flat().length > 0) {
      db.transaction(() => {
        this.changeKept(db);
        this.remove(db, this.loose, Infinity);
      }).immediate();
      this.registries.length = this.heads.length = 0;
    }
    while (this.whole.length > 0 && performance.now() < until) {
      const next = this.whole[0]!;
      const emptied = db.transaction(() => {
        if (!this.remove(db, next, until)) return false;
        db.query("DELETE FROM conversations WHERE id = ?").run(next.id);
        db.query("DELETE FROM record_ids WHERE id = ?").run(next.id);
        return true;
      }).immediate();
      if (emptied) this.whole.shift();
    }
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    return this.whole.length > 0 ? "more" : "done";
  }

  /** Whether something written since the look is part of it, or starts at something that goes. */
  private wentOn(db: Database): boolean {
    for (const row of rowsOf<EntryRow>(db, ENTRY_COLUMNS, "entries", [MEMORY_MERGE_THREAD_PREFIX], this.through)) {
      if (row.head !== null && this.dropped.has(row.head)) return true;
      if (row.report && reportTurnEntries([{ id: row.id, kind: row.kind!, record: row.report }], this.goes).size > 0) return true;
      if (isSummaryKind(row.kind) && this.covers(row.id, row.conversation_id, recordOf(db, row.id))) return true;
      if (!this.dropped.has(row.id) && withoutQuotes(recordOf(db, row.id), this.quoted.marks)) return true;
    }
    return false;
  }

  private changeKept(db: Database): void {
    for (const id of this.registries) {
      const revisions = revisionsOf(db, id);
      const changed = withoutThreads((materialize(revisions) ?? {}) as Registry, this.goes);
      if (!changed) continue;
      const latest = revisions[revisions.length - 1]!;
      db.query("DELETE FROM document_revisions WHERE document_id = ?").run(id);
      db.query("INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'base', ?, ?)").run(
        id,
        latest.seq,
        latest.version,
        JSON.stringify(changed.value),
      );
    }
    for (const { id, head, standIn } of this.heads) {
      const stored = recordOf(db, id);
      if (!stored) continue;
      db.query("UPDATE entries SET head = ?, record = ? WHERE id = ?").run(head, JSON.stringify({ ...(standIn ? withoutSummary(stored) : stored), head }), id);
    }
  }

  /** Takes rows off the lists as it removes them; false when time ran out first. */
  private remove(db: Database, rows: Rows, until: number): boolean {
    const revisions = db.query("DELETE FROM document_revisions WHERE document_id = ?");
    const ids = db.query("DELETE FROM record_ids WHERE id = ?");
    for (const table of ["entries", "submissions", "tasks", "documents"] as const) {
      const row = db.query(`DELETE FROM ${table} WHERE id = ?`);
      for (let id = rows[table].pop(); id !== undefined; id = rows[table].pop()) {
        if (table === "documents") revisions.run(id);
        row.run(id);
        ids.run(id);
        if (performance.now() >= until) return false;
      }
    }
    return true;
  }
}

const recordOf = (db: Database, id: number): Record<string, unknown> | undefined =>
  parse(db.query<{ record: string }, [number]>("SELECT record FROM entries WHERE id = ?").get(id)?.record ?? "");

/** Looks a store through for what `scope` takes out. Changes nothing. */
export function findErasedRows(db: Database, scope: EraseScope): EraseJob {
  const through = maxId(db);
  const prefix = "threadPrefix" in scope ? scope.threadPrefix : MEMORY_MERGE_THREAD_PREFIX;
  const conversations = db
    .query<{ id: number; owner_conversation_id: number | null; owner_task_id: number | null }, []>(
      "SELECT id, owner_conversation_id, owner_task_id FROM conversations",
    )
    .all();
  const byConversation = new Map<number, EntryRow[]>();
  const reports: ReturnType<typeof reportOf>[] = [];
  const conversationOf = new Map<number, number>();
  for (const row of rowsOf<EntryRow>(db, ENTRY_COLUMNS, "entries", [prefix])) {
    if (row.report) {
      reports.push(reportOf(row));
      conversationOf.set(row.id, row.conversation_id);
    }
    const rows = byConversation.get(row.conversation_id);
    if (rows) rows.push(row);
    else byConversation.set(row.conversation_id, [row]);
  }
  const isTarget =
    "threadPrefix" in scope
      ? (threadId: string) => threadId.startsWith(prefix) && threadId.length > prefix.length
      : erasedThreads(reports, scope.erased);

  const threads = new Set<string>();
  const agentDocuments = new Set<number>();
  const documents = [...rowsOf<{ id: number; kind: string; scope_kind: string; owner_id: number | null }>(db, "id, kind, scope_kind, owner_id", "documents")];
  const conversationDocuments = (kind: string) => documents.filter((row) => row.kind === kind && row.scope_kind === "conversation");
  const dropped = new Set<number>();
  const order: number[] = [];
  const visit = (id: number) => {
    if (dropped.has(id)) return;
    dropped.add(id);
    for (const child of conversations) if (child.owner_conversation_id === id) visit(child.id);
    order.push(id);
  };
  for (const doc of conversationDocuments(STELLA_AGENT_DOC)) {
    const threadId = (materialize(revisionsOf(db, doc.id)) as { threadId?: unknown } | undefined)?.threadId;
    if (typeof threadId !== "string" || !isTarget(threadId)) continue;
    threads.add(threadId);
    agentDocuments.add(doc.id);
    visit(doc.owner_id!);
  }
  const goes = (threadId: string, conversationId?: unknown) =>
    isTarget(threadId) || (typeof conversationId === "number" && dropped.has(conversationId));

  const dropTasks = new Set<number>();
  for (const { id, owner_task_id } of conversations) if (dropped.has(id) && owner_task_id !== null) dropTasks.add(owner_task_id);
  const registries: number[] = [];
  for (const doc of conversationDocuments(STELLA_AGENTS_DOC)) {
    if (dropped.has(doc.owner_id!)) continue;
    const changed = withoutThreads((materialize(revisionsOf(db, doc.id)) ?? {}) as Registry, goes);
    if (!changed) continue;
    registries.push(doc.id);
    for (const threadId of changed.threads) threads.add(threadId);
    for (const id of changed.reporters) dropTasks.add(id);
  }

  const dropEntries = new Set<number>();
  const firstReport = new Map<number, number>();
  for (const report of reports) {
    const threadId = reportedTarget(report, isTarget);
    if (!threadId) continue;
    threads.add(threadId);
  }
  const roots = new Set(conversations.filter((row) => row.owner_conversation_id === null && row.owner_task_id === null).map((row) => row.id));
  for (const [conversationId, rows] of byConversation) {
    if (dropped.has(conversationId)) continue;
    for (const { id, kind } of rows) {
      if (kind !== ERASED_HELD_BACK_ENTRY) continue;
      const { epoch } = (recordOf(db, id)?.data ?? {}) as { epoch?: number };
      if (!("erased" in scope) || !(Number(epoch) > scope.erased.epoch)) dropEntries.add(id);
    }
    const mine = rows.filter((row) => row.report && reportedTarget(reportOf(row), isTarget));
    if (mine.length === 0) continue;
    firstReport.set(conversationId, mine[0]!.id);
    const light = rows.map(({ id, kind, stop, report }) => ({
      id,
      kind: kind ?? "",
      record: report ?? (kind === AssistantEntry.kind ? JSON.stringify({ model: [{ stopReason: stop }] }) : "{}"),
    }));
    for (const id of reportTurnEntries(light, isTarget)) dropEntries.add(id);
  }
  // A summary written with a report in view may repeat it, and so may every later one, which was built on it.
  const covers = (id: number, conversationId: number, record: unknown): boolean =>
    isStandingSummary(record) &&
    ("threadPrefix" in scope
      ? id > (firstReport.get(conversationId) ?? Infinity)
      : roots.has(conversationId) && (summaryWrittenAt(record) ?? 0) < scope.erased.here);

  const heads: HeadChange[] = [];
  for (const [conversationId, rows] of byConversation) {
    if (dropped.has(conversationId)) continue;
    for (const row of rows) {
      if (row.head === null || dropEntries.has(row.id)) continue;
      const moved = dropEntries.has(row.head);
      const standIn = isSummaryKind(row.kind) && covers(row.id, conversationId, recordOf(db, row.id));
      if (!moved && !standIn) continue;
      const head = moved ? (rows.find((candidate) => candidate.id >= row.head! && !dropEntries.has(candidate.id))?.id ?? row.id) : row.head;
      heads.push({ id: row.id, head, standIn });
    }
  }

  const quoted = findQuotes(
    db,
    reports.filter((report) => !dropped.has(conversationOf.get(report.id)!) && reportedTarget(report, isTarget)),
    { prefix, erased: isTarget },
    byConversation,
    (row) => !dropped.has(row.conversation_id) && !dropEntries.has(row.id),
    roots,
    reports.reduce((from, report) => {
      const conversation = conversationOf.get(report.id)!;
      return reportedTarget(report, isTarget) && !from.has(conversation) ? from.set(conversation, report.id) : from;
    }, new Map<number, number>()),
    "erased" in scope ? scope.erased.here : Infinity,
  );

  const loose: Rows = { entries: [...dropEntries], tasks: [], submissions: [], documents: [] };
  const whole = new Map(order.map((id) => [id, { id, entries: (byConversation.get(id) ?? []).map((row) => row.id), tasks: [], submissions: [], documents: [] } as Rows & { id: number }]));
  const taskConversation = new Map<number, number>();
  for (const task of rowsOf<{ id: number; conversation_id: number; thread: string | null; result: number | null; assistant: number | null }>(
    db,
    "id, conversation_id, CASE WHEN kind = 'stella.agent-reporter' THEN json_extract(record, '$.input.threadId') END AS thread, json_extract(record, '$.state.outcome.result.entryId') AS result, json_extract(record, '$.input.assistant') AS assistant",
    "tasks",
  )) {
    const home = whole.get(task.conversation_id);
    if (home) {
      home.tasks.push(task.id);
      taskConversation.set(task.id, task.conversation_id);
      continue;
    }
    const reported = typeof task.thread === "string" && isTarget(task.thread);
    if (reported) threads.add(task.thread!);
    if (!reported && !dropTasks.has(task.id) && !dropEntries.has(task.result!) && !dropEntries.has(task.assistant!)) continue;
    dropTasks.add(task.id);
    loose.tasks.push(task.id);
  }
  for (const row of rowsOf<{ id: number; conversation_id: number; entry: number | null }>(
    db,
    "id, conversation_id, json_extract(record, '$.entry') AS entry",
    "submissions",
  )) {
    const home = whole.get(row.conversation_id) ?? (dropEntries.has(row.entry!) ? loose : undefined);
    home?.submissions.push(row.id);
  }
  for (const doc of documents) {
    const owner = doc.owner_id!;
    const home =
      doc.scope_kind === "conversation"
        ? whole.get(owner)
        : doc.scope_kind === "task"
          ? (whole.get(taskConversation.get(owner) ?? Number.NaN) ?? (dropTasks.has(owner) ? loose : undefined))
          : undefined;
    // Rows are taken from the end of a list, so an agent's own document goes first in it.
    if (agentDocuments.has(doc.id)) home?.documents.unshift(doc.id);
    else home?.documents.push(doc.id);
  }
  return new EraseJob([...threads].sort(), goes, covers, registries, heads, loose, [...whole.values()], dropEntries, through, quoted);
}

/** Entries that stay and quote an erased report: a tool's result, or lines of a reply. */
export type Quoted = { marks: ErasedMarks; entries: number[]; /** Those that go without thinking that can't be read. */ after: Set<number>; results: number; passages: number };

const marksOf = (reports: readonly ReturnType<typeof reportOf>[], threads: ErasedMarks["threads"]): ErasedMarks => {
  const runs = new ErasedRuns();
  const places = new Map<string, number>();
  for (const report of reports) {
    const message = report.model?.[0] as { timestamp?: unknown } | undefined;
    runs.add(erasedReportText(message), report.id);
    const seq = journalSeqOf(report);
    if (seq !== undefined && typeof message?.timestamp === "number") places.set(new Date(message.timestamp).toISOString(), seq);
  }
  return { runs, threads, places };
};

/** What of `runs` the records in `found` have, less what the person wrote and what was there before the report at `first`. */
const unexcused = (runs: ErasedRuns, found: readonly { id: number; record: string }[], earlier: Iterable<{ id: number; record(): string }>, first: number): ErasedRuns => {
  const some = runs.within(found.map(({ record }) => record));
  // One from between two reports is no quote of the later one.
  for (const { id, record } of found) some.excuse(record, id);
  for (const { id, record } of earlier) {
    if (some.size === 0) break;
    if (id < first) some.excuse(record(), id);
    else some.excuse(personText(parse(record())?.model?.[0]));
  }
  return some;
};

const writtenAt = (message: unknown): number => Number((message as { timestamp?: unknown } | undefined)?.timestamp) || 0;
const MAY_HOLD_SEALED_THINKING = /"(?:thinkingSignature|textSignature|thoughtSignature|redacted)":/u;

/**
 * Looks for quotes of the erased reports in what was written after the first of them. A row at a time: a tool's result
 * can be megabytes. Only what it finds is then held against what the person wrote and what was there before. Replies
 * written with a report or a quote in view, up to `until`, lose the thinking that can't be read.
 */
const findQuotes = (
  db: Database,
  reports: readonly ReturnType<typeof reportOf>[],
  threads: ErasedMarks["threads"],
  byConversation: ReadonlyMap<number, EntryRow[]>,
  stays: (row: EntryRow) => boolean,
  roots: ReadonlySet<number>,
  from: Map<number, number>,
  until: number,
): Quoted => {
  const marks = marksOf(reports, threads);
  const { runs } = marks;
  const first = Math.min(Infinity, ...reports.map((report) => report.id));
  const read = db.query<{ record: string }, [number]>("SELECT record FROM entries WHERE id = ?");
  const found: Array<{ id: number; conversation: number; record: string }> = [];
  const sealed: EntryRow[] = [];
  const earlier: EntryRow[] = [];
  for (const rows of byConversation.values()) {
    for (const row of rows) {
      if (!stays(row)) continue;
      if (row.id < first || (row.kind === UserEntry.kind && roots.has(row.conversation_id))) earlier.push(row);
      if (row.id < first || (row.kind !== AssistantEntry.kind && row.kind !== ToolResultEntry.kind)) continue;
      const { record } = read.get(row.id)!;
      const quotes =
        runs.quotes(record) ||
        // A short line counts only as a line of the reply, which the stored JSON doesn't show.
        (row.kind === ToolResultEntry.kind ? namesErased(record, marks) : withoutErasedQuotes(parse(record)?.model?.[0], marks) !== undefined);
      if (quotes) found.push({ id: row.id, conversation: row.conversation_id, record });
      if (row.kind === AssistantEntry.kind && MAY_HOLD_SEALED_THINKING.test(record)) sealed.push(row);
    }
  }
  if (found.length > 0) {
    marks.runs = unexcused(runs, found, earlier.map(({ id }) => ({ id, record: () => read.get(id)!.record })), first);
  }
  const quoted: Quoted = { marks, entries: [], after: new Set(), results: 0, passages: 0 };
  for (const { id, conversation, record } of found) {
    const message = parse(record)?.model?.[0];
    const without = withoutErasedQuotes(message, marks);
    if (!without) continue;
    quoted.entries.push(id);
    from.set(conversation, Math.min(id, from.get(conversation) ?? Infinity));
    if (message.role === "toolResult") quoted.results += 1;
    else quoted.passages += without.taken.length;
  }
  const changed = new Set(quoted.entries);
  for (const { id, conversation_id: conversation } of sealed) {
    if (id <= (from.get(conversation) ?? Infinity) || changed.has(id)) continue;
    const message = parse(read.get(id)!.record)?.model?.[0];
    if (writtenAt(message) > until || !withoutErasedQuotes(message, marks, true)) continue;
    quoted.entries.push(id);
    quoted.after.add(id);
  }
  return quoted;
};

/** What the model reads of an entry. */
export type HeldEntry = { id: number; messages: readonly unknown[] };

/**
 * The entries of `held` (what the model would read of one conversation) that quote its erased reports, as they go on
 * without. The store stays as it is.
 */
export function withoutHeldQuotes(db: Database, conversationId: number, erased: Pick<ErasedHere, "at" | "skew"> & { here?: number }, held: readonly HeldEntry[]): HeldEntry[] {
  const all = db
    .query<{ id: number; report: string }, [number, string]>(
      `SELECT id, record AS report FROM entries WHERE conversation_id = ? AND instr(record, ?) > 0 AND json_extract(record, '$.kind') = '${UserEntry.kind}' ORDER BY id`,
    )
    .all(conversationId, MEMORY_MERGE_THREAD_PREFIX)
    .map((row) => reportOf(row as EntryRow));
  const isErased = erasedThreads(all, erased);
  const reports = all.filter((report) => reportedTarget(report, isErased));
  if (reports.length === 0) return [];
  const marks = marksOf(reports, { prefix: MEMORY_MERGE_THREAD_PREFIX, erased: isErased });
  const first = Math.min(...reports.map((report) => report.id));
  const after = ({ id }: HeldEntry, message: unknown) => id > first && writtenAt(message) <= (erased.here ?? Infinity);
  const found = held.flatMap(({ id, messages }) => (id > first && messages.some((message) => withoutErasedQuotes(message, marks)) ? [{ id, record: JSON.stringify(messages) }] : []));
  if (found.length > 0) {
    const page = db.query<{ id: number; record: string }, [number, number, number]>(
      `SELECT id, record FROM entries WHERE conversation_id = ? AND id > ? AND (id < ? OR json_extract(record, '$.kind') = '${UserEntry.kind}') ORDER BY id LIMIT ${HELD_PAGE_ROWS}`,
    );
    marks.runs = unexcused(marks.runs, found, (function* () {
      for (let last = 0; ; ) {
        const rows = page.all(conversationId, last, first);
        for (const { id, record } of rows) yield { id, record: () => record };
        if (rows.length < HELD_PAGE_ROWS) return;
        last = rows[rows.length - 1]!.id;
      }
    })(), first);
  }
  return held.flatMap((entry) => {
    let changed = false;
    const messages = entry.messages.map((message) => {
      const without = entry.id > first ? withoutErasedQuotes(message, marks, after(entry, message)) : undefined;
      changed ||= without !== undefined;
      return without ? without.message : message;
    });
    return changed ? [{ id: entry.id, messages }] : [];
  });
}

const reportedTarget = (report: ReturnType<typeof reportOf>, isTarget: (threadId: string) => boolean): string | undefined => {
  const threadId = reportedThreadOf(report.model?.[0]);
  return threadId && isTarget(threadId) ? threadId : undefined;
};