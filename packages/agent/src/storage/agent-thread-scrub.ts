import { applyImmutable } from "@earendil-works/chord/delta";
import { AssistantEntry, CompactionEntry, ResetEntry, SystemEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { isStandingSummary, withoutSummary } from "@stella/contracts/erased-summary";
import { withoutQuotes, type ErasedMarks } from "@stella/contracts/erased-quotes";
import { reportedThreadOf } from "@stella/contracts/memory-merge-traces";

/**
 * Removes every trace of the agent threads `isTarget` names from one pi-durable store (a chat's store on a computer, or
 * the pi store of a conversation in the cloud), with plain SQL, while nothing has the store open:
 * - each such agent's own conversations (the agent and anything it started) with all their entries, tasks, submissions
 *   and documents;
 * - in the conversation that started it: its anchor and reporter tasks, its place in the agents registry, and each
 *   report it delivered. A report that a turn of its own answered goes with that whole turn (Stella's reply to it and
 *   the tasks that made it); a report that came in beside other input or into a running turn goes alone.
 * Only Stella's replies (assistant and tool-result entries) go with a turn: every other entry stays, so a context stays
 * well formed.
 */

type Row = { id: number };
type ConversationRow = { id: number; owner_conversation_id: number | null; owner_task_id: number | null };
type EntryRow = { id: number; conversation_id: number; kind: string; head: number | null; record: string };
type Revision = { document_id: number; seq: number; kind: "base" | "delta"; version: number; content: string };

export type AgentThreadScrub = {
  threads: string[];
  conversations: number;
  entries: number;
  tasks: number;
  submissions: number;
  documents: number;
  /** Context summaries that covered a report, replaced by a notice. */
  summaries: number;
  /** Conversations of the store whose entries changed, by store conversation id. */
  touched: number[];
};

const REPLY_ENTRY_KINDS = new Set([AssistantEntry.kind, ToolResultEntry.kind]);
const USER = UserEntry.kind;
const SYSTEM = SystemEntry.kind;
const STELLA_AGENT_DOC = "stella.agent";
const STELLA_AGENTS_DOC = "stella.agents";

const parse = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(", ");

const materialize = (revisions: readonly Revision[]): unknown => {
  let start = -1;
  for (let index = revisions.length - 1; index >= 0; index -= 1) {
    if (revisions[index]!.kind === "base") {
      start = index;
      break;
    }
  }
  if (start < 0) return undefined;
  let value = parse(revisions[start]!.content);
  for (const revision of revisions.slice(start + 1)) value = applyImmutable(value, parse(revision.content));
  return value;
};

const revisionsOf = async (db: SqliteExecutor, documentId: number): Promise<Revision[]> =>
  await db.all<Revision>(
    "SELECT document_id, seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq",
    documentId,
  );

const reportThreadOfEntry = (entry: Pick<EntryRow, "kind" | "record">): string | undefined => {
  if (entry.kind !== USER) return undefined;
  const record = parse(entry.record);
  return reportedThreadOf(record?.model?.[0]);
};

const endsTurn = (entry: Pick<EntryRow, "kind" | "record"> | undefined): boolean => {
  if (!entry) return true;
  if (entry.kind === CompactionEntry.kind || entry.kind === ResetEntry.kind) return true;
  if (entry.kind !== AssistantEntry.kind) return false;
  const stop = parse(entry.record)?.model?.[0]?.stopReason;
  return stop !== "toolUse";
};

/**
 * Of a conversation's entries in order, the ids that go with the reports of target threads: a report alone when it came in
 * beside other input or into a running turn, else the report turn's inputs and Stella's replies to them.
 */
export const reportTurnEntries = (
  entries: readonly Pick<EntryRow, "id" | "kind" | "record">[],
  isTarget: (threadId: string) => boolean,
): Set<number> => {
  const drop = new Set<number>();
  const isReport = (entry: Pick<EntryRow, "kind" | "record">) => {
    const threadId = reportThreadOfEntry(entry);
    return threadId !== undefined && isTarget(threadId);
  };
  const handled = new Set<number>();
  for (let at = 0; at < entries.length; at += 1) {
    const report = entries[at]!;
    if (handled.has(report.id) || !isReport(report)) continue;
    let first = at;
    while (first > 0 && (entries[first - 1]!.kind === USER || entries[first - 1]!.kind === SYSTEM)) first -= 1;
    let last = at;
    while (last + 1 < entries.length && (entries[last + 1]!.kind === USER || entries[last + 1]!.kind === SYSTEM)) last += 1;
    const inputs = entries.slice(first, last + 1).filter((entry) => entry.kind === USER);
    const before = entries.slice(0, first).reverse().find((entry) => entry.kind !== SYSTEM);
    const ownTurn = inputs.every(isReport) && endsTurn(before);
    for (const input of inputs) if (isReport(input)) handled.add(input.id);
    if (!ownTurn) {
      drop.add(report.id);
      continue;
    }
    for (const input of inputs) drop.add(input.id);
    for (let next = last + 1; next < entries.length && entries[next]!.kind !== USER; next += 1) {
      if (REPLY_ENTRY_KINDS.has(entries[next]!.kind)) drop.add(entries[next]!.id);
    }
  }
  return drop;
};

export async function scrubAgentThreads(
  db: SqliteDatabase,
  isTarget: (threadId: string) => boolean,
  chunks?: { prefix: string; read(stored: string): string },
  /** For a host that can write a removed summary again: replaces the ones written after a report by a notice. */
  { dropSummaries = false }: { dropSummaries?: boolean } = {},
): Promise<AgentThreadScrub> {
  // Durable Object SQL allows 100 parameters; the task query binds each ID twice.
  const batch = chunks ? 50 : 400;
  const inChunks = async (ids: readonly number[], run: (chunk: number[]) => Promise<void>) => {
    for (let index = 0; index < ids.length; index += batch) await run(ids.slice(index, index + batch));
  };
  return await db.transaction(async (tx) => {
    const result: AgentThreadScrub = { threads: [], conversations: 0, entries: 0, tasks: 0, submissions: 0, documents: 0, summaries: 0, touched: [] };
    const conversations = await tx.all<ConversationRow>("SELECT id, owner_conversation_id, owner_task_id FROM conversations");
    const childrenOf = new Map<number, number[]>();
    for (const row of conversations) {
      if (row.owner_conversation_id === null) continue;
      childrenOf.set(row.owner_conversation_id, [...(childrenOf.get(row.owner_conversation_id) ?? []), row.id]);
    }
    const byId = new Map(conversations.map((row) => [row.id, row]));

    const agentRoots = new Map<number, string>();
    for (const doc of await tx.all<{ id: number; owner_id: number }>(
      "SELECT id, owner_id FROM documents WHERE kind = ? AND scope_kind = 'conversation'",
      STELLA_AGENT_DOC,
    )) {
      const value = materialize(await revisionsOf(tx, doc.id)) as { threadId?: unknown } | undefined;
      if (typeof value?.threadId === "string" && isTarget(value.threadId)) agentRoots.set(doc.owner_id, value.threadId);
    }
    const threads = new Set(agentRoots.values());

    const dropConversations = new Set<number>();
    const visit = (id: number) => {
      if (dropConversations.has(id)) return;
      dropConversations.add(id);
      for (const child of childrenOf.get(id) ?? []) visit(child);
    };
    for (const id of agentRoots.keys()) visit(id);

    const dropTasks = new Set<number>();
    const dropEntries = new Set<number>();
    const dropSubmissions = new Set<number>();
    const touched = new Set<number>();
    for (const id of agentRoots.keys()) {
      const anchor = byId.get(id)?.owner_task_id;
      if (anchor !== null && anchor !== undefined) dropTasks.add(anchor);
    }

    for (const doc of await tx.all<{ id: number; owner_id: number }>(
      "SELECT id, owner_id FROM documents WHERE kind = ? AND scope_kind = 'conversation'",
      STELLA_AGENTS_DOC,
    )) {
      if (dropConversations.has(doc.owner_id)) continue;
      const revisions = await revisionsOf(tx, doc.id);
      const value = materialize(revisions) as
        | { agents?: Record<string, { conversationId?: unknown }>; calls?: Record<string, { threadId?: unknown; reporter?: unknown }> }
        | undefined;
      if (!value || typeof value !== "object") continue;
      let changed = false;
      const agents = { ...value.agents };
      for (const [threadId, agent] of Object.entries(agents)) {
        if (!isTarget(threadId) && !(typeof agent?.conversationId === "number" && dropConversations.has(agent.conversationId))) continue;
        threads.add(threadId);
        delete agents[threadId];
        changed = true;
      }
      const calls = { ...value.calls };
      for (const [key, call] of Object.entries(calls)) {
        if (typeof call?.threadId !== "string" || !isTarget(call.threadId)) continue;
        if (typeof call.reporter === "number") dropTasks.add(call.reporter);
        delete calls[key];
        changed = true;
      }
      if (!changed) continue;
      const latest = revisions[revisions.length - 1]!;
      await tx.run("DELETE FROM document_revisions WHERE document_id = ?", doc.id);
      await tx.run(
        "INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, ?, ?, ?)",
        doc.id,
        latest.seq,
        "base",
        latest.version,
        JSON.stringify({ ...value, agents, ...(value.calls ? { calls } : {}) }),
      );
    }

    for (const task of await tx.all<{ id: number; record: string }>(
      "SELECT id, record FROM tasks WHERE kind = 'stella.agent-reporter'",
    )) {
      const threadId = parse(task.record)?.input?.threadId;
      if (typeof threadId === "string" && isTarget(threadId)) {
        threads.add(threadId);
        dropTasks.add(task.id);
      }
    }

    // SQL sees only the chunk marker. Select those candidates as stored text and
    // inspect one at a time, without expanding all large records in the store.
    const spilled = "substr(record, 1, ?) = ?";
    const marker = chunks ? [chunks.prefix.length, chunks.prefix] : [];
    const reportsByConversation = new Map<number, number[]>();
    for (const entry of await tx.all<{ id: number; conversation_id: number; stored: string }>(
      `SELECT id, conversation_id, record AS stored FROM entries
       WHERE (json_extract(record, '$.kind') = ? AND record LIKE '%[Agent %') ${chunks ? `OR ${spilled}` : ""} ORDER BY id`,
      USER,
      ...marker,
    )) {
      if (dropConversations.has(entry.conversation_id)) continue;
      const record = parse(chunks ? chunks.read(entry.stored) : entry.stored);
      const threadId = record?.kind === USER ? reportedThreadOf(record?.model?.[0]) : undefined;
      if (!threadId || !isTarget(threadId)) continue;
      threads.add(threadId);
      reportsByConversation.set(entry.conversation_id, [...(reportsByConversation.get(entry.conversation_id) ?? []), entry.id]);
    }

    for (const conversationId of reportsByConversation.keys()) {
      touched.add(conversationId);
      const rows = await tx.all<Omit<EntryRow, "record"> & { stored: string }>(
        "SELECT id, conversation_id, json_extract(record, '$.kind') AS kind, head, record AS stored FROM entries WHERE conversation_id = ? ORDER BY id",
        conversationId,
      );
      const entries = rows.map(({ stored, ...row }) => ({
        ...row,
        kind: row.kind ?? (chunks && parse(chunks.read(stored))?.kind),
        get record(): string { return chunks ? chunks.read(stored) : stored; },
      }));
      const index = new Map(entries.map((entry, position) => [entry.id, position]));
      for (const id of reportTurnEntries(entries, isTarget)) dropEntries.add(id);
      const firstReport = Math.min(...reportsByConversation.get(conversationId)!);
      for (const entry of entries) {
        if (entry.head === null || dropEntries.has(entry.id)) continue;
        const moved = dropEntries.has(entry.head);
        // A summary written after a report may repeat it, and so may every later one, which was built on it.
        const covers = dropSummaries && entry.id > firstReport && (entry.kind === CompactionEntry.kind || entry.kind === ResetEntry.kind);
        if (!moved && !covers) continue;
        const stored = parse(entry.record);
        const stale = covers && isStandingSummary(stored);
        if (!moved && !stale) continue;
        const survivor = moved ? entries.slice(index.get(entry.head)!).find((candidate) => !dropEntries.has(candidate.id)) : undefined;
        const head = moved ? (survivor?.id ?? entry.id) : entry.head;
        const record = stale ? withoutSummary(stored) : stored;
        if (record && typeof record === "object") record.head = head;
        if (stale) result.summaries += 1;
        await tx.run("UPDATE entries SET head = ?, record = ? WHERE id = ?", head, JSON.stringify(record ?? {}), entry.id);
      }
    }

    const dropped = [...dropEntries];
    if (dropped.length > 0) {
      if (chunks) {
        for (const row of await tx.all<{ id: number; stored: string }>(`SELECT id, record AS stored FROM tasks WHERE ${spilled}`, ...marker)) {
          const task = parse(chunks.read(row.stored));
          if (dropEntries.has(task?.state?.outcome?.result?.entryId) || dropEntries.has(task?.input?.assistant)) dropTasks.add(row.id);
        }
        for (const row of await tx.all<{ id: number; stored: string }>(`SELECT id, record AS stored FROM submissions WHERE ${spilled}`, ...marker)) {
          if (dropEntries.has(parse(chunks.read(row.stored))?.entry)) dropSubmissions.add(row.id);
        }
      }
      await inChunks(dropped, async (chunk) => {
        for (const row of await tx.all<Row>(
          `SELECT id FROM tasks WHERE json_extract(record, '$.state.outcome.result.entryId') IN (${placeholders(chunk)})
              OR json_extract(record, '$.input.assistant') IN (${placeholders(chunk)})`,
          ...chunk,
          ...chunk,
        )) dropTasks.add(row.id);
        for (const row of await tx.all<Row>(
          `SELECT id FROM submissions WHERE json_extract(record, '$.entry') IN (${placeholders(chunk)})`,
          ...chunk,
        )) dropSubmissions.add(row.id);
      });
    }

    const conversationIds = [...dropConversations];
    await inChunks(conversationIds, async (chunk) => {
      for (const row of await tx.all<Row>(`SELECT id FROM tasks WHERE conversation_id IN (${placeholders(chunk)})`, ...chunk)) dropTasks.add(row.id);
      for (const row of await tx.all<Row>(`SELECT id FROM submissions WHERE conversation_id IN (${placeholders(chunk)})`, ...chunk)) dropSubmissions.add(row.id);
      for (const row of await tx.all<Row>(`SELECT id FROM entries WHERE conversation_id IN (${placeholders(chunk)})`, ...chunk)) dropEntries.add(row.id);
    });

    const dropDocuments = new Set<number>();
    await inChunks(conversationIds, async (chunk) => {
      for (const row of await tx.all<Row>(
        `SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (${placeholders(chunk)})`,
        ...chunk,
      )) dropDocuments.add(row.id);
    });
    await inChunks([...dropTasks], async (chunk) => {
      for (const row of await tx.all<Row>(
        `SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id IN (${placeholders(chunk)})`,
        ...chunk,
      )) dropDocuments.add(row.id);
    });

    const remove = async (table: string, ids: ReadonlySet<number>) => {
      await inChunks([...ids], async (chunk) => {
        await tx.run(`DELETE FROM ${table} WHERE id IN (${placeholders(chunk)})`, ...(chunk as SqliteValue[]));
        await tx.run(`DELETE FROM record_ids WHERE id IN (${placeholders(chunk)})`, ...(chunk as SqliteValue[]));
      });
    };
    await inChunks([...dropDocuments], async (chunk) => {
      await tx.run(`DELETE FROM document_revisions WHERE document_id IN (${placeholders(chunk)})`, ...chunk);
    });
    await remove("documents", dropDocuments);
    await remove("entries", dropEntries);
    await remove("tasks", dropTasks);
    await remove("submissions", dropSubmissions);
    await remove("conversations", dropConversations);

    result.threads = [...threads].sort();
    result.conversations = dropConversations.size;
    result.entries = dropEntries.size;
    result.tasks = dropTasks.size;
    result.submissions = dropSubmissions.size;
    result.documents = dropDocuments.size;
    result.touched = [...touched, ...dropConversations].sort((a, b) => a - b);
    return result;
  });
}

export const scrubFound = (scrub: AgentThreadScrub): boolean =>
  scrub.conversations + scrub.entries + scrub.tasks + scrub.submissions + scrub.documents > 0;

/** The entries that are reports of the given threads. */
export async function reportEntries(db: SqliteDatabase, isTarget: (threadId: string) => boolean, threadPrefix: string, chunks: { prefix: string; read(stored: string): string }): Promise<number[]> {
  return await db.transaction(async (tx) => {
    const rows = await tx.all<{ id: number; stored: string }>("SELECT id, record AS stored FROM entries WHERE instr(record, ?) > 0 OR substr(record, 1, ?) = ?", threadPrefix, chunks.prefix.length, chunks.prefix);
    return rows.flatMap(({ id, stored }) => {
      const record = parse(stored.startsWith(chunks.prefix) ? chunks.read(stored) : stored);
      const threadId = record?.kind === USER ? reportedThreadOf(record.model?.[0]) : undefined;
      return threadId && isTarget(threadId) ? [id] : [];
    });
  });
}

/** Takes the quotes of erased reports out of the entries that stay. Run while nothing has the store open; running it again does nothing. */
export async function changeQuotes(db: SqliteDatabase, marks: ErasedMarks, chunks: { prefix: string; read(stored: string): string }, firstReport = Infinity): Promise<number> {
  if (marks.runs.size === 0 && marks.places.size === 0) return 0;
  return await db.transaction(async (tx) => {
    let changed = 0;
    let after = 0;
    for (;;) {
      const rows = await tx.all<{ id: number; stored: string }>("SELECT id, record AS stored FROM entries WHERE id > ? ORDER BY id LIMIT 20", after);
      for (const { id, stored } of rows) {
        const record = withoutQuotes(parse(stored.startsWith(chunks.prefix) ? chunks.read(stored) : stored), marks, id > firstReport);
        if (!record) continue;
        await tx.run("UPDATE entries SET record = ? WHERE id = ?", JSON.stringify(record), id);
        changed += 1;
      }
      if (rows.length < 20) return changed;
      after = rows[rows.length - 1]!.id;
    }
  });
}

/**
 * Replaces the chat's own context summaries that `covers` names (they may repeat something erased, or be built on one
 * that does). Run while nothing has the store open; running it again does nothing.
 */
export async function dropErasedSummaries(
  db: SqliteDatabase,
  covers: (record: unknown) => boolean,
  chunks?: { prefix: string; read(stored: string): string },
): Promise<number> {
  return await db.transaction(async (tx) => {
    let dropped = 0;
    for (const entry of await tx.all<{ id: number; stored: string }>(
      `SELECT id, record AS stored FROM entries
       WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_conversation_id IS NULL AND owner_task_id IS NULL)
         AND (json_extract(record, '$.kind') IN (?, ?) ${chunks ? "OR substr(record, 1, ?) = ?" : ""}) ORDER BY id`,
      CompactionEntry.kind,
      ResetEntry.kind,
      ...(chunks ? [chunks.prefix.length, chunks.prefix] : []),
    )) {
      const record = parse(chunks ? chunks.read(entry.stored) : entry.stored);
      if (!covers(record)) continue;
      await tx.run("UPDATE entries SET record = ? WHERE id = ?", JSON.stringify(withoutSummary(record)), entry.id);
      dropped += 1;
    }
    return dropped;
  });
}
