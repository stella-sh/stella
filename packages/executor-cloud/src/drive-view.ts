import net from "node:net";
import { readFile } from "node:fs/promises";
import * as Effect from "effect/Effect";
import { WORLD_ROOT } from "./workspace-paths.js";

/**
 * The user's whole Drive at a task's `/workspace/world/drive`: a filesystem the container mounts at boot
 * (`stella-saves-fs drive`, workers/cloud-builder/saves-fs/drive.go) that lists the Drive a folder at a time and
 * fetches a file the first time something opens it. What the task changes lives in the store (`DRIVE_VIEW_FILES`),
 * which this turn saves like any drive folder; what it deletes from the Drive is in the daemon's journal.
 *
 * The daemon reaches the Drive only through a running turn: the executor attaches to its control socket and relays
 * the view's two calls (and nothing else) through the turn broker.
 */
export const DRIVE_VIEW_ROOT = `${WORLD_ROOT}/drive`;
export const DRIVE_VIEW_STORE = "/workspace/.stella-drive";
export const DRIVE_VIEW_FILES = `${DRIVE_VIEW_STORE}/files`;
export const DRIVE_VIEW_CONTROL = "/run/stella-drive/control.sock";
export const DRIVE_VIEW_FS_TYPE = "fuse.stella-drive";
/** The daemon's own user (sandbox-drive-view.ts): the store's files are its, out of the task's reach. */
export const DRIVE_VIEW_DAEMON_ID = 42_425;
/** The only broker routes the daemon may have relayed (turn-credential-broker TURN_BROKER_DRIVE_PATHS tree/locate). */
export const DRIVE_VIEW_ROUTES: ReadonlySet<string> = new Set(["/api/cloud/drive/tree", "/api/cloud/drive/locate"]);

const CALL_TIMEOUT_MS = 60_000;
const ATTACH_TIMEOUT_MS = 5_000;

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

/** `run`'s answer, or `late`'s once `ms` pass first. */
const within = <T>(run: () => Promise<T>, ms: number, late: () => T): Promise<T> =>
  Effect.runPromise(
    Effect.raceFirst(
      Effect.tryPromise({ try: run, catch: asError }),
      Effect.sleep(ms).pipe(Effect.flatMap(() => Effect.try({ try: late, catch: asError }))),
    ),
  );

/** Whether the view is mounted; throws when the mount table can't be read (no proof either way). */
export const driveViewMounted = async (mountsFile = "/proc/self/mounts"): Promise<boolean> => {
  const mounts = await readFile(mountsFile, "utf8");
  return mounts
    .split("\n")
    .some((line) => {
      const fields = line.split(" ");
      return fields[1] === DRIVE_VIEW_ROOT && fields[2] === DRIVE_VIEW_FS_TYPE;
    });
};

export type DriveViewBase = { updatedAt: number; size: number; sha?: string };

export type DriveViewJournal = {
  /** Store files copied up from the Drive: the version each replaces when saved. */
  bases: Record<string, DriveViewBase>;
  /** Drive files the task deleted, with the version it saw. */
  deletions: Record<string, number>;
  /** Deletions that are a rename's source, by source: each waits until its destination's bytes are in the Drive. */
  moves: Record<string, string>;
};

export type DriveViewFile = { path: string; size: number; updatedAt: number; inStore: boolean };

export type DriveViewLink = {
  journal(): Promise<DriveViewJournal>;
  /** After a save: drop the store copies now in the Drive (if unchanged since read) and the answered deletions. */
  settle(args: {
    evict: Array<{ path: string; ino: number; size: number; mtimeMs: number; ctimeMs: number }>;
    finished: string[];
  }): Promise<{ evicted: string[] }>;
  /** What the view shows at these paths (files only). */
  stat(paths: readonly string[]): Promise<DriveViewFile[]>;
  close(): void;
};

type Post = (route: string, body: unknown) => Promise<Response>;

/** Attaches this turn to the Drive view; null when it can't (the turn then reports the view unavailable). */
export const attachDriveView = async (
  post: Post,
  turnId: string,
  socketPath = DRIVE_VIEW_CONTROL,
): Promise<DriveViewLink | null> => {
  const socket = net.connect(socketPath);
  socket.setNoDelay(true);
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let next = 0;
  let closed = false;
  let attached: (() => void) | undefined;
  const send = (value: unknown): void => {
    if (!closed && !socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
  };
  const fail = (error: Error): void => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    socket.destroy();
  };
  const relay = async (id: string, route: unknown, body: unknown): Promise<void> => {
    if (typeof route !== "string" || !DRIVE_VIEW_ROUTES.has(route)) {
      send({ t: "reply", id, status: 403, text: "" });
      return;
    }
    try {
      // The broker serves a call for the turn it names.
      const response = await post(route, { ...(body && typeof body === "object" ? body : {}), turnId });
      send({ t: "reply", id, status: response.status, text: await response.text() });
    } catch (error) {
      send({ t: "reply", id, status: 502, text: error instanceof Error ? error.message : String(error) });
    }
  };
  let buffered = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      let message: { t?: unknown; id?: unknown; route?: unknown; body?: unknown; ok?: unknown; value?: unknown; error?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (message.t === "attached") attached?.();
      else if (message.t === "rpc" && typeof message.id === "string") void relay(message.id, message.route, message.body);
      else if (message.t === "result" && typeof message.id === "string") {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (!entry) continue;
        if (message.ok === true) entry.resolve(message.value);
        else entry.reject(new Error(typeof message.error === "string" ? message.error : "the Drive view refused"));
      }
    }
  });
  socket.on("error", (error) => fail(error));
  socket.on("close", () => fail(new Error("The Drive view closed.")));
  const ready = await within(
    () =>
      new Promise<boolean>((resolve) => {
        attached = () => resolve(true);
        socket.once("connect", () => send({ t: "attach" }));
        socket.once("error", () => resolve(false));
      }),
    ATTACH_TIMEOUT_MS,
    () => false,
  ).catch(() => false);
  if (!ready) {
    fail(new Error("The Drive view did not attach."));
    return null;
  }
  const call = (op: string, args: unknown): Promise<unknown> => {
    next += 1;
    const id = `e${next}`;
    return within(
      () =>
        new Promise<unknown>((resolve, reject) => {
          if (closed) {
            reject(new Error("The Drive view closed."));
            return;
          }
          pending.set(id, { resolve, reject });
          send({ t: "call", id, op, args });
        }),
      CALL_TIMEOUT_MS,
      () => {
        pending.delete(id);
        throw new Error(`The Drive view did not answer ${op}.`);
      },
    );
  };
  return {
    journal: async () => {
      const value = (await call("journal", {})) as Partial<DriveViewJournal> | null;
      return { bases: value?.bases ?? {}, deletions: value?.deletions ?? {}, moves: value?.moves ?? {} };
    },
    settle: async (args) => {
      const value = (await call("settle", args)) as { evicted?: string[] } | null;
      return { evicted: value?.evicted ?? [] };
    },
    stat: async (paths) => {
      const value = (await call("stat", { paths })) as { files?: DriveViewFile[] } | null;
      return value?.files ?? [];
    },
    close: () => fail(new Error("The turn ended.")),
  };
};