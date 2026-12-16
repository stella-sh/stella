const head = `CASE WHEN EXISTS (SELECT 1 FROM view_index v WHERE v.id = view_id) THEN 'indexed'
                   WHEN EXISTS (SELECT 1 FROM view_purged p WHERE p.id = view_id) THEN 'purged'
                   ELSE 'unmatched' END`;

const reports = {
  view_index: { rows: 8, group: "CASE WHEN removed_at IS NULL THEN 'visible' ELSE 'trash' END" },
  view_storage: { rows: 32, group: `(${head}) || CASE WHEN value IS NULL THEN ':deleted' ELSE ':live' END` },
  view_storage_views: { rows: 128, group: head },
  view_purged: { rows: 128, group: "'purged'" },
  schedules: { rows: 32, group: "CASE WHEN status IN ('active','paused','done') THEN status ELSE 'other' END" },
  schedule_receipts: { rows: 32, group: "CASE WHEN action IN ('create','update','remove') THEN action ELSE 'other' END" },
  schedule_events: { rows: 32, group: "CASE WHEN payload_json IS NULL THEN 'consumed' ELSE 'queued' END" },
  schedule_runs: { rows: 128, group: "CASE WHEN done_at IS NULL THEN 'open' ELSE 'settled' END" },
  reminder_fires: { rows: 128, group: "CASE WHEN state IN ('open','done','snoozed') THEN state ELSE 'other' END" },
} as const;

type Table = keyof typeof reports;
export type ContentPage = { table: Table; after: number; through: number | null };

export const contentPage = (params: URLSearchParams): ContentPage | null => {
  const table = params.get("content");
  const after = Number(params.get("after") ?? 0);
  const through = params.has("through") ? Number(params.get("through")) : null;
  if (!table || !Object.hasOwn(reports, table) || !Number.isSafeInteger(after) || after < 0) return null;
  if (through !== null && (!Number.isSafeInteger(through) || through < after)) return null;
  return { table: table as Table, after, through };
};

// Logical UTF-8 bytes (numbers as text), not SQLite page usage. Sum pages by status;
// the rowid high water bounds a scan but is not snapshot isolation across requests.
export const contentStorage = (sql: SqlStorage, { table, after, through }: ContentPage) => {
  if (!Object.hasOwn(reports, table)) throw new Error("Unknown content table");
  const { rows, group } = reports[table];
  const columns = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(({ name }) => name);
  if (!columns.length) return { table, through: 0, next: null, groups: [] };
  const end = through ?? sql.exec<{ last: number }>(`SELECT coalesce(max(rowid),0) AS last FROM ${table}`).one().last;
  const sizes = columns.map((name) => {
    const id = `"${name.replaceAll('"', '""')}"`;
    return `coalesce(length(CAST(${id} AS BLOB)),0) AS ${id}`;
  });
  const page = sql.exec<Record<string, number | string> & { bucket: string; cursor: number }>(
    `SELECT rowid AS cursor, ${group} AS bucket, ${sizes.join(",")}
       FROM ${table} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`, after, end, rows,
  );
  const groups = new Map<string, { status: string; count: number; bytes: Record<string, number> }>();
  let cursor = after;
  let read = 0;
  for (const item of page) {
    const status: string = item.bucket;
    let result = groups.get(status);
    if (!result) {
      result = { status, count: 0, bytes: {} };
      groups.set(status, result);
    }
    result.count++;
    for (const name of columns) result.bytes[name] = (result.bytes[name] ?? 0) + Number(item[name]);
    read++;
    cursor = item.cursor;
  }
  const values = [...groups.values()];
  if (table === "schedules" && !after && sql.exec("SELECT 1 FROM sqlite_master WHERE name='content_totals'").toArray().length) {
    const cold = sql.exec<{ rows: number }>("SELECT rows FROM content_totals WHERE kind='schedule'").toArray()[0]?.rows;
    if (cold) {
      const done = groups.get("done");
      if (done) done.count += cold;
      else values.push({ status: "done", count: cold, bytes: {} });
    }
  }
  return { table, through: end, next: read === rows && cursor < end ? cursor : null, groups: values };
};