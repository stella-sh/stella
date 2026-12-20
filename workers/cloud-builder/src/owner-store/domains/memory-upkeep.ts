import {
  BACKGROUND_UPKEEP_PREFERENCE_KEY,
  backgroundUpkeepChoiceOf,
  MEMORY_UPKEEP_DESCRIPTION,
  UPKEEP_MODELS,
  UPKEEP_REASONING,
  type BackgroundUpkeepChoice,
} from "@stella/contracts/upkeep";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { fitChatGptModel } from "@stella/contracts/engine-model-catalog";
import type { MemoryFileInfo } from "@stella/node-shared/memory/memory-client.js";
import { runsOnOwnAccountPlan } from "@stella/contracts/agent-engine";
import type { Migration, OwnerContext, OwnerDb, OwnerDbReader, ScheduledTurnStarted } from "../registry.js";
import { ScheduledTurnError, scheduledAgentThreadId } from "../scheduled-turn.js";
import { agentChangeHooks } from "./agent-events.js";
import { readMainConversationId } from "./conversations.js";
import { memoryErasedAt } from "./memory-erased.js";
import { memoryErasedNote } from "@stella/contracts/memory-erased";
import { resolveCurrentDeviceId } from "./devices.js";
import { chatGptPlanModels } from "./engines.js";
import { accountBackgroundUpkeep, backgroundUpkeepTurnedOnHooks } from "./preferences.js";

export const MEMORY_UPKEEP_JOB = "home.memoryUpkeep";
const JOB_ID = "home.memoryUpkeep";
const CHECK_DELAY_MS = 10 * 60_000;
export const MEMORY_UPKEEP_CHANGED_BYTES = 6_000;
export const MEMORY_UPKEEP_COOLDOWN_MS = 24 * 60 * 60_000;
const REBASELINE_AFTER_MS = 2 * 60 * 60_000;
const PENDING_TIMEOUT_MS = 6 * 60 * 60_000;
const START_RETRY_MS = 60 * 60_000;
const UPKEEP_JOB_PREFIX = "upkeep-memory-";

export const MEMORY_UPKEEP_MIGRATION: Migration = {
  id: "home.3-memory-upkeep",
  statements: [
    `CREATE TABLE memory_upkeep (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       baseline_json TEXT,
       check_at INTEGER,
       ran_at INTEGER,
       rebaseline_at INTEGER
     )`,
  ],
};

export const MEMORY_UPKEEP_PENDING_MIGRATION: Migration = {
  id: "home.4-memory-upkeep-pending",
  statements: [
    `ALTER TABLE memory_upkeep ADD COLUMN pending_job TEXT`,
    `ALTER TABLE memory_upkeep ADD COLUMN pending_thread_id TEXT`,
    `ALTER TABLE memory_upkeep ADD COLUMN pending_until INTEGER`,
  ],
};

export const MEMORY_UPKEEP_TABLES = ["memory_upkeep"] as const;

type UpkeepRow = {
  baseline_json: string | null;
  check_at: number | null;
  ran_at: number | null;
  rebaseline_at: number | null;
  pending_job: string | null;
  pending_thread_id: string | null;
  pending_until: number | null;
};

type Baseline = Record<string, { sha: string; size: number }>;

const EMPTY_ROW: UpkeepRow = {
  baseline_json: null,
  check_at: null,
  ran_at: null,
  rebaseline_at: null,
  pending_job: null,
  pending_thread_id: null,
  pending_until: null,
};

const readRow = (ctx: { db: OwnerDbReader }): UpkeepRow =>
  ctx.db.one<UpkeepRow>(
    `SELECT baseline_json, check_at, ran_at, rebaseline_at, pending_job, pending_thread_id, pending_until
       FROM memory_upkeep WHERE id = 1`,
  ) ?? EMPTY_ROW;

const writeRow = (ctx: { db: OwnerDb }, row: UpkeepRow): void => {
  ctx.db.run(
    `INSERT INTO memory_upkeep (id, baseline_json, check_at, ran_at, rebaseline_at, pending_job, pending_thread_id, pending_until)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET baseline_json = excluded.baseline_json, check_at = excluded.check_at,
       ran_at = excluded.ran_at, rebaseline_at = excluded.rebaseline_at, pending_job = excluded.pending_job,
       pending_thread_id = excluded.pending_thread_id, pending_until = excluded.pending_until`,
    row.baseline_json,
    row.check_at,
    row.ran_at,
    row.rebaseline_at,
    row.pending_job,
    row.pending_thread_id,
    row.pending_until,
  );
};

const NOT_PENDING = { pending_job: null, pending_thread_id: null, pending_until: null } as const;

