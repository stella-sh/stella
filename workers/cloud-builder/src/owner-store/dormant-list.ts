import { isSlackConversationId } from "../slack/conversation-id.js";
import type { AgentThreadLink, AgentThreadViews } from "@stella/contracts/backend/agent-threads";
import { isPlacementThreadId, placementRemoteThreadAgentId } from "@stella/contracts/placement-thread-id";
import type { DormantPosition, DormantRank } from "../dormant-index.js";
import { archiveRead } from "./archive-read.js";
import { dormantDirectory } from "./dormant-threads.js";
import { RpcError } from "./errors.js";
import type { OwnerViewContext, SqlValue } from "./registry.js";
import { CARD_COLUMNS, directoryOnly, INLINE, preview, type ThreadCard } from "./thread-card.js";

// The legacy keyed list has no 'short page' representation. Reserve 2 MiB
// for outcomes, in addition to bounded card fields, the two rank windows and
// encoding scratch. An exact page has a keyset cursor, never a preview.
const OUTCOMES = 2 * 1024 * 1024;
const HOT_CACHE = 48 * 1024;
const COST = "(coalesce(length(CAST(result_json AS BLOB)),0)+coalesce(length(CAST(error_message AS BLOB)),0))";
// Do not hand JS all the large hot results only to discard them for a list.
// The preview path uses just the first 240 characters plus waiting state;
// directory-only callers need wakers, never the final report or error text.
const compactOutcome = (directory: boolean) => `
  CASE WHEN result_json IS NULL THEN NULL
    WHEN json_valid(result_json) THEN json_object(
      'waitingFor',json_extract(result_json,'$.waitingFor'),
      ${directory ? "'wakers',json_extract(result_json,'$.wakers')" :
        "'finalText',CASE WHEN json_type(result_json,'$.finalText')='text' THEN substr(json_extract(result_json,'$.finalText'),1,240) END"})
    ELSE substr(result_json,1,240) END AS result_json,
  ${directory ? "NULL" : "substr(error_message,1,240)"} AS error_message`;
const orders = [
  ["c", "conversation_id"],
  ["o", "origin_conversation_id"],
] as const;
type Page = AgentThreadViews["agentThreads.forConversation"]["args"];
type Order = (typeof orders)[number];
type Directory = ReturnType<typeof dormantDirectory>;
type HotRank = Pick<DormantRank, "rank" | "thread" | "bytes" | "parent">;
type Rank = HotRank & { source?: { key: string; ref: DormantRank } };
const retry = () => new RpcError("UNAVAILABLE", "The thread directory changed. Retry in a moment.");
const compare = (a: Rank, b: Rank) => b.rank - a.rank || (a.thread < b.thread ? 1 : a.thread > b.thread ? -1 : 0);
const merge = (a: Rank[], b: Rank[], limit: number) =>
  [...new Map([...a, ...b].map((r) => [r.thread, r])).values()].sort(compare).slice(0, limit);

// If the whole window is hot and small keep Live's existing incremental
// updates. Never decide this by materializing SELECT * or by the first order.
const needsPage = (ctx: OwnerViewContext, args: Page, limit: number, links = false) => {
  if (args.before || args.fullResults) return true;
  const directory = dormantDirectory(ctx);
  let bytes = 0;
  for (const [prefix, column] of orders) {
    const key = `${prefix}:${args.conversationId}`;
    const possible = directory?.shelf(key);
    if (!possible && links) continue;
    const window = ctx.db.one<{ n: number; oldest: number | null; bytes: number }>(
      `SELECT count(*) n,min(updated_at) oldest,coalesce(sum(bytes),0) bytes FROM
       (SELECT updated_at,${links ? "0" : COST} bytes FROM agent_threads WHERE ${column}=?
        ORDER BY updated_at DESC, thread_id DESC LIMIT ?)`,
      args.conversationId,
      limit,
    )!;
    if (possible && (window.n < limit || window.oldest! <= directory!.maxRank)) return true;
    bytes += window.bytes;
  }
  // Live can cache up to 256 incremental windows per owner. Keep large
  // report bodies out of that cache even when the window is wholly hot.
  return bytes > HOT_CACHE;
};

