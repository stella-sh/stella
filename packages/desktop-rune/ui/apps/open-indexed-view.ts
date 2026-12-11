// Opens a view from the Apps list: its newest version comes from the account's view index
// (owner-store `viewIndex.get`), is handed to the views host the way a conversation's `view` call
// is, under its conversation so its storage syncs as in the chat, and opens in the panel. The host
// runs the local file when this computer has it, else this source. While the app runs, newer
// versions keep arriving from the index and swap in.
import type { IndexedView, IndexedViewSource } from "@stella/contracts/backend/view-index";
import { backendClient, readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";

/** How many opened views keep following the index at once; the oldest idle one stops first. */
const MAX_FOLLOWED = 12;
type Waiter = {
  minVersion: number;
  minUpdatedAt: number;
  resolve: (v: IndexedViewSource | null) => void;
  reject: (err: unknown) => void;
};
type Followed = {
  epoch: number;
  stop: () => void;
  latest: IndexedViewSource | null;
  settled: boolean;
  waiters: Waiter[];
};
const followed = new Map<string, Followed>();

const resetFollowed = () => {
  for (const [, entry] of followed) {
    try {
      entry.stop();
    } catch {}
    const err = new Error("Account changed while opening view.");
    for (const w of entry.waiters.splice(0)) w.reject(err);
  }
  followed.clear();
};

subscribeBackendAccount(resetFollowed);

const qualifies = (view: IndexedViewSource | null, minVersion: number, minUpdatedAt: number): view is IndexedViewSource =>
  view !== null && view.version >= minVersion && view.updatedAt >= minUpdatedAt;

const offer = (view: IndexedViewSource) => {
  globalThis.stella.views?.offerMessages(
    [
      {
        toolEvents: [
          {
            type: "tool_result",
            timestamp: view.updatedAt,
            payload: {
              toolName: "view",
              details: { filePath: view.filePath, slug: view.slug, title: view.title, source: view.source, createdAt: view.updatedAt, ...(view.data !== undefined ? { data: view.data } : {}) },
            },
          },
        ],
      },
    ],
    view.conversationId,
  );
};

const evictIdleFollowed = (protectId?: string) => {
  if (followed.size <= MAX_FOLLOWED) return;
  for (const [id, rec] of followed) {
    if (followed.size <= MAX_FOLLOWED) break;
    // Never evict the active target or any entry with an in-flight open waiter.
    if (id === protectId || rec.waiters.length > 0) continue;
    followed.delete(id);
    rec.stop();
  }
};

const touchFollowed = (id: string, entry: Followed) => {
  followed.delete(id);
  followed.set(id, entry);
  evictIdleFollowed(id);
};

const dropFollowed = (id: string, entry: Followed) => {
  if (followed.get(id) === entry) {
    followed.delete(id);
    entry.stop();
  }
};

const ensureFollow = (id: string, epoch: number): Followed => {
  const existing = followed.get(id);
  if (existing && existing.epoch === epoch) {
    touchFollowed(id, existing);
    return existing;
  }
  if (existing) dropFollowed(id, existing);
  let dropped = false;
  const entry: Followed = {
    epoch,
    stop: () => {
      dropped = true;
    },
    latest: null,
    settled: false,
    waiters: [],
  };
  // Register before `watch` so a synchronous local-store emission sees `followed.get(id) === entry`.
  followed.set(id, entry);
  const stop = backendClient.watch(
    "viewIndex.get",
    { id },
    (view) => {
      if (followed.get(id) !== entry) return;
      entry.latest = view ?? null;
      entry.settled = true;
      if (view) offer(view);
      if (entry.waiters.length) {
        const remaining: Waiter[] = [];
        for (const w of entry.waiters) {
          if (entry.latest === null || qualifies(entry.latest, w.minVersion, w.minUpdatedAt)) {
            w.resolve(entry.latest);
          } else {
            remaining.push(w);
          }
        }
        entry.waiters = remaining;
      }
      if (entry.latest === null && entry.waiters.length === 0) dropFollowed(id, entry);
      else evictIdleFollowed(id);
    },
    (error) => {
      if (followed.get(id) !== entry) return;
      // Invalidate on watch error so stale cached source is never served after a transport/auth failure.
      dropFollowed(id, entry);
      for (const w of entry.waiters.splice(0)) w.reject(error);
    },
  );
  if (dropped) {
    stop();
  } else {
    entry.stop = stop;
    evictIdleFollowed(id);
  }
  return entry;
};

export async function openIndexedView(view: IndexedView): Promise<void> {
  const epoch = readBackendAccountEpoch();
  const entry = ensureFollow(view.id, epoch);
  let latest = entry.latest;
  // Reuse the live-watched snapshot immediately only when it matches this account epoch and listed version.
  if (!qualifies(latest, view.version, view.updatedAt)) {
    if (entry.settled && latest === null) {
      dropFollowed(view.id, entry);
      throw new Error("This view isn't in your Apps any more.");
    }
    try {
      latest = await new Promise<IndexedViewSource | null>((resolve, reject) => {
        const waiter: Waiter = {
          minVersion: view.version,
          minUpdatedAt: view.updatedAt,
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        };
        const timer = setTimeout(() => {
          const idx = entry.waiters.indexOf(waiter);
          if (idx >= 0) entry.waiters.splice(idx, 1);
          reject(new Error("Timed out opening view."));
        }, 15_000);
        entry.waiters.push(waiter);
      });
    } catch (error) {
      if (!entry.settled && entry.waiters.length === 0) dropFollowed(view.id, entry);
      else evictIdleFollowed();
      throw error;
    }
  }
  if (!latest) {
    dropFollowed(view.id, entry);
    throw new Error("This view isn't in your Apps any more.");
  }
  offer(latest);
  openDisplayPayloadTab({ kind: "canvas-html", filePath: latest.filePath, title: latest.title, createdAt: latest.createdAt });
}