const queueCheck = (db: OwnerDb, at: number): void => {
  db.run(
    `INSERT INTO owner_jobs (id, kind, run_at, payload, attempts) VALUES (?, ?, ?, '{}', 0)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, run_at = excluded.run_at, attempts = 0`,
    JOB_ID,
    MEMORY_UPKEEP_JOB,
    Math.max(0, Math.floor(at)),
  );
};

const settleUpkeep = (db: OwnerDb, now: number, outcome: "tidied" | "started" | "failed"): void => {
  const row = readRow({ db });
  const rebaselineAt =
    outcome === "tidied" ? now : outcome === "started" ? now + REBASELINE_AFTER_MS : null;
  const checkAt = rebaselineAt ?? now + START_RETRY_MS;
  writeRow({ db }, {
    ...row,
    ...NOT_PENDING,
    check_at: checkAt,
    ran_at: outcome === "failed" ? row.ran_at : now,
    rebaseline_at: rebaselineAt,
  });
  queueCheck(db, checkAt);
  log(`memory_upkeep_${outcome}`, {});
};

export const isMemoryUpkeepJob = (clientMsgId: string): boolean =>
  clientMsgId.startsWith(UPKEEP_JOB_PREFIX);

export const memoryUpkeepSettled = (
  ctx: Pick<OwnerContext, "db" | "now">,
  clientMsgId: string,
  state: string,
): void => {
  if (readRow(ctx).pending_job !== clientMsgId) return;
  settleUpkeep(ctx.db, ctx.now, state === "completed" ? "started" : "failed");
};

const AGENT_ENDED = new Set(["completed", "failed", "canceled"]);

agentChangeHooks.push((db, threadId, now) => {
  const row = readRow({ db });
  if (!row.pending_job || row.pending_thread_id !== threadId) return;
  const thread = db.one<{ status: string }>(
    "SELECT status FROM agent_threads WHERE thread_id = ?",
    threadId,
  );
  if (!thread || !AGENT_ENDED.has(thread.status)) return;
  settleUpkeep(db, now, thread.status === "completed" ? "tidied" : "failed");
});

const log = (event: string, data: Record<string, unknown>): void =>
  console.log(JSON.stringify({ event, ...data }));

export const noteMemoryActivity = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">): void => {
  const row = readRow(ctx);
  if (row.check_at !== null && row.check_at > ctx.now) return;
  const at = ctx.now + CHECK_DELAY_MS;
  writeRow(ctx, { ...row, check_at: at });
  ctx.jobs.schedule(MEMORY_UPKEEP_JOB, at, {}, { id: JOB_ID });
};

export const wakeMemoryUpkeep = (ctx: Pick<OwnerContext, "db" | "jobs" | "now">): void => {
  const row = readRow(ctx);
  if (row.pending_job !== null) return;
  const at = ctx.now + 60_000;
  if (row.check_at !== null && row.check_at > ctx.now && row.check_at <= at) return;
  writeRow(ctx, { ...row, check_at: at });
  ctx.jobs.schedule(MEMORY_UPKEEP_JOB, at, {}, { id: JOB_ID });
};

const upkeepChoice = (ctx: Pick<OwnerContext, "db" | "now">): BackgroundUpkeepChoice => {
  const known = accountBackgroundUpkeep(
    ctx.db,
    ctx.db.one<{ value: string }>("SELECT value FROM preferences WHERE key = ?", BACKGROUND_UPKEEP_PREFERENCE_KEY)?.value,
  );
  if (known === "ask") return known;
  const choice = known ?? "ask";
  ctx.db.run(
    `INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO NOTHING`,
    BACKGROUND_UPKEEP_PREFERENCE_KEY,
    choice,
    ctx.now,
  );
  return backgroundUpkeepChoiceOf(
    ctx.db.one<{ value: string }>("SELECT value FROM preferences WHERE key = ?", BACKGROUND_UPKEEP_PREFERENCE_KEY)?.value,
  ) ?? choice;
};

backgroundUpkeepTurnedOnHooks.push(wakeMemoryUpkeep);

const baselineOf = (files: readonly MemoryFileInfo[]): Baseline =>
  Object.fromEntries(files.map((file) => [file.path, { sha: file.sha, size: file.size }]));

const parseBaseline = (json: string | null): Baseline | null => {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Baseline) : null;
  } catch {
    return null;
  }
};

export const memoryChangedBytes = (baseline: Baseline, files: readonly MemoryFileInfo[]): number => {
  let changed = 0;
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(file.path);
    const before = baseline[file.path];
    if (!before) changed += file.size;
    else if (before.sha !== file.sha) changed += Math.max(Math.abs(file.size - before.size), 80);
  }
  for (const [path, before] of Object.entries(baseline)) if (!seen.has(path)) changed += before.size;
  return changed;
};

