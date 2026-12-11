// What a computer kept in its own store while no one was signed in (views, their data and saved
// values, Drive files) goes into the first account that signs in after it was made: at that sign-in,
// before anything reaches the network, the account takes every item no account has yet (and so its
// later changes made while signed out); no other account ever does. Copying follows at its own pace,
// for what this account took only. Which account took what, and which version its copy is at, is kept
// in the store itself (`imports`), so the import picks up where it left off on every signed-in start
// until everything has reached the account, and Delete data, which empties the store, forgets it too.
// A sign-in whose taking hasn't happened yet (the store not ready, or failing) is kept in this
// window's storage the moment it happens, and done for that account before any later one takes anything.
import { BackendClient, BackendRequestError } from "@stella/contracts/backend/client";
import { DRIVE_VERSIONS_MAX_PATHS } from "@stella/contracts/backend/drive";
import { putSignedUpload } from "@stella/contracts/request-deadline";
import type { IndexedView, IndexedViewSource, ViewLiveData } from "@stella/contracts/backend/view-index";
import type { ViewStorageState } from "@stella/contracts/backend/view-storage";
import type { LocalOwnerClaim, LocalOwnerHost, LocalOwnerImports } from "./local-owner-transport";

/** Where earlier versions kept what each account took, by `<subject>\0<viewId>` and `<subject>\1<path>`. */
const LEGACY_MARKS_KEY = "stella.localOwnerImport.v1";
/** Sign-ins whose taking hasn't happened yet, oldest first: who signed in and when. */
const PENDING_KEY = "stella.localOwnerImport.pending";
const READ_TIMEOUT_MS = 10_000;
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
const HOST_WAIT_MS = 2_000;
const HOST_WAIT_TRIES = 30;

type Claims = Map<string, { subject: string; mark: string }>;

type Imports = Required<Omit<LocalOwnerImports, "reserveAsOf">> & Pick<LocalOwnerImports, "reserveAsOf">;

type PendingSignIn = { subject: string; at: number };

const viewItem = (id: string) => `view:${id}`;
/** How earlier versions named a Drive file; the store moves such a name to the file at that path. */
const legacyDriveItem = (path: string) => `drive:${path}`;

/** The store's import operations, or null when the host is older than this UI. */
const importsOf = (owner: LocalOwnerHost): Imports | null => {
  const { imports } = owner;
  return imports.reserve && imports.checkpoint && imports.driveFiles ? (imports as Imports) : null;
};

const readLocal = <T,>(owner: LocalOwnerHost, view: string, args: unknown): Promise<T> =>
  new Promise((resolve, reject) => {
    let stop: (() => void) | null = null;
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      complete();
      queueMicrotask(() => stop?.());
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`${view} did not load.`))), READ_TIMEOUT_MS);
    stop = owner.watch(view, args, (frame) =>
      finish(() => (frame.t === "value" ? resolve(frame.value as T) : reject(new Error(frame.error.message)))),
    );
    if (settled) stop();
  });

const readPending = (): PendingSignIn[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is PendingSignIn =>
            !!entry && typeof entry.subject === "string" && entry.subject !== "" && Number.isFinite(entry.at),
        )
      : [];
  } catch {
    return [];
  }
};

const writePending = (pending: PendingSignIn[]): void => {
  try {
    if (pending.length === 0) localStorage.removeItem(PENDING_KEY);
    else localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch (error) {
    console.warn("[local-owner] Couldn't keep this sign-in for what this computer kept", error);
  }
};

/**
 * `subject` signed in at `at`: kept until it has taken what no account had by then. While the
 * latest waiting sign-in is the same account's, that one moves to `at` (nothing could be owed to
 * another account in between).
 */
const notePending = (subject: string, at: number): void => {
  const pending = readPending();
  const last = pending.at(-1);
  if (last?.subject === subject) {
    if (last.at < at) writePending([...pending.slice(0, -1), { subject, at }]);
    return;
  }
  writePending([...pending, { subject, at }]);
};

const donePending = (entry: PendingSignIn): void =>
  writePending(readPending().filter((other) => other.subject !== entry.subject || other.at !== entry.at));

const claimsOf = (list: LocalOwnerClaim[]): Claims =>
  new Map(list.map((claim) => [claim.item, { subject: claim.subject, mark: claim.mark }]));

/** Takes over what earlier versions kept in this window's storage, so nothing goes to a second account. */
const adoptLegacyMarks = async (imports: Imports): Promise<void> => {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(LEGACY_MARKS_KEY);
  } catch {
    return;
  }
  if (raw === null) return;
  let marks: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") marks = parsed as Record<string, unknown>;
  } catch {
    // Unreadable: nothing to take over.
  }
  for (const [key, mark] of Object.entries(marks)) {
    if (typeof mark !== "string") continue;
    const view = key.indexOf("\u0000");
    const drive = key.indexOf("\u0001");
    const split = view > 0 ? view : drive;
    if (split <= 0) continue;
    const subject = key.slice(0, split);
    const item = view > 0 ? viewItem(key.slice(split + 1)) : legacyDriveItem(key.slice(split + 1));
    await imports.claim(item, subject, mark);
  }
  try {
    localStorage.removeItem(LEGACY_MARKS_KEY);
  } catch {
    // It's only read once more.
  }
};

