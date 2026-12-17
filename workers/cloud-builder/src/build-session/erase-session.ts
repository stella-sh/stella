import { purgeOrchestratorCliTurnStore } from "../orchestrator-cli-turn-store.js";
import { isSandboxDestroyDebtKey } from "../sandbox-lifecycle.js";
import { purgeThreadTranscript } from "../thread-transcript.js";
import type { BuildSessionInternals } from "./host.js";
import { LAST_ACCEPTED_TURN_KEY, isBuildOwnerFenceDurabilityKey, json, log } from "./shared/keys.js";
import type { TurnRequest } from "./shared/types.js";

/** Why a thread's session can't be erased yet; the caller asks again on a later pass. */
type EraseRefusal = "turn_live" | "alarm_running" | "sandbox_destroy_pending" | "owner_fence_pending" | "backup_pending";

const KEY_BATCH = 128;

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const userTables = (sql: SqlStorage): string[] =>
  sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )
    .toArray()
    .map(({ name }) => name);

/**
 * Every account this session's own records name: the stored turn, the last accepted turn (kept between turns,
 * recorded since 2026-12-02) and the agent log outbox rows. Empty for a session that never accepted a turn since
 * then and has nothing waiting to be sent.
 */
const recordedOwners = async (storage: DurableObjectStorage, turn: TurnRequest | undefined): Promise<Set<string>> => {
  const owners = new Set<string>();
  if (turn?.ownerId) owners.add(turn.ownerId);
  const last = await storage.get<{ ownerId?: unknown }>(LAST_ACCEPTED_TURN_KEY);
  if (typeof last?.ownerId === "string" && last.ownerId) owners.add(last.ownerId);
  if (userTables(storage.sql).includes("agent_log_mirror")) {
    for (const { owner_id } of storage.sql
      .exec<{ owner_id: string }>("SELECT DISTINCT owner_id FROM agent_log_mirror")
      .toArray()) {
      owners.add(owner_id);
    }
  }
  return owners;
};

// Only the last accepted turn is durable across idle log mirror drains.
// An empty session is safe too: accepting a future turn records its owner.
export const canArchiveForDeletion = async (host: BuildSessionInternals, request: Request): Promise<Response> => {
  const input = (await request.json().catch(() => null)) as { ownerId?: unknown } | null;
  if (typeof input?.ownerId !== "string" || !input.ownerId) return json({ safe: false }, 400);
  const storage = host.ctx.storage;
  const last = await storage.get<{ ownerId?: unknown }>(LAST_ACCEPTED_TURN_KEY);
  if (last?.ownerId === input.ownerId) return json({ safe: true });
  const empty = (await storage.list({ limit: 1 })).size === 0 && userTables(storage.sql).every(
    (table) => storage.sql.exec(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).toArray().length === 0,
  );
  return json({ safe: empty });
};

const refusal = (
  host: BuildSessionInternals,
  keys: readonly string[],
  turn: TurnRequest | undefined,
  alarmRunning: boolean,
): EraseRefusal | null => {
  if (turn || host.runningTurns.size > 0 || host.agentTurnExecutions.size > 0) return "turn_live";
  if (alarmRunning) return "alarm_running";
  if (keys.some(isSandboxDestroyDebtKey)) return "sandbox_destroy_pending";
  if (keys.some(isBuildOwnerFenceDurabilityKey)) return "owner_fence_pending";
  if (keys.some((key) => key.endsWith(":backup-debt") || key.endsWith(":native-backup-debt"))) return "backup_pending";
  return null;
};

/**
 * Erases an agent or build thread's session for a deleted conversation or account: its transcript, the cloud
 * orchestrator's terminals (final text), the agent log outbox, undelivered owner events and every other row and
 * key, including tables added later. Refused while a turn is live or the thread's sandbox, fence or backup work is
 * still pending; those finish on their own and the caller asks again. Answers erased only once the session is
 * confirmed empty. Safe to repeat.
 */
export const eraseThreadSessionForDeletion = async (
  host: BuildSessionInternals,
  request: Request,
  alarmRunning: () => boolean,
): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as { ownerId?: unknown; requireRecordedOwner?: unknown } | null;
  const ownerId = typeof body?.ownerId === "string" ? body.ownerId : "";
  const requireRecordedOwner = body?.requireRecordedOwner === true;
  if (!ownerId) return json({ error: "Owner id required." }, 400);
  const storage = host.ctx.storage;
  return await host.ctx.blockConcurrencyWhile(async () => {
    const turn = await storage.get<TurnRequest>("turn");
    const keys = [...(await storage.list<unknown>()).keys()];
    const owners = await recordedOwners(storage, turn);
    if ([...owners].some((owner) => owner !== ownerId)) {
      log("error", "thread_session_erase_owner_mismatch", {});
      return json({ erased: false, reason: "owner_mismatch" }, 403);
    }
    const empty =
      keys.length === 0 &&
      userTables(storage.sql).every(
        (table) => storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quoted(table)}`).one().n === 0,
      );
    if (empty) return json({ erased: true });
    // A session no record ties to an account: one whose last turn predates owner recording. The caller asks for a
    // recorded owner when the session's name came from a device (computer-run threads) rather than from the server.
    if (owners.size === 0 && requireRecordedOwner) return json({ erased: false, reason: "owner_unknown" }, 403);
    const refused = refusal(host, keys, turn, alarmRunning());
    if (refused) {
      log("info", "thread_session_erase_refused", { reason: refused });
      return json({ erased: false, reason: refused }, 409);
    }
    // Owner events and agent logs still waiting to go out belong to the deleted conversation or account; delivering
    // them would only be refused, so they are erased with the rest.
    purgeThreadTranscript(storage.sql);
    purgeOrchestratorCliTurnStore(storage.sql);
    let rows = 0;
    for (const table of userTables(storage.sql)) {
      rows += storage.sql.exec(`DELETE FROM ${quoted(table)}`).rowsWritten;
    }
    for (let index = 0; index < keys.length; index += KEY_BATCH) {
      await storage.delete(keys.slice(index, index + KEY_BATCH));
    }
    await storage.deleteAlarm();
    const leftKeys = (await storage.list<unknown>({ limit: 1 })).size;
    const leftRows = userTables(storage.sql).reduce(
      (sum, table) => sum + (storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quoted(table)}`).one().n),
      0,
    );
    if (leftKeys > 0 || leftRows > 0) {
      log("error", "thread_session_erase_incomplete", { leftKeys, leftRows });
      return json({ erased: false, reason: "not_empty" }, 409);
    }
    log("info", "thread_session_erased", { rows, keys: keys.length });
    return json({ erased: true });
  });
};