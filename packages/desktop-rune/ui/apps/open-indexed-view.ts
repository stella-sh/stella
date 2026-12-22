import { indexedViewKind, type IndexedView, type IndexedViewSource } from "@stella/contracts/backend/view-index";
import { alwaysOnIsActive } from "@stella/contracts/always-on-status";
import { backendClient, readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { noteIndexedViewPath } from "@/features/workspace-display/recently-opened";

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

class AccountEpochChangedError extends Error {
  readonly code = "ACCOUNT_EPOCH_CHANGED";
  readonly fromEpoch: number;
  constructor(fromEpoch: number) {
    super("Account changed while opening view.");
    this.fromEpoch = fromEpoch;
  }
}

const isAccountEpochChanged = (error: unknown): error is AccountEpochChangedError =>
  error instanceof AccountEpochChangedError ||
  (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ACCOUNT_EPOCH_CHANGED");

const resetFollowed = () => {
  for (const [, entry] of followed) {
    try {
      entry.stop();
    } catch {}
    const err = new AccountEpochChangedError(entry.epoch);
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
              details: { indexed: true, filePath: view.filePath, slug: view.slug, title: view.title, source: view.source, kind: indexedViewKind(view), createdAt: view.updatedAt, ...(view.data !== undefined ? { data: view.data } : {}) },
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
      if (error.retryable) return;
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

export async function followIndexedView(view: IndexedView, retriesLeft = 2): Promise<IndexedViewSource> {
  const epoch = readBackendAccountEpoch();
  const entry = ensureFollow(view.id, epoch);
  let latest = entry.latest;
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
      // An optimistic open still needs the live source after the waiter times out.
      evictIdleFollowed();
      if (isAccountEpochChanged(error) && retriesLeft > 0 && (error.fromEpoch === 0 || readBackendAccountEpoch() > error.fromEpoch)) {
        return followIndexedView(view, retriesLeft - 1);
      }
      throw error;
    }
  }
  if (!latest) {
    dropFollowed(view.id, entry);
    throw new Error("This view isn't in your Apps any more.");
  }
  offer(latest);
  return latest;
}

export function noteIndexedViewOpened(view: IndexedView): void {
  if (indexedViewKind(view) !== "app") return;
  void backendClient
    .read("alwaysOn.status", {}, { timeoutMs: 10_000 })
    .then(async (status) => {
      if (alwaysOnIsActive(status)) await backendClient.call("alwaysOn.noteOutcome", { event: "appOpened", id: view.id });
    })
    .catch(() => undefined);
}

export function prefetchIndexedView(view: IndexedView): void {
  const epoch = readBackendAccountEpoch();
  const entry = ensureFollow(view.id, epoch);
  if (entry.latest) offer(entry.latest);
}

export async function openIndexedView(view: IndexedView): Promise<void> {
  // Optimistic frame-1 open when filePath is already known; followIndexedView streams any newer source in the background.
  if (view.filePath) {
    noteIndexedViewPath(view.filePath, view.id);
    openDisplayPayloadTab({ kind: "canvas-html", filePath: view.filePath, title: view.title, createdAt: view.createdAt });
    noteIndexedViewOpened(view);
    void followIndexedView(view)
      .then((latest) => {
        if (latest.filePath && latest.filePath !== view.filePath) {
          noteIndexedViewPath(latest.filePath, view.id);
          openDisplayPayloadTab({ kind: "canvas-html", filePath: latest.filePath, title: latest.title, createdAt: latest.createdAt });
        }
      })
      .catch(() => undefined);
    return;
  }
  const latest = await followIndexedView(view);
  noteIndexedViewPath(latest.filePath, view.id);
  openDisplayPayloadTab({ kind: "canvas-html", filePath: latest.filePath, title: latest.title, createdAt: latest.createdAt });
  noteIndexedViewOpened(view);
}