const asleep = async (directory: Directory, key: string, limit: number, before?: Page["before"]) => {
  const rows: Rank[] = [];
  if (!directory) return rows;
  const shelf = directory.shelf(key);
  if (!shelf) return rows;
  let cursor: DormantPosition | null = before ? { rank: before.updatedAt, thread: before.threadId, seq: 0 } : null;
  do {
    directory.budget.call();
    const page: DormantRank[] = await shelf.dormantRanks(directory.id, key, directory.through, cursor);
    directory.budget.page(page.length);
    for (const ref of page) {
      if (!directory.visible(ref)) continue;
      rows.push({ ...ref, source: { key, ref } });
      if (rows.length === limit) return rows;
    }
    if (page.length < 64) break;
    cursor = page.at(-1)!;
  } while (true);
  return rows;
};
const order = async (
  ctx: OwnerViewContext,
  directory: Directory,
  [prefix, column]: Order,
  args: Page,
  limit: number,
  links = false,
) => {
  const { before } = args;
  const hot = ctx.db.all<HotRank>(
    `SELECT thread_id thread,updated_at rank,parent_thread_id parent,${links ? "0" : COST} bytes
       FROM agent_threads WHERE ${column}=? ${before ? "AND (updated_at,thread_id)<(?,?)" : ""}
       ORDER BY updated_at DESC,thread_id DESC LIMIT ?`,
    args.conversationId,
    ...(before ? [before.updatedAt, before.threadId] : []),
    limit,
  );
  if (!directory || (hot.length === limit && hot.at(-1)!.rank > directory.maxRank)) return hot;
  return merge(await asleep(directory, `${prefix}:${args.conversationId}`, limit, before), hot, limit);
};
const top = async (ctx: OwnerViewContext, directory: Directory, args: Page, limit: number, links = false) =>
  merge(
    await order(ctx, directory, orders[0], args, limit, links),
    await order(ctx, directory, orders[1], args, limit, links),
    limit,
  );

// Never hold even one full cold pack on the gate for a directory read. Read
// only selected cards, in small batches, and only exact outcomes that fit.
const cards = async (
  ctx: OwnerViewContext,
  directory: Directory,
  rows: Rank[],
  threshold: number,
  directoryOnlyMode = false,
  conversation?: string,
) => {
  const grouped = new Map<string, number[]>();
  for (const { source } of rows) {
    if (!source) continue;
    const group = grouped.get(source.key) ?? [];
    group.push(source.ref.seq);
    grouped.set(source.key, group);
  }
  const cold = new Map<number, ThreadCard>();
  for (const [key, ids] of grouped) {
    const shelf = directory?.shelf(key);
    if (!directory || !shelf) throw retry();
    for (let i = 0; i < ids.length; i += 16) {
      directory.budget.call();
      const result = await shelf.dormantCards(directory.id, key, ids.slice(i, i + 16));
      for (const item of result) cold.set(item.seq, JSON.parse(item.card) as ThreadCard);
    }
  }
  const output: { row: ThreadCard; deferred: boolean }[] = [];
  for (const { source, bytes, thread, rank } of rows) {
    const row = source
      ? cold.get(source.ref.seq)
      : ctx.db.one<ThreadCard>(
          `SELECT ${CARD_COLUMNS},${directoryOnlyMode || bytes > threshold ? compactOutcome(directoryOnlyMode) : "result_json,error_message"},CASE WHEN status='running' THEN idle_json END idle_json
         FROM agent_threads WHERE thread_id=? AND updated_at=? AND ${COST}=?`,
          thread,
          rank,
          bytes,
        );
    if (!row || row.thread_id !== thread || row.updated_at !== rank) throw retry();
    if (conversation && row.conversation_id !== conversation && row.origin_conversation_id !== conversation) continue;
    const deferred = bytes > threshold;
    if (directoryOnlyMode) directoryOnly(row);
    else if (deferred) {
      if (!source || bytes <= INLINE) preview(row);
    } else if (source && bytes > INLINE) {
      const shelf = directory?.shelf(`t:${thread}`);
      if (!directory || !shelf) throw retry();
      directory.budget.call();
      Object.assign(row, await shelf.dormantOutcome(directory.id, source.ref));
    }
    output.push({ row, deferred });
  }
  directory?.check();
  return output;
};

