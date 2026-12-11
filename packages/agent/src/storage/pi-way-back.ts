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

/** The first pi-durable SQLite schema that stores indexed strings as plain text (pi-durable 1.8). */
export const PI_PLAIN_TEXT_SCHEMA = 3;

const JSON_LITERAL_SCHEMA = PI_PLAIN_TEXT_SCHEMA - 1;

/**
 * The statements that take a store at `storedVersion` back to what a pi-durable supporting up to `supportedVersion`
 * opens, in one transaction, or `undefined` when nothing needs to change. A store newer than this way back knows
 * is left for pi to refuse.
 */
export function piWayBackStatements(storedVersion: number | undefined, supportedVersion: number): readonly string[] | undefined {
  if (storedVersion !== PI_PLAIN_TEXT_SCHEMA || supportedVersion !== JSON_LITERAL_SCHEMA) return undefined;
  return [
    "UPDATE tasks SET kind = json_quote(kind)",
    "UPDATE submissions SET request_id = json_quote(request_id) WHERE request_id IS NOT NULL",
    "UPDATE documents SET kind = json_quote(kind), key_value = json_quote(key_value)",
    `UPDATE durable_schema SET version = ${JSON_LITERAL_SCHEMA} WHERE singleton = 1`,
  ];
}