type Pass = {
  owner: LocalOwnerHost;
  imports: Imports;
  cloud: BackendClient;
  subject: string;
  claims: Claims;
  /** False once the account signed out or another signed in: the pass stops. */
  current: () => boolean;
  /** Set when something failed that another pass soon may get past. */
  retry: boolean;
  /** Cancels what is still out when the account changes. */
  signal: AbortSignal;
};

/** The backend asked to slow down: the pass ends and the next starts when it said. */
class SlowDown extends Error {
  constructor(readonly afterMs: number) {
    super("The account's backend asked to wait.");
  }
}

/**
 * One item's import. A failure the next try may get past (the network, the backend busy) asks
 * for another pass soon; one it won't (a refusal) waits for the next start. Either way the pass
 * goes on to the next item.
 */
const attempt = async <T,>(pass: Pass, what: string, work: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await work();
  } catch (error) {
    if (!pass.current()) throw error;
    if (error instanceof BackendRequestError && error.code === "RATE_LIMITED") throw new SlowDown(error.retryAfterMs ?? RETRY_FIRST_MS);
    console.warn(`[local-owner] ${what} didn't reach the account yet`, error);
    if (!(error instanceof BackendRequestError) || error.retryable) pass.retry = true;
    return undefined;
  }
};

const ours = (pass: Pass, item: string): boolean => pass.claims.get(item)?.subject === pass.subject;

const stillCurrent = (pass: Pass): void => {
  if (!pass.current()) throw new Error("The account changed.");
};

/** Records which version the account's copy is at. */
const settle = async (pass: Pass, item: string, mark: string): Promise<void> => {
  stillCurrent(pass);
  if (await pass.imports.checkpoint(item, pass.subject, mark)) pass.claims.set(item, { subject: pass.subject, mark });
};

/** Each view's newest version and live data, and its saved values as a seed (a key the account already has keeps the account's value). */
const importViews = async (pass: Pass): Promise<void> => {
  const { owner, cloud, subject } = pass;
  const views = await readLocal<IndexedView[]>(owner, "viewIndex.list", {});
  for (const listed of views) {
    if (!pass.current()) return;
    const item = viewItem(listed.id);
    if (!ours(pass, item)) continue;
    const held = pass.claims.get(item);
    await attempt(pass, `View ${listed.id}`, async () => {
      const [view, live, storage] = await Promise.all([
        readLocal<IndexedViewSource | null>(owner, "viewIndex.get", { id: listed.id }),
        readLocal<ViewLiveData | null>(owner, "viewIndex.data", { id: listed.id }),
        readLocal<ViewStorageState>(owner, "viewStorage.get", { viewId: listed.id }),
      ]);
      if (!view) return;
      const mark = `${view.version}:${live?.dataAt ?? 0}:${storage.seq}`;
      if (held?.mark === mark) return;
      stillCurrent(pass);
      const { signal } = pass;
      await cloud.call(
        "viewIndex.record",
        {
          conversationId: view.conversationId,
          filePath: view.filePath,
          slug: view.slug,
          title: view.title,
          source: view.source,
          ...(view.data !== undefined ? { data: view.data } : {}),
          createdAt: view.updatedAt,
          kind: view.kind,
        },
        { signal },
      );
      if (live) {
        stillCurrent(pass);
        await cloud.call(
          "viewIndex.setData",
          { conversationId: view.conversationId, slug: view.slug, data: live.data, createdAt: live.dataAt },
          { signal },
        );
      }
      const seed = Object.entries(storage.values).map(([key, value]) => ({ key, value }));
      if (seed.length > 0) {
        stillCurrent(pass);
        await cloud.call("viewStorage.write", { viewId: listed.id, changes: [], seed, owner: subject }, { signal });
      }
      await settle(pass, item, mark);
    });
  }
};

/**
 * Each Drive file this account took that it doesn't have at that path, streamed from disk at the
 * version listed: a file changed or replaced since waits for the next pass. A path the account
 * already has keeps the account's file, including one another device saves there mid-import:
 * the finalize is create-only, and a kept account file settles the item like an import.
 */
