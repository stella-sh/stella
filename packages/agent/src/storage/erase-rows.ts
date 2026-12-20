import type { Database } from "bun:sqlite";
import { applyImmutable } from "@earendil-works/chord/delta";
import { AssistantEntry, CompactionEntry, ResetEntry, ToolResultEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import { isStandingSummary, summaryWrittenAt, withoutSummary } from "@stella/contracts/erased-summary";
import { ErasedRuns, erasedReportText, isWrittenByAgent, namesErased, personText, withoutErasedQuotes, withoutQuotedLines, withoutQuotes, type ErasedMarks, type ErasedQuotesList } from "@stella/contracts/erased-quotes";
import { MEMORY_MERGE_THREAD_PREFIX, reportedThreadOf } from "@stella/contracts/memory-merge-traces";
import { erasedThreads, type ErasedHere } from "../stella/erased-threads.ts";
import { journalSeqOf } from "../stella/journal-sync.ts";
import { materialize, parse, reportTurnEntries, STELLA_AGENT_DOC, STELLA_AGENTS_DOC, type Revision } from "./agent-thread-scrub.ts";

/**
 * Takes erased agent threads out of a chat's stored file on a computer, which can be many gigabytes: what goes is found
 * first, reading only, while the chat stays open (`findErasedRows`), and then changed by id in short rounds while nothing
 * has the store open (`EraseJob.apply`). Runs in a process of its own (runtime/worker/erase-rows.ts).
 */
export type EraseScope = { erased: ErasedHere } | { threadPrefix: string } | QuotesScope;
/** What an erase in any chat of the account looked for, to find its quotes in this store too. `skew`: how far this computer's clock runs ahead of the cloud's. */
export type QuotesScope = {
  quotes: ErasedQuotesList;
  threadPrefix: string;
  threadIds: string[];
  skew: number;
  /** What the person said again since, and when: what was written from then on is no quote. */
  said?: unknown;
  /** How far the store was looked through before: only when something since then quotes is it all looked through again. */
  after?: LookedThrough;
};
/** When a look was, the newest record and change it saw, and the tasks it saw that had not ended: how one ended is written in its old row. */
export type LookedThrough = { at: number; id: number; seq: number; tasks: number[] };
/** When what is in a store was written, by the cloud's clock: each entry, how a task ended, and each change to a document by its number. */
type Written = { entry(id: number, record?: unknown): number; ended(id: number, at: unknown): number; change(seq: number): number };
/** Where nothing the person said again counts. */
const NO_TIMES: Written = { entry: () => 0, ended: () => 0, change: () => 0 };

/** `stale`: the chat went on in a way that changes what goes, so it has to be looked through again. */
export type EraseRound = "done" | "more" | "stale";

type EntryRow = { id: number; conversation_id: number; head: number | null; kind: string | null; stop: string | null; report: string | null; /** The change that brought it. */ seq?: number; /** When its message was written, by the cloud's clock; only read for a `QuotesScope`. */ at?: number | null };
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
  private readonly summariesLeft: number[];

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
  ) {
    this.summariesLeft = heads.filter(({ standIn }) => standIn).map(({ id }) => id);
  }

  /** For a `QuotesScope`: how far this looked. */
  looked?: LookedThrough;

  /** Messages to a helper that quote a report and stay, because nothing says who wrote them. */
  get unsigned(): number {
    return this.quoted.unsigned;
  }

  /** Helpers that quote a report, for a `QuotesScope` the main chat too: an engine's own session of theirs has it as well. */
  get helpers(): number[] {
    return this.quoted.helpers;
  }

  get rows(): number {
    const count = (rows: Rows) => rows.entries.length + rows.tasks.length + rows.submissions.length + rows.documents.length;
    return this.registries.length + this.heads.length + this.quoted.entries.length + this.quoted.records.length + count(this.loose) + this.whole.reduce((sum, rows) => sum + count(rows) + 1, 0);
  }

  /** Changes rows for about `budgetMs`. Run while nothing has the store open. */
  apply(db: Database, budgetMs: number): EraseRound {
    const started = performance.now();
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA secure_delete = ON");
    if (this.wentOn(db)) return "stale";
    this.through = maxId(db);
    const until = started + budgetMs;
    // A helper's summary goes by the quotes before it, so it goes before they do.
    const summaries = this.summariesLeft.splice(0);
    if (summaries.length > 0) {
      db.transaction(() => {
        for (const id of summaries) {
          const stored = recordOf(db, id);
          if (isStandingSummary(stored)) db.query("UPDATE entries SET record = ? WHERE id = ?").run(JSON.stringify(withoutSummary(stored)), id);
        }
      }).immediate();
    }
    // Then, while the reports are still there: a job that stops halfway reads from them again what to look for.
    while (this.quoted.entries.length > 0 && performance.now() < until) {
      db.transaction(() => {
        for (let id = this.quoted.entries.pop(); id !== undefined; id = this.quoted.entries.pop()) {
          const stored = recordOf(db, id);
          // The person's own were left out when it was found.
          this.quoted.marks.runs.at(this.quoted.written.entry(id, stored));
          const record = withoutQuotes(stored, this.quoted.marks, this.quoted.after.has(id), true);
          if (record) db.query("UPDATE entries SET record = ? WHERE id = ?").run(JSON.stringify(record), id);
          if (performance.now() >= until) return;
        }
      }).immediate();
    }
    while (this.quoted.entries.length === 0 && this.quoted.records.length > 0 && performance.now() < until) {
      db.transaction(() => {
        for (let at = this.quoted.records.pop(); at !== undefined; at = this.quoted.records.pop()) {
          if ("task" in at) {
            const kept = withoutQuotedTask(at.task, parse(db.query<{ record: string }, [number]>("SELECT record FROM tasks WHERE id = ?").get(at.task)?.record ?? ""), this.quoted.marks, this.quoted.written);
            if (kept !== undefined) db.query("UPDATE tasks SET record = ? WHERE id = ?").run(JSON.stringify(kept), at.task);
          } else {
            // As it is now: it may have been saved since the look. Its changes go, since they say it as well.
            const revisions = revisionsOf(db, at.document);
            const value = materialize(revisions);
            // Leaves the marks at the time of the first change that quotes.
            documentQuotes(revisions, quotesWhen(this.quoted.marks, this.quoted.written));
            if (value !== undefined) writeWhole(db, at.document, revisions[revisions.length - 1]!, withoutQuotedLines(value, this.quoted.marks) ?? value);
          }
          if (performance.now() >= until) return;
        }
      }).immediate();
    }
    if (this.quoted.entries.length + this.quoted.records.length > 0) {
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
      const record = recordOf(db, row.id);
      this.quoted.marks.runs.at(this.quoted.written.entry(row.id, record));
      if (isSummaryKind(row.kind) && this.covers(row.id, row.conversation_id, record)) return true;
      if (!this.dropped.has(row.id) && withoutQuotes(record, this.quoted.marks, false, this.quoted.byAgent(db, row))) return true;
    }
    return false;
  }

  private changeKept(db: Database): void {
    for (const id of this.registries) {
      const revisions = revisionsOf(db, id);
      const changed = withoutThreads((materialize(revisions) ?? {}) as Registry, this.goes);
      if (!changed) continue;
      const latest = revisions[revisions.length - 1]!;
      writeWhole(db, id, latest, changed.value);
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
  if ("quotes" in scope) return findQuotesOfElsewhere(db, scope);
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
  // Where each conversation first had a report in view; a helper, where it first had a quote of one.
  const inView = new Map<number, number>();
  for (const report of reports) {
    const conversation = conversationOf.get(report.id)!;
    if (reportedTarget(report, isTarget) && !inView.has(conversation)) inView.set(conversation, report.id);
  }
  // A summary written with one in view may repeat it, and so may every later one, which was built on it.
  const covers = (id: number, conversationId: number, record: unknown): boolean =>
    isStandingSummary(record) &&
    ("threadPrefix" in scope
      ? id > (firstReport.get(conversationId) ?? Infinity)
      : (roots.has(conversationId) || id > (inView.get(conversationId) ?? Infinity)) && (summaryWrittenAt(record) ?? 0) < scope.erased.here);

  const gone = reports.filter((report) => !dropped.has(conversationOf.get(report.id)!) && reportedTarget(report, isTarget));
  const firstGone = Math.min(Infinity, ...gone.map((report) => report.id));
  const quoted = findQuotes(
    db,
    marksOf(gone, { prefix, erased: isTarget }),
    firstGone,
    byId(firstGone),
    byConversation,
    (row) => !dropped.has(row.conversation_id) && !dropEntries.has(row.id),
    roots,
    inView,
    "erased" in scope ? scope.erased.here : Infinity,
  );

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

/**
 * Looks a store through for quotes of reports that another chat had, or that are gone from this one. Nothing here goes
 * whole. Entries are placed by when they were written: one can be added long after that, from the cloud or another computer.
 */
function findQuotesOfElsewhere(db: Database, { quotes, threadPrefix, threadIds, skew, said, after }: QuotesScope): EraseJob {
  const through = maxId(db);
  const erased = new Set(threadIds);
  const again = ErasedRuns.fromJSON(said);
  const marks: ErasedMarks = { runs: ErasedRuns.fromJSON(quotes.runs).withSaid(again), threads: { prefix: threadPrefix, erased: (id) => erased.has(id) }, places: new Map(quotes.places) };
  const byConversation = new Map<number, EntryRow[]>();
  const looked: LookedThrough = {
    at: Date.now(),
    id: through,
    seq: db.query<{ seq: number }, []>("SELECT next_seq AS seq FROM durable_metadata").get()?.seq ?? 0,
    tasks: db.query<{ id: number }, []>("SELECT id FROM tasks WHERE status <> 'terminal'").all().map(({ id }) => id),
  };
  const empty = (): Rows => ({ entries: [], tasks: [], submissions: [], documents: [] });
  const { written, note } = writtenTimes(skew, after ? after.at - skew : 0);
  if (after && !quotesAfter(db, marks, after, written, note)) {
    const quoted: Quoted = { marks, written, byAgent: () => undefined, unsigned: 0, helpers: [], records: [], entries: [], after: new Set(), results: 0, passages: 0 };
    return Object.assign(new EraseJob([], () => false, () => false, [], [], empty(), [], new Set(), through, quoted), { looked });
  }
  for (const row of rowsOf<EntryRow>(db, `${ENTRY_COLUMNS}, commit_seq AS seq, json_extract(record, '$.model[0].timestamp') AS at`, "entries", [threadPrefix])) {
    const rows = byConversation.get(row.conversation_id);
    // One without a time of its own, like a summary, was written after the one before it.
    row.at = row.at ? row.at - skew : (rows?.[rows.length - 1]?.at ?? 0);
    note(row.id, row.seq ?? 0, row.at);
    if (rows) rows.push(row);
    else byConversation.set(row.conversation_id, [row]);
  }
  const roots = new Set(db.query<{ id: number }, []>("SELECT id FROM conversations WHERE owner_conversation_id IS NULL AND owner_task_id IS NULL").all().map((row) => row.id));
  const inView = new Map<number, number>();
  const quoted = findQuotes(db, marks, quotes.from, BY_TIME, byConversation, () => true, roots, inView, Infinity, written, again);
  quoted.helpers = [...inView.keys()];
  // A summary written after a quote was in view may repeat it, and one can repeat what its own messages no longer say.
  const covers = (id: number, conversationId: number, record: unknown): boolean =>
    isStandingSummary(record) && (id > (inView.get(conversationId) ?? Infinity) || quoted.marks.runs.at(written.entry(id, record)).quotes(JSON.stringify(record)));
  const heads = [...byConversation].flatMap(([conversationId, rows]) =>
    rows.flatMap(({ id, kind, head }) => (head !== null && isSummaryKind(kind) && covers(id, conversationId, recordOf(db, id)) ? [{ id, head, standIn: true }] : [])),
  );
  return Object.assign(new EraseJob([], () => false, covers, [], heads, empty(), [], new Set(), through, quoted), { looked });
}

/** Told of entries in order, says when what is in their store was written. What has no time of its own was with the entry before it, or at `from`. */
const writtenTimes = (skew: number, from: number) => {
  const times: Array<{ id: number; seq: number; at: number }> = [];
  const last = (of: "id" | "seq", value: number): number => {
    let low = 0;
    for (let high = times.length; low < high; ) {
      const middle = (low + high) >> 1;
      if (times[middle]![of] <= value) low = middle + 1;
      else high = middle;
    }
    return times[low - 1]?.at ?? from;
  };
  const own = (record: unknown) => writtenAt((record as { model?: unknown[] } | undefined)?.model?.[0]);
  const written: Written = {
    entry: (id, record) => (own(record) ? own(record) - skew : last("id", id)),
    ended: (id, at) => (Number(at) ? Number(at) - skew : last("id", id)),
    change: (seq) => last("seq", seq),
  };
  const note = (id: number, seq: number, at: number) => {
    const before = times[times.length - 1];
    times.push({ id, seq: Math.max(seq, before?.seq ?? 0), at: Math.max(at, before?.at ?? from) });
  };
  return { written, note };
};

/** Whether anything written since an earlier look quotes, the person's own messages aside. */
function quotesAfter(db: Database, marks: ErasedMarks, after: LookedThrough, written: Written, note: (id: number, seq: number, at: number) => void): boolean {
  const { runs } = marks;
  for (const { id, seq, record } of rowsOf<{ id: number; seq: number; record: string }>(db, "id, commit_seq AS seq, record", "entries", [], after.id)) {
    const entry = parse(record) as { kind?: string; model?: unknown[] } | undefined;
    const at = written.entry(id, entry);
    note(id, seq, at);
    runs.at(at);
    if (entry?.kind === UserEntry.kind && !isWrittenByAgent(entry.model?.[0])) continue;
    if (runs.quotes(record) || namesErased(record, marks) || withoutErasedQuotes(entry?.model?.[0], marks, false) !== undefined) return true;
  }
  const one = db.query<{ id: number; record: string }, [number]>("SELECT id, record FROM tasks WHERE id = ?");
  const tasks = [...rowsOf<{ id: number; record: string }>(db, "id, record", "tasks", [], after.id), ...after.tasks.flatMap((id) => one.get(id) ?? [])];
  if (tasks.some(({ id, record }) => runs.at(-Infinity).quotes(record) && !isPersonsTask(parse(record)) && withoutQuotedTask(id, parse(record), marks, written) !== undefined)) return true;
  const changed = db.query<{ id: number }, [number]>("SELECT DISTINCT document_id AS id FROM document_revisions WHERE seq >= ?").all(after.seq);
  return changed.some(({ id }) => documentQuotes(revisionsOf(db, id), quotesWhen(marks, written)));
}

/** Whether a document's text quotes, by when the change that has it was made. */
const quotesWhen = (marks: ErasedMarks, written: Written) => (text: string, seq: number) => marks.runs.at(written.change(seq)).quotes(text);

/** What a task was started with counts from then, how it ended from when it did. */
const withoutQuotedTask = (id: number, record: unknown, marks: ErasedMarks, written: Written): unknown => {
  const { input, ...rest } = (record ?? {}) as { input?: unknown; endedAt?: unknown };
  marks.runs.at(written.entry(id));
  const started = withoutQuotedLines(input, marks);
  marks.runs.at(written.ended(id, rest.endedAt));
  const ended = withoutQuotedLines(rest, marks) as object | undefined;
  return started === undefined && ended === undefined ? undefined : { ...(record as object), ...(ended ?? rest), ...(input === undefined ? {} : { input: started ?? input }) };
};

/** Entries that stay and quote an erased report: a tool's result, or lines of a reply or of what an agent was sent. */
export type Quoted = { marks: ErasedMarks; /** What was written once the person said the same again is no quote. */ written: Written; /** Whether an agent wrote what stands as the user's; undefined where the text itself shows it. */ byAgent(db: Database, row: Pick<EntryRow, "id" | "kind" | "conversation_id">): boolean | undefined; /** Messages to a helper that quote one, left because nothing says who wrote them. */ unsigned: number; /** Helpers whose messages quote one, by store conversation id. */ helpers: number[]; /** Others that repeat one: what a helper was started with, or ended with. */ records: RecordAt[]; entries: number[]; /** Those that go without thinking that can't be read. */ after: Set<number>; results: number; passages: number };

type RecordAt = { task: number } | { document: number };

/** A document as one whole, in place of the changes it was made of. */
const writeWhole = (db: Database, id: number, { seq, version }: Pick<Revision, "seq" | "version">, value: unknown): void => {
  db.query("DELETE FROM document_revisions WHERE document_id = ?").run(id);
  db.query("INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'base', ?, ?)").run(id, seq, version, JSON.stringify(value));
};

/** Whether a document says it, now or at any time its stored changes still show: each change may hold only a piece of it. */
const documentQuotes = (revisions: readonly Revision[], quotes: (text: string, seq: number) => boolean): boolean => {
  let value: unknown;
  return revisions.some(({ kind, content, seq }) => {
    value = kind === "base" ? parse(content) : value === undefined ? undefined : applyImmutable(value, parse(content));
    return quotes(content, seq) || (kind !== "base" && quotes(JSON.stringify(value) ?? "", seq));
  });
};

const REPORTER_TASK = "stella.agent-reporter";
const REPORTER_REQUEST = "agent-msg:";
/** Who wrote what a helper was sent: the task that brought it there knows. Undefined when none is left to ask. */
const sentBy = (db: Database) => {
  const request = db.query<{ request: string | null }, [number, number]>(
    `SELECT request_id AS request FROM submissions WHERE conversation_id = ? AND json_extract(record, '$.entry') = ? AND request_id LIKE '${REPORTER_REQUEST}%'`,
  );
  const task = db.query<{ record: string }, [number]>(`SELECT record FROM tasks WHERE id = ? AND json_extract(record, '$.kind') = '${REPORTER_TASK}'`);
  return (conversationId: number, entry: number): "person" | "agent" | undefined => {
    const id = request.get(conversationId, entry)?.request;
    const input = id?.startsWith(REPORTER_REQUEST) ? parse(task.get(Number(id.slice(REPORTER_REQUEST.length)))?.record ?? "")?.input : undefined;
    return input && (isFromPerson(input) ? "person" : "agent");
  };
};
/** What the person wrote to helpers directly. */
const saidToHelpers = (db: Database): string[] =>
  db.query<{ record: string }, []>(`SELECT record FROM tasks WHERE kind = '${REPORTER_TASK}' AND json_extract(record, '$.input.fromUser') = 1`)
    .all()
    .map(({ record }) => parse(record)?.input)
    .filter(isFromPerson)
    .map((input) => String(input.message ?? ""));
type TaskRecord = { kind?: unknown; input?: Sent & { message?: unknown } };
const isPersonsTask = (task: TaskRecord | undefined): boolean => task?.kind === REPORTER_TASK && isFromPerson(task.input);
type Sent = { fromUser?: unknown; report?: unknown; note?: unknown; wake?: unknown };
/** Only a message: a report, a note or a wake-up on its way to a helper can be marked as the person's too. */
const isFromPerson = (input: Sent | undefined): boolean => input?.fromUser === true && !input.report && !input.note && !input.wake;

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
const unexcused = (runs: ErasedRuns, found: readonly { place: number; record: string }[], earlier: Iterable<{ place: number; record(): string }>, first: number, said: readonly string[] = [], again?: ErasedRuns): ErasedRuns => {
  const some = runs.within(found.map(({ record }) => record));
  // One from between two reports is no quote of the later one.
  for (const { place, record } of found) some.excuse(record, place);
  for (const text of said) some.excuse(text);
  for (const { place, record } of earlier) {
    if (some.size === 0) break;
    if (place < first) some.excuse(record(), place);
    else if (again) some.noteSaid(personText(parse(record())?.model?.[0]), place, again);
    else some.excuse(personText(parse(record())?.model?.[0]));
  }
  return some;
};

const writtenAt = (message: unknown): number => Number((message as { timestamp?: unknown } | undefined)?.timestamp) || 0;
const MAY_HOLD_SEALED_THINKING = /"(?:thinkingSignature|textSignature|thoughtSignature|redacted)":/u;

/** What says whether one thing came before another: their ids, or when they were written. A task has no such time. */
type Places = { of(row: EntryRow): number; task(id: number): number; tasksAfter: number };
const byId = (first: number): Places => ({ of: (row) => row.id, task: (id) => id, tasksAfter: first });
const BY_TIME: Places = { of: (row) => row.at ?? 0, task: () => Infinity, tasksAfter: 0 };

/**
 * Looks for quotes of the erased reports in what was written after the first of them, which is at `first` by `places`. A row at a time: a tool's result
 * can be megabytes. Only what it finds is then held against what the person wrote and what was there before. Replies
 * written with a report or a quote in view, up to `until`, lose the thinking that can't be read.
 */
const findQuotes = (
  db: Database,
  marks: ErasedMarks,
  first: number,
  places: Places,
  byConversation: ReadonlyMap<number, EntryRow[]>,
  stays: (row: EntryRow) => boolean,
  roots: ReadonlySet<number>,
  from: Map<number, number>,
  until: number,
  written: Written = NO_TIMES,
  /** Where the person's own words count from when they were written, what they said again elsewhere. */
  again?: ErasedRuns,
): Quoted => {
  const { runs } = marks;
  // The main chat's messages show it themselves. A helper's may not, so its person's, and those nobody can tell, stay.
  const senders = new Map<number, "person" | "agent" | undefined>();
  const byAgent: Quoted["byAgent"] = (at, { id, kind, conversation_id: conversation }) => {
    if (kind !== UserEntry.kind || roots.has(conversation)) return undefined;
    if (!senders.has(id)) senders.set(id, sentBy(at)(conversation, id));
    const sender = senders.get(id);
    return sender && sender === "agent";
  };
  let unsigned = 0;
  const read = db.query<{ record: string }, [number]>("SELECT record FROM entries WHERE id = ?");
  const found: Array<{ id: number; place: number; conversation: number; record: string }> = [];
  const sealed: EntryRow[] = [];
  const earlier: EntryRow[] = [];
  for (const rows of byConversation.values()) {
    for (const row of rows) {
      if (!stays(row)) continue;
      const before = places.of(row) < first;
      const fromAgent = before ? undefined : byAgent(db, row);
      const fromPerson = row.kind === UserEntry.kind && (roots.has(row.conversation_id) || fromAgent === false);
      if (before || fromPerson) earlier.push(row);
      if (before || (row.kind !== AssistantEntry.kind && row.kind !== ToolResultEntry.kind && row.kind !== UserEntry.kind)) continue;
      const { record } = read.get(row.id)!;
      runs.at(row.at ?? 0);
      const inLines = () => withoutErasedQuotes(parse(record)?.model?.[0], marks, false, fromAgent) !== undefined;
      if (row.kind === UserEntry.kind && !roots.has(row.conversation_id) && fromAgent === undefined && !isWrittenByAgent(parse(record)?.model?.[0]) && runs.quotes(record)) unsigned += 1;
      const quotes =
        row.kind === UserEntry.kind
          ? inLines()
          : runs.quotes(record) ||
            // A short line counts only as a line of the reply, which the stored JSON doesn't show.
            (row.kind === ToolResultEntry.kind ? namesErased(record, marks) : inLines());
      if (quotes) found.push({ id: row.id, place: places.of(row), conversation: row.conversation_id, record });
      if (row.kind === AssistantEntry.kind && MAY_HOLD_SEALED_THINKING.test(record)) sealed.push(row);
    }
  }
  const records: Array<{ at: RecordAt; place: number; record: string }> = [];
  const said: string[] = [];
  for (const { id, record } of rowsOf<{ id: number; record: string }>(db, "id, record", "tasks", [], places.tasksAfter)) {
    if (!runs.at(-Infinity).quotes(record)) continue;
    const task = parse(record) as TaskRecord;
    if (!isPersonsTask(task)) records.push({ at: { task: id }, place: places.task(id), record });
    else said.push(String(task.input?.message ?? ""));
  }
  if (first < Infinity) {
    for (const { id } of db.query<{ id: number }, []>("SELECT id FROM documents").all()) {
      const revisions = revisionsOf(db, id);
      // A document can be older than the report it repeats.
      if (documentQuotes(revisions, quotesWhen(marks, written))) records.push({ at: { document: id }, place: Infinity, record: JSON.stringify([materialize(revisions), ...revisions.map(({ content }) => parse(content))]) });
    }
  }
  if (found.length + records.length > 0) {
    marks.runs = unexcused(runs, [...found, ...records], earlier.map((row) => ({ place: places.of(row), record: () => read.get(row.id)!.record })), first, said, again);
  }
  const isLeft = ({ at, record }: (typeof records)[number]) =>
    "task" in at ? withoutQuotedTask(at.task, parse(record), marks, written) !== undefined : documentQuotes(revisionsOf(db, at.document), quotesWhen(marks, written));
  const quoted: Quoted = { marks, written, byAgent, unsigned, helpers: [], records: records.filter(isLeft).map(({ at }) => at), entries: [], after: new Set(), results: 0, passages: 0 };
  for (const { id, conversation, record } of found) {
    const message = parse(record)?.model?.[0];
    marks.runs.at(written.entry(id, parse(record)));
    const without = withoutErasedQuotes(message, marks, false, message?.role === "user" ? byAgent(db, { id, kind: UserEntry.kind, conversation_id: conversation }) : undefined);
    if (!without) continue;
    quoted.entries.push(id);
    from.set(conversation, Math.min(id, from.get(conversation) ?? Infinity));
    if (message.role === "toolResult") quoted.results += 1;
    else quoted.passages += without.taken.length;
  }
  quoted.helpers = [...from.keys()].filter((conversation) => !roots.has(conversation));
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
  const found = held.flatMap(({ id, messages }) => (id > first && messages.some((message) => withoutErasedQuotes(message, marks)) ? [{ place: id, record: JSON.stringify(messages) }] : []));
  if (found.length > 0) {
    const page = db.query<{ id: number; record: string }, [number, number, number]>(
      `SELECT id, record FROM entries WHERE conversation_id = ? AND id > ? AND (id < ? OR json_extract(record, '$.kind') = '${UserEntry.kind}') ORDER BY id LIMIT ${HELD_PAGE_ROWS}`,
    );
    marks.runs = unexcused(marks.runs, found, (function* () {
      for (let last = 0; ; ) {
        const rows = page.all(conversationId, last, first);
        for (const { id, record } of rows) yield { place: id, record: () => record };
        if (rows.length < HELD_PAGE_ROWS) return;
        last = rows[rows.length - 1]!.id;
      }
    })(), first, saidToHelpers(db));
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