export const listLinks = (ctx: OwnerViewContext, args: Page, limit: number): Promise<AgentThreadLink[]> | undefined => {
  if (!needsPage(ctx, args, limit, true)) return;
  return archiveRead(ctx.db, async () => {
    const directory = dormantDirectory(ctx);
    const rows = await top(ctx, directory, args, limit, true);
    directory?.check();
    return rows.map(({ thread, parent }) => ({
      threadId: thread,
      ...(parent !== null ? { parentThreadId: parent } : {}),
    }));
  });
};

export const listPage = (ctx: OwnerViewContext, args: Page, limit: number) => {
  if (!needsPage(ctx, args, limit + 1)) return;
  return archiveRead(ctx.db, async () => {
    const directory = dormantDirectory(ctx);
    const ranked = await top(ctx, directory, args, limit + 1);
    const rows = ranked.slice(0, limit);
    let threshold = Infinity,
      remaining = OUTCOMES;
    if (args.fullResults || args.before) {
      for (const [i, row] of rows.entries()) {
        if (i && row.bytes > remaining) {
          rows.length = i;
          break;
        }
        remaining -= row.bytes;
      }
    } else {
      // Preserve ordinary reports first. Treat equal-sized reports alike so
      // reordering a tie cannot silently change which report is complete.
      for (const size of rows.map((r) => r.bytes).sort((a, b) => a - b)) {
        if (size > remaining) {
          threshold = size - 1;
          break;
        }
        remaining -= size;
      }
    }
    const hasMore = ranked.length > rows.length,
      last = rows.at(-1);
    return {
      cards: await cards(ctx, directory, rows, threshold),
      hasMore,
      ...((args.fullResults || args.before) && hasMore && last
        ? { next: { updatedAt: last.rank, threadId: last.thread } }
        : {}),
    };
  });
};

const byId = async (ctx: OwnerViewContext, directory: Directory, thread: string): Promise<Rank | undefined> => {
  const hot = ctx.db.one<HotRank>(
    `SELECT thread_id thread, updated_at rank, parent_thread_id parent, ${COST} bytes FROM agent_threads WHERE thread_id=?`,
    thread,
  );
  return hot ?? (await asleep(directory, `t:${thread}`, 1))[0];
};
export const getCard = (
  ctx: OwnerViewContext,
  args: { threadId: string; conversationId: string },
  resolved: string | null,
) => {
  const thread = resolved ?? args.threadId;
  const hot = ctx.db.one<{ bytes: number }>(`SELECT ${COST} bytes FROM agent_threads WHERE thread_id=?`, thread);
  if (hot ? hot.bytes <= HOT_CACHE : !dormantDirectory(ctx)?.shelf(`t:${thread}`)) return;
  return archiveRead(ctx.db, async () => {
    const directory = dormantDirectory(ctx);
    const found = await byId(ctx, directory, thread);
    const row = (await cards(ctx, directory, found ? [found] : [], Infinity, false, args.conversationId))[0]?.row;
    if (!row) return null;
    if (isPlacementThreadId(args.threadId)) {
      if (!row.executor_device_id || placementRemoteThreadAgentId(row.thread_id) !== args.threadId) return null;
    } else if (row.thread_id !== args.threadId) return null;
    return row;
  });
};

// A wait always spells its key this way, so a report without it need not be parsed at all.
const directoryOutcome = `
  CASE WHEN instr(result_json,'"waitingFor"')>0 AND json_valid(result_json) THEN json_object(
    'waitingFor',json_extract(result_json,'$.waitingFor'),
    'wakers',json_extract(result_json,'$.wakers')) END AS result_json,
  NULL AS error_message`;