const importDrive = async (pass: Pass): Promise<void> => {
  const { owner, cloud } = pass;
  const files = await pass.imports.driveFiles();
  const pending = files.filter((file) => ours(pass, file.item) && pass.claims.get(file.item)?.mark !== file.version);
  for (let start = 0; start < pending.length; start += DRIVE_VERSIONS_MAX_PATHS) {
    if (!pass.current()) return;
    const batch = pending.slice(start, start + DRIVE_VERSIONS_MAX_PATHS);
    const accountHas = await attempt(pass, "The account's Drive", () =>
      cloud.read("drive.versions", { paths: batch.map((file) => file.path) }, { timeoutMs: 20_000, signal: pass.signal }),
    );
    if (!accountHas) continue;
    for (const file of batch) {
      if (!pass.current()) return;
      await attempt(pass, `Drive file ${file.path}`, async () => {
        stillCurrent(pass);
        if (accountHas[file.path] == null) {
          const body = await owner.driveBlob(file.path, file.version);
          if (!body) {
            pass.retry = true;
            return;
          }
          const { signal } = pass;
          stillCurrent(pass);
          const prepared = await cloud.call(
            "drive.prepareUpload",
            // Create-only from prepare on: the server holds this upload to it whatever happens later.
            { path: file.path, sizeBytes: body.size, contentType: file.contentType, ifAbsent: true },
            { signal },
          );
          stillCurrent(pass);
          const put = await putSignedUpload({ url: prepared.uploadUrl, body, contentType: prepared.contentType, signal });
          if (!put.ok) throw new Error(`${file.path} couldn't be uploaded (${put.status}).`);
          stillCurrent(pass);
          await cloud.call(
            "drive.finalizeUpload",
            {
              path: prepared.path,
              uploadId: prepared.uploadId,
              contentType: prepared.contentType,
              source: file.source,
              ifAbsent: true,
            },
            { signal },
          );
        }
        await settle(pass, file.item, file.version);
      });
    }
  }
};

export type LocalOwnerImportOptions = {
  /** This computer's own store, once the host has attached it. */
  owner: () => LocalOwnerHost | null;
  /** The account's backend, for this account only: its calls fail once another is signed in. */
  client: () => BackendClient;
  subject: string;
  /** Whether `subject` is still the one signed in. */
  current: () => boolean;
};

/**
 * Brings what this computer kept while no one was signed in into `subject`'s account, on every
 * signed-in start: first it takes, in the store and all at once, every item no account has yet;
 * then each view and Drive file it holds on its own (one that fails doesn't hold up the rest),
 * again later with backoff while any failed, until everything this account took is there. Returns
 * the stop (sign-out or another account).
 */
export const startLocalOwnerImport = (options: LocalOwnerImportOptions): (() => void) => {
  notePending(options.subject, Date.now());
  let stopped = false;
  let wake: (() => void) | null = null;
  const abort = new AbortController();
  const live = () => !stopped && options.current();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
    });
  void (async () => {
    let owner = options.owner();
    for (let tries = 0; !owner && tries < HOST_WAIT_TRIES && live(); tries += 1) {
      await sleep(HOST_WAIT_MS);
      owner = options.owner();
    }
    const imports = owner ? importsOf(owner) : null;
    if (owner && !imports) {
      console.warn("[local-owner] This computer's store is older than this window; what it kept waits for the next start.");
      return;
    }
    let delay = RETRY_FIRST_MS;
    while (owner && imports && live()) {
      let claims: Claims;
      try {
        await adoptLegacyMarks(imports);
        // Each sign-in still waiting takes what was there when it happened, in order, before this
        // account takes anything; while one can't, none after it does. Only a store that says it
        // kept to the sign-in's time takes for one: with any other, the only sign-in it may take
        // for is this one, when no other waits (everything unclaimed now is this account's).
        const pending = readPending();
        for (const [index, entry] of pending.entries()) {
          if (!live()) return;
          if (!imports.reserveAsOf) {
            if (index === pending.length - 1 && entry.subject === options.subject) break;
            console.warn("[local-owner] An earlier sign-in waits for this computer's store to be updated; nothing is taken until then.");
            return;
          }
          const taken = await imports.reserveAsOf(entry.subject, entry.at);
          if (taken?.asOf !== entry.at) {
            console.warn("[local-owner] This computer's store didn't keep to an earlier sign-in's time; nothing is taken until it does.");
            return;
          }
          donePending(entry);
        }
        if (!live()) return;
        claims = claimsOf(await imports.reserve(options.subject));
        if (!imports.reserveAsOf) {
          const own = pending.at(-1);
          if (own) donePending(own);
        }
        if (!live()) return;
      } catch (error) {
        if (!live()) return;
        console.warn("[local-owner] Couldn't take what this computer kept while signed out yet", error);
        await sleep(delay);
        delay = Math.min(RETRY_MAX_MS, delay * 2);
        continue;
      }
      const cloud = options.client();
      let next: number | null = null;
      try {
        const pass: Pass = {
          owner,
          imports,
          cloud,
          subject: options.subject,
          claims,
          current: live,
          retry: false,
          signal: abort.signal,
        };
        await importViews(pass);
        await importDrive(pass);
        if (pass.retry) next = delay;
      } catch (error) {
        if (error instanceof SlowDown) next = Math.max(error.afterMs, 1_000);
        else if (live()) {
          console.warn("[local-owner] What this computer kept while signed out didn't reach the account yet", error);
          next = delay;
        }
      } finally {
        cloud.dispose();
      }
      if (next === null || !live()) return;
      await sleep(next);
      delay = Math.min(RETRY_MAX_MS, delay * 2);
    }
  })();
  return () => {
    stopped = true;
    abort.abort(new Error("The account changed."));
    wake?.();
  };
};
