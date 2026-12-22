const MAX_DEPTH = 24;

type Json = unknown;

const isObject = (value: Json): value is Record<string, Json> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: Json): string => JSON.stringify(value ?? null) ?? "null";
const same = (a: Json, b: Json): boolean => a === b || text(a) === text(b);
const has = (object: Record<string, Json>, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

const identityOf = (item: Json): string | null => {
  if (!isObject(item)) return null;
  const id = item.id ?? item.key;
  return typeof id === "string" || typeof id === "number" ? `${typeof id}:${id}` : null;
};

const identities = (lists: readonly Json[][]): string[][] | null => {
  const out: string[][] = [];
  for (const list of lists) {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const key = identityOf(item);
      if (key === null || seen.has(key)) return null;
      seen.add(key);
      keys.push(key);
    }
    out.push(keys);
  }
  return out;
};

const contents = (list: readonly Json[]): string[] => {
  const seen = new Map<string, number>();
  return list.map((item) => {
    const body = text(item);
    const nth = seen.get(body) ?? 0;
    seen.set(body, nth + 1);
    return `${nth}:${body}`;
  });
};

const mergeByKey = (base: Json[], mine: Json[], theirs: Json[], keys: string[][], depth: number): Json[] => {
  const [baseKeys, mineKeys, theirKeys] = keys as [string[], string[], string[]];
  const at = (list: Json[], listKeys: string[]) => new Map(listKeys.map((key, index) => [key, list[index]]));
  const baseAt = at(base, baseKeys);
  const mineAt = at(mine, mineKeys);
  const theirsAt = at(theirs, theirKeys);
  const kept = new Map<string, Json>();
  for (const key of new Set([...mineKeys, ...theirKeys])) {
    const inBase = baseAt.has(key);
    if (mineAt.has(key) && theirsAt.has(key)) kept.set(key, mergeValue(baseAt.get(key), mineAt.get(key), theirsAt.get(key), depth + 1));
    else if (!inBase) kept.set(key, mineAt.has(key) ? mineAt.get(key) : theirsAt.get(key));
    else {
      const left = mineAt.has(key) ? mineAt.get(key) : theirsAt.get(key);
      if (!same(left, baseAt.get(key))) kept.set(key, left);
    }
  }
  const common = (order: string[]) => order.filter((key) => baseAt.has(key) && mineAt.has(key) && theirsAt.has(key));
  const theyMoved = !same(common(theirKeys), common(baseKeys));
  const [first, second] = theyMoved && same(common(mineKeys), common(baseKeys)) ? [theirKeys, mineKeys] : [mineKeys, theirKeys];
  const order = first.filter((key) => kept.has(key));
  const placed = new Set(order);
  second.forEach((key, index) => {
    if (!kept.has(key) || placed.has(key)) return;
    let position = -1;
    for (let before = index - 1; before >= 0 && position < 0; before--) if (placed.has(second[before]!)) position = order.indexOf(second[before]!) + 1;
    order.splice(position < 0 ? Math.min(index, order.length) : position, 0, key);
    placed.add(key);
  });
  return order.map((key) => kept.get(key));
};

const mergeList = (base: Json[], mine: Json[], theirs: Json[], depth: number): Json[] => {
  const ids = identities([base, mine, theirs]);
  if (ids) return mergeByKey(base, mine, theirs, ids, depth);
  if (base.length === mine.length && base.length === theirs.length) return base.map((item, index) => mergeValue(item, mine[index], theirs[index], depth + 1));
  return mergeByKey(base, mine, theirs, [contents(base), contents(mine), contents(theirs)], depth);
};

function mergeValue(base: Json, mine: Json, theirs: Json, depth: number): Json {
  if (same(mine, base)) return theirs;
  if (same(theirs, base) || depth > MAX_DEPTH) return mine;
  if (Number.isInteger(base) && Number.isInteger(mine) && Number.isInteger(theirs)) {
    const step = (mine as number) - (base as number);
    return Math.abs(step) === 1 ? (theirs as number) + step : mine;
  }
  if (Array.isArray(mine) && Array.isArray(theirs)) return mergeList(Array.isArray(base) ? base : [], mine, theirs, depth);
  if (isObject(mine) && isObject(theirs)) {
    const before = isObject(base) ? base : {};
    const out: Record<string, Json> = {};
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const merged = mergeValue(has(before, key) ? before[key] : undefined, has(mine, key) ? mine[key] : undefined, has(theirs, key) ? theirs[key] : undefined, depth + 1);
      if (merged !== undefined) Object.defineProperty(out, key, { value: merged, enumerable: true, configurable: true, writable: true });
    }
    return out;
  }
  return mine;
}

/**
 * One saved value two people changed from the same `base`: both changes are kept where they touch different items,
 * fields or list entries, a step of one on a whole number is added to the other's, and a true clash goes to `mine`,
 * the change that reached the server last. Two equal steps add up too (two votes at once are two votes), so `theirs`
 * must never be `mine` coming back.
 */
export const mergeSaved = (base: unknown, mine: unknown, theirs: unknown): unknown => mergeValue(base ?? undefined, mine ?? undefined, theirs ?? undefined, 0) ?? null;