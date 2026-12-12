/**
 * pi-durable 1.8 moves its SQLite schema from version 2 to 3 the first time it opens a store: task kinds, submission
 * request IDs, document kinds and document keys are kept as plain text instead of JSON string literals. pi-durable
 * 1.5 to 1.7 stop at version 2 and refuse a version 3 store ("SQLite schema version 3 is newer than supported version
 * 2"), so on its own the upgrade is one-way.
 *
 * Nothing else 1.8 stores differs, so the way back is the inverse of its migration, run before pi opens the store:
 * each of those columns back to its JSON literal and the version back to 2. It runs only in a build whose pi-durable
 * stops at version 2 (one whose Pi pin went back) on a store at version 3, and it keeps everything written since the
 * upgrade. SQLite's `json_quote` writes what pi's `JSON.stringify` wrote for every value version 3 can hold
 * (well-formed text without NUL: 1.8 refuses the rest where it comes in and its migration refuses to convert it).
 */

export const PI_PLAIN_TEXT_SCHEMA = 3;

const JSON_LITERAL_SCHEMA = PI_PLAIN_TEXT_SCHEMA - 1;

export function piWayBackStatements(storedVersion: number | undefined, supportedVersion: number): readonly string[] | undefined {
  if (storedVersion !== PI_PLAIN_TEXT_SCHEMA || supportedVersion !== JSON_LITERAL_SCHEMA) return undefined;
  return [
    "UPDATE tasks SET kind = json_quote(kind)",
    "UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL",
    "UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value)",
    `UPDATE durable_schema SET version = ${JSON_LITERAL_SCHEMA} WHERE singleton = 1`,
  ];
}

/**
 * pi-durable 1.9 stores the `pi.live` document at version 4 (a retry backoff also records `from`, when it was
 * scheduled). 1.8 reads only up to version 3 and throws on anything newer ("has newer version 4 than 3"), so a
 * conversation that had a turn on 1.9 fails every later turn in a 1.8 build.
 *
 * Version 4 only adds that one field, which version 3 code never reads, and every revision after a base carries the
 * base's version, so the way back is to label those revisions version 3 again, run before pi opens the store. It runs
 * only in a build whose `pi.live` stops at version 3 (one whose Pi pin went back) and keeps everything written since
 * the upgrade; 1.9's own migration (`from = at` when missing) keeps a `from` that is already there.
 */
export const PI_LIVE_RETRY_FROM = 4;

const PI_LIVE_DOCUMENTS = `SELECT id FROM documents WHERE kind IN ('pi.live', '"pi.live"')`;

export function piLiveWayBack(supportedLiveVersion: number): { pending: string; statements: readonly string[] } | undefined {
  if (supportedLiveVersion !== PI_LIVE_RETRY_FROM - 1) return undefined;
  const revisions = `FROM document_revisions WHERE version = ${PI_LIVE_RETRY_FROM} AND document_id IN (${PI_LIVE_DOCUMENTS})`;
  return {
    pending: `SELECT 1 AS found ${revisions} LIMIT 1`,
    statements: [`UPDATE document_revisions SET version = ${supportedLiveVersion} WHERE version = ${PI_LIVE_RETRY_FROM} AND document_id IN (${PI_LIVE_DOCUMENTS})`],
  };
}
/**
 * Document kinds whose newer versions only add what older readers ignore, so a store written by this build can carry
 * them labelled with an older version (`oldest` up to the current one) and that older build reads it as its own. While
 * the launcher's rollback target reads only an older version, writes of these kinds are labelled with it (storage
 * probation, format-guard.ts). A kind whose newer version changes or drops something old readers read does not
 * belong here: it needs a release that reads it before one that writes it. Kept in node-shared (RELABEL_COMPAT) so
 * app-source's step-back for an older target (storage-formats/step-back.ts) uses the same table.
 */
export const PI_RELABEL_COMPAT: Readonly<Record<string, { oldest: number }>> = RELABEL_COMPAT;
if (PI_RELABEL_COMPAT["pi.live"]?.oldest !== PI_LIVE_RETRY_FROM - 1) throw new Error("RELABEL_COMPAT's pi.live is out of step with PI_LIVE_RETRY_FROM");

/**
 * pi-durable 1.10 runs `pi.tool` tasks at version 5 (a nested call may name a namespace whose tools may still arrive;
 * its checkpoints keep the tool it resolved to). 1.9 runs only up to version 4 and blocks a live task newer than that
 * ("task_too_old"), so a tool call still running, parked or waiting to resume when a build on 1.9 opens the store
 * never ends and its turn hangs (aborting it orphans it).
 *
 * Version 5 only adds the nested input's `namespace` and the checkpoints' `tool`, set only by a nested call naming a
 * namespace (Stella makes none), and its migration from 4 changes nothing, so the way back is to label those task
 * records version 4 again, run before pi opens the store. It runs only in a build whose `pi.tool` stops at version 4
 * (one whose Pi pin went back). `json_set` keeps every other value of the record as it is.
 */
export const PI_TOOL_NAMESPACES = 5;

/** Live ones only: a terminal task is never resolved against its definition again, so its label never matters. */
const PI_TOOL_TASKS = `status <> 'terminal' AND kind IN ('pi.tool', '"pi.tool"') AND json_extract(record, '$.version') = ${PI_TOOL_NAMESPACES}`;

export function piToolWayBack(supportedToolVersion: number): { pending: string; statements: readonly string[] } | undefined {
  if (supportedToolVersion !== PI_TOOL_NAMESPACES - 1) return undefined;
  return {
    pending: `SELECT 1 AS found FROM tasks WHERE ${PI_TOOL_TASKS} LIMIT 1`,
    statements: [`UPDATE tasks SET record = json_set(record, '$.version', ${supportedToolVersion}) WHERE ${PI_TOOL_TASKS}`],
  };
}

/** Task kinds whose newer versions older readers take relabelled (TASK_RELABEL_COMPAT): probation and step-back. */
export const PI_TASK_RELABEL_COMPAT: Readonly<Record<string, { oldest: number }>> = TASK_RELABEL_COMPAT;
if (PI_TASK_RELABEL_COMPAT["pi.tool"]?.oldest !== PI_TOOL_NAMESPACES - 1) throw new Error("TASK_RELABEL_COMPAT's pi.tool is out of step with PI_TOOL_NAMESPACES");
import { RELABEL_COMPAT, TASK_RELABEL_COMPAT } from "@stella/node-shared/storage-formats/formats";

