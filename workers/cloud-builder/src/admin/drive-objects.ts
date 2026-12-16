// Fixed bounds: 64 rows, four concurrent HEADs. A second HEAD and the
// current row must both agree before a missing object enters the report.
const PAGE = 64;
const IN_FLIGHT = 4;
type Area = "files" | "trash";
type Cursor = { area: Area; after: number; files: number; trash: number };
export type DriveObjectPage = { cursor: Cursor | null; paths: boolean };

export const driveObjectPage = (params: URLSearchParams): DriveObjectPage | null => {
  if (params.getAll("paths").length > 1 || params.getAll("cursor").length > 1) return null;
  const paths = params.get("paths");
  if (paths !== null && paths !== "1" && paths !== "0") return null;
  const raw = params.get("cursor");
  if (raw === null) return { cursor: null, paths: paths === "1" };
  const parts = /^(files|trash):(\d{1,16}):(\d{1,16}):(\d{1,16})$/.exec(raw);
  if (!parts) return null;
  const area = parts[1] as Area;
  const cursor = { area, after: Number(parts[2]), files: Number(parts[3]), trash: Number(parts[4]) };
  if (![cursor.after, cursor.files, cursor.trash].every(Number.isSafeInteger) || cursor.after > cursor[area]) return null;
  return { cursor, paths: paths === "1" };
};

type Row = { rid: number; path: string; r2_key: string };
const tableOf = (area: Area) => area === "files" ? "drive_files" : "drive_trash";
const highWater = (sql: SqlStorage, area: Area): number => {
  const table = tableOf(area);
  if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length) return 0;
  return sql.exec<{ last: number }>(`SELECT coalesce(max(rowid), 0) AS last FROM ${table}`).one().last;
};

// Both high-water marks come from the start of the scan. This bounds a busy
// account, not a snapshot: files may move, be deleted or change between pages.
export const driveObjects = async (sql: SqlStorage, bucket: R2Bucket, page: DriveObjectPage) => {
  const { area, after, files, trash } = page.cursor ?? {
    area: "files", after: 0, files: highWater(sql, "files"), trash: highWater(sql, "trash"),
  };
  const table = tableOf(area);
  const through = area === "files" ? files : trash;
  const rows = through > after ? sql.exec<Row>(
    `SELECT rowid AS rid, path, r2_key FROM ${table} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
    after, through, PAGE,
  ).toArray() : [];
  const missing: string[] = [];
  let present = 0, changed = 0, unknown = 0;
  const probe = async ({ r2_key: key }: Row) => {
    try {
      if (await bucket.head(key)) return "present";
      return await bucket.head(key) ? "present" : "absent";
    } catch {
      return "unknown";
    }
  };
  const statuses = [];
  for (let i = 0; i < rows.length; i += IN_FLIGHT) {
    statuses.push(...await Promise.all(rows.slice(i, i + IN_FLIGHT).map(probe)));
  }
  // No I/O after checking identity. Never report a stale path or label a
  // failed HEAD as evidence of data loss. Do not include object keys in errors.
  for (const [i, row] of rows.entries()) {
    if (statuses[i] === "present") present++;
    else if (statuses[i] === "unknown") unknown++;
    else if (sql.exec(`SELECT 1 FROM ${table} WHERE rowid = ? AND path = ? AND r2_key = ?`, row.rid, row.path, row.r2_key).toArray().length) {
      missing.push(row.path);
    } else changed++;
  }
  const last = rows.at(-1)?.rid ?? through;
  const next = last < through ? `${area}:${last}:${files}:${trash}`
    : area === "files" && trash ? `trash:0:${files}:${trash}` : null;
  return { area, checked: rows.length, present, missing: missing.length, changed, unknown, next, ...(page.paths ? { paths: missing } : {}) };
};