export type UpkeepPlace = { kind: "device"; deviceId: string } | { kind: "cloud" };

/** Where a routine upkeep task runs: the chat's computer when it can, else the cloud on the user's own plan. */
export const placeUpkeep = async (
  ctx: OwnerContext,
  snapshot: Awaited<ReturnType<OwnerContext["host"]["snapshot"]>>,
  conversationId: string,
): Promise<UpkeepPlace | { skipped: string }> => {
  const target = await ctx.host
    .agentReportTarget({ conversationId, ownerGeneration: snapshot.ownerGeneration })
    .catch(() => null);
  if (target?.kind === "device") {
    const deviceId = resolveCurrentDeviceId(ctx.db, target.deviceId);
    const device = (await ctx.host.deviceDestinations()).find((candidate) => candidate.deviceId === deviceId);
    const capabilities = device?.availability?.capabilities;
    if (device?.online && capabilities?.includes("upkeep") && capabilities.includes("memory-layout-2")) {
      return { kind: "device", deviceId };
    }
  }
  if (runsOnOwnAccountPlan(snapshot.execution)) return { kind: "cloud" };
  return { skipped: target?.kind === "device" ? "stella_computer_not_on_own_plan" : "not_on_own_plan" };
};

/**
 * How an upkeep task is sent where placeUpkeep put it. On the chat's own computer it is that computer's own
 * scheduled work, like a schedule there: it needs no "allow work from your other devices" answer and never
 * moves to the cloud on its own (placeUpkeep alone decides when the cloud, on the user's own plan, runs it).
 */
export const upkeepTarget = (place: UpkeepPlace): { targetDeviceId?: string; computerOnly?: { ownDevice: true } } =>
  place.kind === "device" ? { targetDeviceId: place.deviceId, computerOnly: { ownDevice: true } } : {};

export const cloudUpkeepModel = async (ctx: OwnerContext, execution: CloudExecutionSelection): Promise<string | undefined> => {
  if (execution.engine === "anthropic") return `claude-code/${UPKEEP_MODELS["claude-code"]}:${UPKEEP_REASONING}`;
  if (execution.engine !== "chatgpt") return undefined;
  const wanted = UPKEEP_MODELS.chatgpt ?? execution.model;
  return `codex/${fitChatGptModel(wanted, await chatGptPlanModels(ctx))}:${UPKEEP_REASONING}`;
};

export const runMemoryUpkeepCheck = async (
  ctx: OwnerContext,
  files: readonly MemoryFileInfo[] | null,
): Promise<void> => {
  let row: UpkeepRow = { ...readRow(ctx), check_at: null };
  const owner = ctx.ownerId.slice(0, 12);
  if (row.pending_job !== null) {
    if (row.pending_until !== null && ctx.now < row.pending_until) {
      writeRow(ctx, { ...row, check_at: row.pending_until });
      ctx.jobs.schedule(MEMORY_UPKEEP_JOB, row.pending_until, {}, { id: JOB_ID });
      return;
    }
    log("memory_upkeep_lost", { owner });
    row = { ...row, ...NOT_PENDING, rebaseline_at: null };
  }
  if (files === null) {
    writeRow(ctx, row);
    return;
  }
  const baseline = parseBaseline(row.baseline_json);
  if (!baseline || (row.rebaseline_at !== null && ctx.now >= row.rebaseline_at)) {
    writeRow(ctx, { ...row, baseline_json: JSON.stringify(baselineOf(files)), rebaseline_at: null });
    log("memory_upkeep_baseline", { owner, files: files.length });
    return;
  }
  const changed = memoryChangedBytes(baseline, files);
  const cooling = row.ran_at !== null && ctx.now - row.ran_at < MEMORY_UPKEEP_COOLDOWN_MS;
  if (changed < MEMORY_UPKEEP_CHANGED_BYTES || cooling || row.rebaseline_at !== null) {
    writeRow(ctx, row);
    log("memory_upkeep_checked", { owner, changed, cooling });
    return;
  }
  const snapshot = await ctx.host.snapshot();
  const conversationId = readMainConversationId(ctx.db);
  const place = snapshot.writable && conversationId ? await placeUpkeep(ctx, snapshot, conversationId) : { skipped: "no_chat" };
  if (!conversationId || "skipped" in place) {
    writeRow(ctx, row);
    log("memory_upkeep_skipped", { owner, changed, reason: "skipped" in place ? place.skipped : "no_chat" });
    return;
  }
  const choice = upkeepChoice(ctx);
  if (choice !== "on") {
    writeRow(ctx, row);
    log("memory_upkeep_skipped", { owner, changed, reason: choice === "ask" ? "waiting_for_choice" : "turned_off" });
    return;
  }
  const clientMsgId = `${UPKEEP_JOB_PREFIX}${crypto.randomUUID()}`;
  const pendingUntil = ctx.now + PENDING_TIMEOUT_MS;
  writeRow(ctx, {
    ...row,
    pending_job: clientMsgId,
    pending_thread_id: place.kind === "cloud" ? scheduledAgentThreadId(clientMsgId) : null,
    pending_until: pendingUntil,
    check_at: pendingUntil,
  });
  ctx.jobs.schedule(MEMORY_UPKEEP_JOB, pendingUntil, {}, { id: JOB_ID });
  const cloudModel = place.kind === "cloud" ? await cloudUpkeepModel(ctx, snapshot.execution) : undefined;
  let started: ScheduledTurnStarted;
  try {
    started = await ctx.host.startScheduledTurn({
      ownerGeneration: snapshot.ownerGeneration,
      conversationId,
      clientMsgId,
      prompt: memoryUpkeepBrief(changed, memoryErasedAt(ctx.db)),
      title: MEMORY_UPKEEP_DESCRIPTION,
      ...upkeepTarget(place),
      agent: {
        description: MEMORY_UPKEEP_DESCRIPTION,
        ownPlan: true,
        ...(cloudModel ? { cloudModel } : {}),
      },
    });
  } catch (error) {
    const admission = error instanceof ScheduledTurnError ? error.admission : "unknown";
    log("memory_upkeep_start_failed", { owner, admission, message: error instanceof Error ? error.message : String(error) });
    if (admission === "unknown") return;
    const current = readRow(ctx);
    if (current.pending_job !== clientMsgId) return;
    const retryAt = ctx.now + START_RETRY_MS;
    writeRow(ctx, { ...current, ...NOT_PENDING, check_at: retryAt });
    ctx.jobs.schedule(MEMORY_UPKEEP_JOB, retryAt, {}, { id: JOB_ID });
    return;
  }
  const current = readRow(ctx);
  if (current.pending_job !== clientMsgId) return;
  writeRow(ctx, { ...current, ran_at: ctx.now, pending_thread_id: started.agentThreadId ?? current.pending_thread_id });
  log("memory_upkeep_started", { owner, changed, place: place.kind });
};

