import fs from "fs";
import path from "path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import { ensurePrivateDirSync } from "../shared/private-fs";
import {
  UI_STATE_FILE_NAME,
  type UiStateChanges,
  type UiStateSnapshot,
} from "@stella/contracts/ui-state";

const FLUSH_DEBOUNCE_MS = 150;
const FLUSH_RETRY_MAX_MS = 30_000;
const WATCH_DEBOUNCE_MS = 50;
const PRIVATE_FILE_MODE = 0o600;

const uiStateRuntime = ManagedRuntime.make(Layer.empty);

const runStore = <A, E>(effect: Effect.Effect<A, E>): A => {
  const exit = uiStateRuntime.runSyncExit(effect);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw Cause.squash(exit.cause);
};

/** The file's state, an empty map only when there is no file, or null when it exists but can't be read now. */
const readUiStateFile = (filePath: string): Map<string, string> | null => {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return new Map();
    console.warn(
      "[ui-state] Could not read ui-state.json; keeping it and what's in memory:",
      (error as Error).message,
    );
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return new Map();
    }
    const state = new Map<string, string>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        state.set(key, value);
      }
    }
    return state;
  } catch {
    return new Map();
  }
};

type StoreCore = {
  snapshot: () => UiStateSnapshot;
  get: (key: string) => string | null;
  apply: (changes: UiStateChanges) => UiStateChanges;
  clear: () => UiStateChanges;
  onExternalChange: (listener: (changes: UiStateChanges) => void) => () => void;
  flushSync: () => void;
  dispose: () => void;
};

