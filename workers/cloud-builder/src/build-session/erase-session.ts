import { purgeOrchestratorCliTurnStore } from "../orchestrator-cli-turn-store.js";
import { isSandboxDestroyDebtKey } from "../sandbox-lifecycle.js";
import { purgeThreadTranscript } from "../thread-transcript.js";
import type { BuildSessionInternals } from "./host.js";
import { isBuildOwnerFenceDurabilityKey, json, log } from "./shared/keys.js";
import type { TurnRequest } from "./shared/types.js";

/** Why a thread's session can't be erased yet; the caller asks again on a later pass. */
type EraseRefusal = "turn_live" | "sandbox_destroy_pending" | "owner_fence_pending" | "backup_pending";

const KEY_BATCH = 128;

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const userTables = (sql: SqlStorage): string[] =>
  sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )
    .toArray()
    .map(({ name }) => name);

const refusal = (host: BuildSessionInternals, keys: readonly string[], turn: TurnRequest | undefined): EraseRefusal | null => {
  if (turn || host.runningTurns.size > 0 || host.agentTurnExecutions.size > 0) return "turn_live";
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
): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as { ownerId?: unknown } | null;
  const ownerId = typeof body?.ownerId === "string" ? body.ownerId : "";
  if (!ownerId) return json({ error: "Owner id required." }, 400);
  const storage = host.ctx.storage;
  return await host.ctx.blockConcurrencyWhile(async () => {
    const turn = await storage.get<TurnRequest>("turn");
    if (turn && turn.ownerId !== ownerId) return json({ erased: false, reason: "owner_mismatch" }, 403);
    const keys = [...(await storage.list<unknown>()).keys()];
    const refused = refusal(host, keys, turn);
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