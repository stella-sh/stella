/**
 * The path range one `drive.list` page reads, for SQLite's BINARY order on UTF-8 text, which is code
 * point order (not JavaScript's UTF-16 order: `📷` sorts after `￿` here).
 */

export const compareCodePoints = (a: string, b: string): number => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  return j < b.length ? -1 : 0;
};

export const prefixSuccessor = (prefix: string): string | null => {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const point = points.pop()!.codePointAt(0)!;
    if (point < 0x10ffff) {
      points.push(String.fromCodePoint(point + 1 === 0xd800 ? 0xe000 : point + 1));
      return points.join("");
    }
  }
  return null;
};

export type DriveListRange = {
  lower: string;
  lowerInclusive: boolean;
  upper: string | null;
};

export const driveListRange = (prefix: string, after?: string): DriveListRange => {
  const upper = prefix ? prefixSuccessor(prefix) : null;
  let lower = prefix;
  let lowerInclusive = true;
  if (after) {
    const skipFolder = after.endsWith("/");
    const from = skipFolder ? prefixSuccessor(after) : after;
    if (from === null) return { lower: prefix, lowerInclusive: false, upper: prefix };
    if (compareCodePoints(from, prefix) >= 0) {
      lower = from;
      lowerInclusive = skipFolder;
    }
  }
  return { lower, lowerInclusive, upper };
};

export const driveListRangeSql = (range: DriveListRange, column = "path"): { sql: string; values: string[] } => ({
  sql: `${column} ${range.lowerInclusive ? ">=" : ">"} ?${range.upper !== null ? ` AND ${column} < ?` : ""}`,
  values: range.upper !== null ? [range.lower, range.upper] : [range.lower],
});
