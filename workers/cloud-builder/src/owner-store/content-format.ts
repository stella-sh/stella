import type { Migration } from "./registry.js";

export const CONTENT_JOB = "content.seal";
export const CONTENT_IDLE = 6 * 3_600_000;
export const CONTENT_ACTIVE = false;
export const PACK_WAIT = 6 * 3_600_000;

const queue = `INSERT INTO owner_jobs(id,kind,run_at,payload)
  SELECT '${CONTENT_JOB}', '${CONTENT_JOB}', 0, 'null'
  WHERE NOT EXISTS(SELECT 1 FROM owner_jobs WHERE id='${CONTENT_JOB}')`;

const routes = [
  ["view_index", "content_pack"],
  ["content_storage", "pack"],
  ["content_schedules", "pack"],
] as const;

export const contentMigrations: Migration[] = [{
  id: "content.1-reader",
  statements: [
    "ALTER TABLE view_index ADD COLUMN content_pack INTEGER",
    "CREATE TABLE content_storage (view_id TEXT PRIMARY KEY, pack INTEGER NOT NULL) WITHOUT ROWID",
    "CREATE TABLE content_schedules (schedule_id TEXT PRIMARY KEY, pack INTEGER NOT NULL) WITHOUT ROWID",
    `CREATE TABLE content_packs (
       id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, ref TEXT NOT NULL, sha TEXT NOT NULL,
       count INTEGER NOT NULL, remaining INTEGER NOT NULL, pending_until INTEGER NOT NULL
     )`,
    "CREATE INDEX content_packs_scope ON content_packs(scope, pending_until)",
    "CREATE INDEX content_pending ON content_packs(pending_until) WHERE pending_until>0",
    "CREATE TABLE content_cleanup (pack INTEGER PRIMARY KEY, due INTEGER NOT NULL)",
    "CREATE INDEX content_cleanup_due ON content_cleanup(due)",
    `CREATE TABLE content_hot (
       ticket INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, item TEXT NOT NULL,
       scope TEXT NOT NULL, due INTEGER NOT NULL, UNIQUE(kind,item)
     )`,
    "CREATE INDEX content_due ON content_hot(due)",
    "CREATE INDEX content_group ON content_hot(scope,due)",
    "CREATE TABLE content_totals (kind TEXT PRIMARY KEY, rows INTEGER NOT NULL)",
    "CREATE TABLE content_scan (kind TEXT PRIMARY KEY, cursor INTEGER NOT NULL)",

    ...["INSERT", "DELETE"].map((op) =>
      `CREATE TRIGGER content_total_${op} AFTER ${op} ON content_schedules
       WHEN NOT EXISTS(SELECT 1 FROM owner_state WHERE closed=1)
       BEGIN
         INSERT INTO content_totals(kind,rows) VALUES('schedule',${op === "INSERT" ? 1 : -1})
           ON CONFLICT(kind) DO UPDATE SET rows=rows+excluded.rows;
       END`,
    ),
    ...routes.flatMap(([table, column]) => ["DELETE", `UPDATE OF ${column}`].map((op, i) =>
      `CREATE TRIGGER content_drop_${table}_${i} AFTER ${op} ON ${table}
       WHEN NOT EXISTS(SELECT 1 FROM owner_state WHERE closed=1 OR purge_mode IS NOT NULL) AND OLD.${column} IS NOT NULL ${i ? `AND NEW.${column} IS NOT OLD.${column}` : ""}
       BEGIN
         UPDATE content_packs SET remaining=remaining-1 WHERE id=OLD.${column};
         INSERT INTO content_cleanup(pack,due) SELECT OLD.${column},0
           WHERE NOT EXISTS(SELECT 1 FROM content_cleanup WHERE pack=OLD.${column});
         ${queue};
       END`,
    )),
  ],
}];
export const sources = {
  view: { table: "view_index", id: "id", changed: "source,data_json", group: "conversation_id", ready: "content_pack IS NULL", age: CONTENT_IDLE },
  storage: { table: "view_storage_views", id: "view_id", changed: "seq", group: "substr(view_id,1,instr(view_id,'/')-1)", ready: "seq IS NOT NULL", age: CONTENT_IDLE },
  schedule: { table: "schedules", id: "schedule_id", changed: "status,updated_at,run_state,active_fire_id,revision,script,prompt,state_json", group: "''", ready: "status='done'", age: 8 * 86_400_000 },
} as const;

// On rollback these triggers remain installed and record every edit. Only
// the activation Worker drains this queue. A new ticket invalidates an
// upload even when a delete/re-create reuses an id, version and timestamp.
if (CONTENT_ACTIVE) contentMigrations.push({
  id: "content.2-enable",
  writerFloor: 11,
  statements: [
    "CREATE TABLE view_names (slug TEXT NOT NULL, conversation_id TEXT NOT NULL, PRIMARY KEY(slug, conversation_id)) WITHOUT ROWID",
    `CREATE TRIGGER content_names_insert AFTER INSERT ON view_index BEGIN
       INSERT INTO view_names(slug,conversation_id) VALUES(NEW.slug,NEW.conversation_id);
     END`,
    `CREATE TRIGGER content_names_delete AFTER DELETE ON view_index BEGIN
       DELETE FROM view_names WHERE slug=OLD.slug AND conversation_id=OLD.conversation_id;
     END`,
    ...Object.entries(sources).flatMap(([kind, { table, id, changed, group, ready, age }]) => [
      ...["INSERT", `UPDATE OF ${changed}`].map((op, i) =>
        `CREATE TRIGGER content_note_${kind}_${i} AFTER ${op} ON ${table}
         BEGIN
           DELETE FROM content_hot WHERE kind='${kind}' AND item=NEW.${id};
           INSERT INTO content_hot(kind,item,scope,due)
             SELECT '${kind}',${id},${group},CAST(unixepoch('subsec') * 1000 AS INTEGER)+${age}
               FROM ${table} WHERE ${id}=NEW.${id} AND ${ready};
           ${queue};
         END`,
      ),
      `CREATE TRIGGER content_forget_${kind} AFTER DELETE ON ${table}
         BEGIN DELETE FROM content_hot WHERE kind='${kind}' AND item=OLD.${id}; END`,
    ]),
    "INSERT INTO content_scan(kind,cursor) VALUES('view',0),('storage',0),('schedule',0)",
    queue,
  ],
});
