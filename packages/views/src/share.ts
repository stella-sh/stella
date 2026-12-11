// A view posts its whole tree as fresh JSON on every render, so to a renderer every node is new
// and its memoised subtrees redraw anyway. `shareTree` gives the next tree back with every part
// that didn't change replaced by the same object from the last tree: a renderer that memoises on
// node identity (desktop's ViewNodeView, `centreViewContent`'s cache) then redraws only what did.
// Pure, shared by every platform.
import type { ViewChild, ViewNode } from "./protocol";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const keyOf = (child: unknown): string | number | undefined => (isObject(child) && !Array.isArray(child) ? (child as ViewNode).k : undefined);

/** `next`'s items, each shared with the item of `prev` it continues: the same key, else the same place. */
function shareArray(prev: readonly unknown[], next: unknown[]): unknown[] {
  const nLen = next.length;
  const pLen = prev.length;
  // Fast path for flat primitive arrays (e.g. compact canvas integer streams, rowKeys): zero allocations when equal.
  if (nLen === pLen && nLen > 0 && typeof prev[0] !== "object" && typeof next[0] !== "object") {
    let i = 0;
    for (; i < nLen; i++) {
      const a = prev[i];
      const b = next[i];
      if (a === b) continue;
      if (typeof a === "object" || typeof b === "object") break;
      // Primitive mismatch — still need to check if later elements are objects, or return `next` directly.
      let anyObj = false;
      for (let j = i + 1; j < nLen; j++) {
        if (typeof prev[j] === "object" || typeof next[j] === "object") {
          anyObj = true;
          break;
        }
      }
      if (!anyObj) return next;
      break;
    }
    if (i === nLen) return prev as unknown[];
  }
  let byKey: Map<string | number, unknown> | null = null;
  for (let i = 0; i < pLen; i++) {
    const item = prev[i];
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const k = (item as ViewNode).k;
      if (k !== undefined) (byKey ??= new Map()).set(k, item);
    }
  }
  let out: unknown[] | null = pLen === nLen ? null : new Array<unknown>(nLen);
  for (let i = 0; i < nLen; i++) {
    const item = next[i];
    const k = keyOf(item);
    const prevAt = i < pLen ? prev[i] : undefined;
    const before = k !== undefined ? byKey?.get(k) : keyOf(prevAt) === undefined ? prevAt : undefined;
    const shared = before === undefined ? item : share(before, item);
    if (out !== null) {
      out[i] = shared;
    } else if (shared !== prevAt) {
      out = new Array<unknown>(nLen);
      for (let j = 0; j < i; j++) out[j] = prev[j];
      out[i] = shared;
    }
  }
  return out === null ? (prev as unknown[]) : out;
}

function shareObject(prev: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  let count = 0;
  for (const key in next) {
    count++;
    const nextVal = next[key];
    if (key in prev) {
      const prevVal = prev[key];
      const shared = prevVal === nextVal ? prevVal : share(prevVal, nextVal);
      if (out !== null) {
        out[key] = shared;
      } else if (shared !== prevVal) {
        out = {};
        for (const prior in next) {
          if (prior === key) break;
          out[prior] = prev[prior];
        }
        out[key] = shared;
      }
    } else {
      if (out === null) {
        out = {};
        for (const prior in next) {
          if (prior === key) break;
          out[prior] = prev[prior];
        }
      }
      out[key] = nextVal;
    }
  }
  if (out === null) {
    for (const _ in prev) count--;
    if (count === 0) return prev;
    out = {};
    for (const key in next) out[key] = prev[key];
  }
  return out;
}

function share(prev: unknown, next: unknown): unknown {
  if (prev === next) return prev;
  if (!isObject(prev) || !isObject(next)) return next;
  const prevArray = Array.isArray(prev);
  if (prevArray !== Array.isArray(next)) return next;
  if (prevArray) return shareArray(prev as unknown as unknown[], next as unknown as unknown[]);
  // A node that became a different kind of node isn't the same node.
  if ((prev as { t?: unknown }).t !== (next as { t?: unknown }).t) return next;
  return shareObject(prev, next);
}

/** `next`, with every subtree equal to its counterpart in `prev` being that same object. */
export function shareTree(prev: ViewChild | null, next: ViewChild | null): ViewChild | null {
  if (prev === null || next === null) return next;
  return share(prev, next) as ViewChild;
}