// Nothing sleeps: a fixed handful of statements, however many threads are named or at work. Every end of a turn on a
// computer asks for this list, and one statement per thread held the account object for tens of milliseconds a time.
const hotDirectoryCards = (
  ctx: OwnerViewContext,
  args: { conversationId: string; threadIds?: string[] },
  recent: number,
  live: string,
): ThreadCard[] => {
  const select = (from: string) =>
    `SELECT ${CARD_COLUMNS},${directoryOutcome},CASE WHEN status='running' THEN idle_json END idle_json FROM ${from}`;
  const window = <T extends Record<string, SqlValue>>(what: (from: string) => string, column: string): T[] => [
    ...ctx.db.all<T>(what(`agent_threads WHERE ${column}=? AND status IN ${live}`), args.conversationId),
    ...ctx.db.all<T>(
      what(`agent_threads WHERE ${column}=? ORDER BY updated_at DESC,thread_id DESC LIMIT ?`),
      args.conversationId,
      recent,
    ),
  ];
  // Nearly every thread is under both orders, so the second only names its threads and reads the few still missing.
  const found = new Map(window<ThreadCard>(select, orders[0][1]).map((row) => [row.thread_id, row]));
  const windows = new Set([
    ...found.keys(),
    ...window<{ thread_id: string }>((from) => `SELECT thread_id FROM ${from}`, orders[1][1]).map((row) => row.thread_id),
  ]);
  const wanted = [...new Set([...(args.threadIds ?? []), ...windows])];
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length > 0) {
    const rows = ctx.db.all<ThreadCard>(
      select("json_each(?) wanted CROSS JOIN agent_threads ON thread_id=wanted.value"),
      JSON.stringify(missing),
    );
    for (const row of rows) found.set(row.thread_id, row);
  }
  return wanted.flatMap((id) => {
    const row = found.get(id);
    if (!row) return [];
    if (
      !windows.has(id) &&
      row.conversation_id !== args.conversationId &&
      (isSlackConversationId(args.conversationId) || isSlackConversationId(row.conversation_id))
    )
      return [];
    directoryOnly(row);
    return [row];
  });
};

// Directory has a different contract: explicitly requested ids, every live
// agent, then a separate recent window for each order. Preserve insertion
// order on duplicates. Apply Slack boundaries before details.
export const directoryCards = (
  ctx: OwnerViewContext,
  args: { conversationId: string; threadIds?: string[] },
  recent: number,
  live: string,
) => {
  const read = async () => {
    const directory = dormantDirectory(ctx);
    const rows = new Map<string, Rank>();
    for (const id of new Set(args.threadIds)) {
      const found = await byId(ctx, directory, id);
      if (found?.thread !== id) continue;
      const conversation =
        found.source?.ref.conversation ??
        ctx.db.one<{ conversation_id: string }>("SELECT conversation_id FROM agent_threads WHERE thread_id=?", id)
          ?.conversation_id;
      if (
        conversation &&
        conversation !== args.conversationId &&
        (isSlackConversationId(args.conversationId) || isSlackConversationId(conversation))
      )
        continue;
      rows.set(id, found);
    }
    for (const entry of orders) {
      const active = ctx.db.all<HotRank>(
        `SELECT thread_id thread,updated_at rank,parent_thread_id parent,${COST} bytes
           FROM agent_threads WHERE ${entry[1]}=? AND status IN ${live}`,
        args.conversationId,
      );
      for (const row of active) rows.set(row.thread, row);
      for (const row of await order(ctx, directory, entry, args, recent)) rows.set(row.thread, row);
    }
    return (await cards(ctx, directory, [...rows.values()], 0, true)).map(({ row }) => row);
  };
  // A directory with no published sleepers needs no archive scratch lane.
  return dormantDirectory(ctx) ? archiveRead(ctx.db, read) : hotDirectoryCards(ctx, args, recent, live);
};
