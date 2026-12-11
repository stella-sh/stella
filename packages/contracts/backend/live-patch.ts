export type LivePatch = {
  key: string;
  set?: unknown[];
  del?: string[];
  move?: Array<[string, string | null]>;
};

export type LiveRowsSnapshot = { keys: string[]; hashes: string[] };

const keyOf = (row: unknown, key: string): string | null => {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const value = (row as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

export const liveRowKeys = (rows: readonly unknown[], key: string): string[] | null => {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = keyOf(row, key);
    if (id === null || seen.has(id)) return null;
    seen.add(id);
    keys.push(id);
  }
  return keys;
};

const longestIncreasing = (values: readonly number[]): Set<number> => {
  const tails: number[] = [];
  const previous = new Array<number>(values.length).fill(-1);
  for (let index = 0; index < values.length; index++) {
    const value = values[index]!;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]!]! < value) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[index] = tails[low - 1]!;
    tails[low] = index;
  }
  const kept = new Set<number>();
  let at = tails.length > 0 ? tails[tails.length - 1]! : -1;
  while (at >= 0) {
    kept.add(at);
    at = previous[at]!;
  }
  return kept;
};

export const diffLiveRows = (
  before: LiveRowsSnapshot,
  rows: readonly unknown[],
  after: LiveRowsSnapshot,
  key: string,
): LivePatch | null => {
  const oldHash = new Map<string, string>();
  before.keys.forEach((id, index) => oldHash.set(id, before.hashes[index]!));
  const nextSet = new Set(after.keys);
  const del = before.keys.filter((id) => !nextSet.has(id));
  const set: unknown[] = [];
  after.keys.forEach((id, index) => {
    if (oldHash.get(id) !== after.hashes[index]) set.push(rows[index]);
  });
  const deleted = new Set(del);
  const oldPosition = new Map<string, number>();
  before.keys.filter((id) => !deleted.has(id)).forEach((id, index) => oldPosition.set(id, index));
  const existing: number[] = [];
  const existingAt: number[] = [];
  after.keys.forEach((id, index) => {
    const position = oldPosition.get(id);
    if (position !== undefined) {
      existing.push(position);
      existingAt.push(index);
    }
  });
  const stay = new Set([...longestIncreasing(existing)].map((index) => existingAt[index]!));
  const move: Array<[string, string | null]> = [];
  after.keys.forEach((id, index) => {
    if (!stay.has(index)) move.push([id, index === 0 ? null : after.keys[index - 1]!]);
  });
  if (set.length === 0 && del.length === 0 && move.length === 0) return null;
  if (set.length + move.length > Math.max(8, after.keys.length / 2)) return null;
  return {
    key,
    ...(set.length > 0 ? { set } : {}),
    ...(del.length > 0 ? { del } : {}),
    ...(move.length > 0 ? { move } : {}),
  };
};

export const applyLivePatch = (value: unknown, patch: LivePatch): unknown[] | null => {
  if (!Array.isArray(value) || typeof patch.key !== "string") return null;
  const byId = new Map<string, unknown>();
  const order: string[] = [];
  for (const row of value) {
    const id = keyOf(row, patch.key);
    if (id === null || byId.has(id)) return null;
    byId.set(id, row);
    order.push(id);
  }
  for (const row of patch.set ?? []) {
    const id = keyOf(row, patch.key);
    if (id === null) return null;
    byId.set(id, row);
  }
  const gone = new Set(patch.del ?? []);
  const moving = new Set((patch.move ?? []).map(([id]) => id));
  const list = order.filter((id) => !gone.has(id) && !moving.has(id));
  for (const [id, afterId] of patch.move ?? []) {
    if (!byId.has(id)) return null;
    if (afterId === null) {
      list.unshift(id);
      continue;
    }
    const at = list.indexOf(afterId);
    if (at < 0) return null;
    list.splice(at + 1, 0, id);
  }
  for (const id of gone) byId.delete(id);
  if (list.length !== byId.size) return null;
  return list.map((id) => byId.get(id));
};