const memoryUpkeepBrief = (changed: number, erasedAt: number | undefined): string => `Routine upkeep of Stella's memory, started by Stella on her own because about ${Math.round(changed / 1000)} KB of it changed since it was last tidied. Nobody is waiting on it and the user isn't watching.

Stella's memory is the Markdown files in ~/.stella/memories: main.md (read on every turn; its part above ## Areas, who the user is and how they want things done, reaches every task) and the area files in ~/.stella/memories/areas (areas/<area>.md per area of the user's work or life; its ## Sub-topics lists the area's areas/<area>-<topic>.md files). A rules.md there is generated from main.md for older Stella versions: never edit it. In code, \`history.search(text, { thread: "stella" })\` and \`history.read(from, to, { thread: "stella" })\` read the user's conversation with Stella.${erasedAt === undefined ? "" : ` ${memoryErasedNote(erasedAt)} Nobody is asking for anything now, so put nothing said before then into these files, even something the user once asked you to remember.`} Tidy them:

1. First copy ~/.stella/memories to ~/.stella/backups/memory-upkeep/<YYYY-MM-DD-HHMM>/, and delete all but the newest 4 copies there.
2. Every turn pays for main.md, so keep it to who the user is, how they want things done, ## Areas (one line per area, matching the files) and ## Open; move other detail down to the area file it belongs in, never a preference or boundary of the user's. Every \`## Areas\` and \`## Sub-topics\` line says what its file holds now; rewrite any that is only a title, out of date, or marked <!-- draft -->. Split a file near its limit by topic into named sub-topic files listed in its area file, never by number.
3. Merge duplicate lines, rewrite lines that contradict each other into one current line (the newer one wins when it is clear which is newer), and compress long progress logs into a short record of what lasts.
4. Lines saying something is pending, held, waiting on the user, in review, paused or not shipped go stale quietly, and a stale one misleads Stella more than a missing one. Check each against the latest word on it (Stella's history, newest first, then the repo or live state) and rewrite it to what is true now.
5. Before dropping something as finished or out of date, make sure it is; never drop a fact that may still be true. When unsure, keep it.
6. Keep each file's layout and the user's own wording of their rules and preferences. Touch nothing outside ~/.stella/memories except the backup. Read a file just before you rewrite it and write it in one go from that read, since Stella and other tasks write memory too; if the write says the file changed since you read it, read it again and redo that file.

Finish with send_message to "stella" and done: true, in one line: what you merged, moved, corrected or removed, or that nothing needed changing. It is routine upkeep: mention something that needs the user only if something does, such as a contradiction only they can settle.`;