const makeCore = Effect.fn("UiStateStore.make")(function* (
  stellaDataDir: string,
) {
  const filePath = path.join(stellaDataDir, UI_STATE_FILE_NAME);
  yield* Effect.sync(() => ensurePrivateDirSync(path.dirname(filePath)));
  const memory = yield* Effect.sync(() => readUiStateFile(filePath) ?? new Map<string, string>());

  const pending = new Map<string, string | null>();
  const listeners = new Set<(changes: UiStateChanges) => void>();
  let pendingClear = false;
  let failedFlushes = 0;
  let disposed = false;
  let flushFiber: Fiber.Fiber<void> | null = null;
  let watchFiber: Fiber.Fiber<void> | null = null;

  const scope = Scope.makeUnsafe();

  const reconcileMemory = (next: Map<string, string>) => {
    const changes: UiStateChanges = {};
    for (const [key, value] of next) {
      if (memory.get(key) !== value) {
        changes[key] = value;
      }
    }
    for (const key of memory.keys()) {
      if (!next.has(key)) {
        changes[key] = null;
      }
    }
    if (Object.keys(changes).length === 0) return;

    for (const [key, value] of Object.entries(changes)) {
      if (value === null) {
        memory.delete(key);
      } else {
        memory.set(key, value);
      }
    }
    for (const listener of listeners) {
      try {
        listener(changes);
      } catch (error) {
        console.warn(
          "[ui-state] Change listener failed:",
          (error as Error).message,
        );
      }
    }
  };

  const mergePendingOntoDisk = (): Map<string, string> | null => {
    const next = pendingClear
      ? new Map<string, string>()
      : readUiStateFile(filePath);
    if (!next) return null;
    for (const [key, value] of pending) {
      if (value === null) {
        next.delete(key);
      } else {
        next.set(key, value);
      }
    }
    return next;
  };

  const writeAtomic = (state: Map<string, string>) =>
    Effect.try({
      try: () => {
        const tmpPath = `${filePath}.${process.pid}.${Math.random()
          .toString(36)
          .slice(2)}.tmp`;
        const body = JSON.stringify(Object.fromEntries(state), null, 2);
        fs.writeFileSync(tmpPath, body, {
          encoding: "utf-8",
          mode: PRIVATE_FILE_MODE,
        });
        try {
          fs.renameSync(tmpPath, filePath);
        } catch (error) {
          fs.rmSync(tmpPath, { force: true });
          throw error;
        }
      },
      catch: (error) => error,
    });

  const flushEffect = Effect.fn("UiStateStore.flush")(function* () {
    const next = yield* Effect.sync(mergePendingOntoDisk);
    if (!next) {
      failedFlushes += 1;
      scheduleFlush();
      return;
    }
    const wrote = yield* writeAtomic(next).pipe(
      Effect.map(() => true),
      Effect.catch((error) =>
        Effect.sync(() => {
          console.warn(
            "[ui-state] Failed to persist ui-state.json:",
            (error as Error).message,
          );
          return false;
        }),
      ),
    );
    if (!wrote) {
      failedFlushes += 1;
      scheduleFlush();
      return;
    }
    failedFlushes = 0;
    pending.clear();
    pendingClear = false;
    yield* Effect.sync(() => reconcileMemory(next));
  });

  const scheduleFlush = () => {
    if (flushFiber || disposed) return;
    const delay = Math.min(
      FLUSH_RETRY_MAX_MS,
      FLUSH_DEBOUNCE_MS * 2 ** Math.min(failedFlushes, 10),
    );
    flushFiber = uiStateRuntime.runFork(
      Effect.gen(function* () {
        yield* Effect.sleep(delay);
        flushFiber = null;
        yield* flushEffect();
      }),
    );
  };

  const watchReadEffect = Effect.fn("UiStateStore.watchRead")(function* () {
    const next = yield* Effect.sync(mergePendingOntoDisk);
    if (next) yield* Effect.sync(() => reconcileMemory(next));
  });

  const scheduleWatchRead = () => {
    if (watchFiber || disposed) return;
    watchFiber = uiStateRuntime.runFork(
      Effect.gen(function* () {
        yield* Effect.sleep(WATCH_DEBOUNCE_MS);
        watchFiber = null;
        yield* watchReadEffect();
      }),
    );
  };

  // Atomic renames replace the inode, which silently kills direct file watches on
  // some platforms, and Bun's fs.watch reports a rename only under the source tmp
  // name (`ui-state.json.<pid>….tmp`), never the destination.
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      try {
        return fs.watch(path.dirname(filePath), (_event, filename) => {
          if (filename && !filename.startsWith(UI_STATE_FILE_NAME)) return;
          scheduleWatchRead();
        });
      } catch (error) {
        console.warn(
          "[ui-state] File watcher unavailable; falling back to polling only:",
          (error as Error).message,
        );
        return null;
      }
    }),
    (watcher) => Effect.sync(() => watcher?.close()),
  ).pipe(Scope.provide(scope));

  // FSEvents/inotify can silently drop or coalesce events. fs.watchFile's
  // `persistent: false` stat timer never holds the process open.
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      fs.watchFile(
        filePath,
        { interval: 1_000, persistent: false },
        (curr, prev) => {
          if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) {
            scheduleWatchRead();
          }
        },
      );
    }),
    () => Effect.sync(() => fs.unwatchFile(filePath)),
  ).pipe(Scope.provide(scope));

  const flushSync = () => {
    const fiber = flushFiber;
    if (fiber) {
      flushFiber = null;
      fiber.interruptUnsafe();
    }
    if (!pendingClear && pending.size === 0) return;
    runStore(flushEffect());
  };

  const core: StoreCore = {
    snapshot: () => Object.fromEntries(memory),
    get: (key) => memory.get(key) ?? null,
    apply: (changes) => {
      const applied: UiStateChanges = {};
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) {
          if (!memory.has(key)) continue;
          memory.delete(key);
        } else {
          if (memory.get(key) === value) continue;
          memory.set(key, value);
        }
        pending.set(key, value);
        applied[key] = value;
      }
      if (Object.keys(applied).length > 0) {
        scheduleFlush();
      }
      return applied;
    },
    clear: () => {
      const removed: UiStateChanges = {};
      for (const key of memory.keys()) {
        removed[key] = null;
      }
      memory.clear();
      pending.clear();
      pendingClear = true;
      scheduleFlush();
      return removed;
    },
    onExternalChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flushSync,
    dispose: () => {
      disposed = true;
      flushSync();
      const fiber = watchFiber;
      if (fiber) {
        watchFiber = null;
        fiber.interruptUnsafe();
      }
      runStore(Scope.close(scope, Exit.void));
      listeners.clear();
    },
  };
  return core;
});

export class UiStateStore {
  private readonly core: StoreCore;

  constructor(stellaDataDir: string) {
    this.core = runStore(makeCore(stellaDataDir));
  }

  snapshot(): UiStateSnapshot {
    return this.core.snapshot();
  }

  get(key: string): string | null {
    return this.core.get(key);
  }

  apply(changes: UiStateChanges): UiStateChanges {
    return this.core.apply(changes);
  }

  clear(): UiStateChanges {
    return this.core.clear();
  }

  onExternalChange(listener: (changes: UiStateChanges) => void): () => void {
    return this.core.onExternalChange(listener);
  }

  flushSync(): void {
    this.core.flushSync();
  }

  dispose(): void {
    this.core.dispose();
  }
}
