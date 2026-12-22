import { useSyncExternalStore } from "react";
import { viewLiveKey } from "@stella/views/paths";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { backendClient, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { openOwnViewDriveLink } from "./view-drive-links";
import type { OpenViewDrive } from "./ViewRenderer";

/** The view index's conversation for Views and Apps taken from someone's shared link (main's SHARED_VIEWS_CONVERSATION). */
const SHARED_VIEWS_CONVERSATION = "shared";
/** How long a Drive picture or link waits for the lists of taken Views before it is refused. */
const SETTLE_MS = 10_000;

/**
 * Whether a View or App may reach this account's Drive (open `stella://drive/…` links, show Drive pictures). Views Stella
 * made for the person may; a View or App taken from someone's shared link never does (the person ran a stranger's code,
 * which must not see their files), nor does an App other people use through a link (what they typed could name a file). Taken ones are known from two lists: this computer's (main's shared-views.json, the
 * ones taken here) and the view index's "shared" conversation (taken on any of the account's devices). Until both have
 * answered, nothing reaches Drive.
 */
const taken = new Set<string>();
let localSettled = false;
let indexSettled = false;
let indexedOwn = new Set<string>();
const indexedByIdentity = new Map<string, IndexedView>();
let indexTaken = new Set<string>();
let indexStop: (() => void) | null = null;
let version = 0;
const listeners = new Set<() => void>();
const waiters = new Set<() => void>();

const changed = () => {
  version += 1;
  for (const listener of [...listeners]) listener();
  if (settled()) for (const wake of [...waiters]) wake();
};

const settled = () => localSettled && indexSettled;

const isTaken = (filePath: string) => taken.has(filePath) || indexTaken.has(filePath);

let started = false;
const start = () => {
  if (started) return;
  started = true;
  const local = window.desktop?.sharedViews?.taken;
  if (!local) localSettled = true;
  else
    void Promise.resolve(local()).then(
      (files) => {
        for (const file of Array.isArray(files) ? files : []) if (typeof file === "string") taken.add(file);
        localSettled = true;
        changed();
      },
      () => {
        // Main couldn't say: every View stays away from Drive rather than guessing.
      },
    );
  followIndex();
  subscribeBackendAccount(() => {
    indexStop?.();
    indexStop = null;
    indexSettled = false;
    indexedOwn.clear();
    indexedByIdentity.clear();
    indexTaken = new Set();
    changed();
    followIndex();
  });
};

const followIndex = () => {
  let stopped = false;
  const stop = backendClient.watch(
    "viewIndex.list",
    {},
    (views: IndexedView[] | null) => {
      if (stopped) return;
      const next = new Set<string>();
      indexedOwn = new Set();
      indexedByIdentity.clear();
      for (const view of views ?? []) {
        if (!view.filePath) continue;
        if (view.conversationId === SHARED_VIEWS_CONVERSATION) next.add(view.filePath);
        else {
          indexedOwn.add(view.filePath);
          indexedByIdentity.set(viewLiveKey(view.filePath), view);
        }
      }
      indexTaken = next;
      indexSettled = true;
      changed();
    },
    () => {
      if (stopped) return;
      indexedOwn.clear();
      indexedByIdentity.clear();
      // No account index to read (signed out): only this computer's own list says what was taken.
      indexSettled = true;
      changed();
    },
  );
  indexStop = () => {
    stopped = true;
    stop();
  };
};

/** A View just taken from a link on this computer (before it first opens): it never reaches Drive. */
export const noteTakenSharedView = (filePath: string): void => {
  if (taken.has(filePath)) return;
  taken.add(filePath);
  changed();
};

const allowedNow = (filePath: string): boolean => {
  start();
  return settled() && !isTaken(filePath) && !globalThis.stella.views?.syncState(filePath)?.guests;
};

const allowed = async (filePath: string): Promise<boolean> => {
  start();
  if (!settled()) {
    await new Promise<void>((resolve) => {
      const wake = () => {
        waiters.delete(wake);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(wake, SETTLE_MS);
      waiters.add(wake);
    });
  }
  return allowedNow(filePath);
};

/** What one View's page may do with Drive: open a file the person pressed, and whether it may now (or once the lists answer). */
export type ViewDriveGrant = {
  open: OpenViewDrive;
  allowed(): Promise<boolean>;
  allowedNow(): boolean;
  /** Serve private media and bundles only after the account index positively identifies this as an owned document. */
  indexedOwner(): boolean;
};

const grants = new Map<string, ViewDriveGrant>();

/** The Drive grant for a View on the owner's own surfaces (the tab, the chat card, the tool's picture), by its file. */
export const ownViewDrive = (filePath: string): ViewDriveGrant => {
  let grant = grants.get(filePath);
  if (!grant) {
    grant = {
      open: (drivePath) => {
        if (allowedNow(filePath)) openOwnViewDriveLink(drivePath);
      },
      allowed: () => allowed(filePath),
      allowedNow: () => allowedNow(filePath),
      indexedOwner: () => allowedNow(filePath) && indexedOwn.has(filePath),
    };
    grants.set(filePath, grant);
  }
  return grant;
};

const subscribe = (listener: () => void) => {
  start();
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** A TSX View's `openDrive` on the owner's own surfaces: none for a View taken from a shared link, or before that's known. */
export const useOwnViewDriveOpener = (filePath: string): OpenViewDrive | undefined => {
  const ok = useSyncExternalStore(
    subscribe,
    () => {
      void version;
      return allowedNow(filePath);
    },
    () => false,
  );
  return ok ? openOwnViewDriveLink : undefined;
};

/** A chat card or restored tab can still name another machine's path. Open the indexed
 * document itself; never give the alias its Drive grant or execute the alias as its owner. */
export const readIndexedViewAlias = (filePath: string): IndexedView | null => {
  if (!allowedNow(filePath) || indexedOwn.has(filePath)) return null;
  const view = indexedByIdentity.get(viewLiveKey(filePath));
  return view && !isTaken(view.filePath) ? view : null;
};

export const useIndexedViewAlias = (filePath: string): IndexedView | null =>
  useSyncExternalStore(subscribe, () => readIndexedViewAlias(filePath), () => null);

/** What the account's index says about a View before its own source is here: its name and whether it is an App. */
export const useIndexedViewEntry = (filePath: string): IndexedView | null =>
  useSyncExternalStore(
    subscribe,
    () => {
      if (isTaken(filePath)) return null;
      const view = indexedByIdentity.get(viewLiveKey(filePath));
      return view && !isTaken(view.filePath) ? view : null;
    },
    () => null,
  );

/** A pinned App may start only with positive ownership; unmount it on revocation or account change. */
export const useIndexedOwner = (grant: ViewDriveGrant): boolean | null => useSyncExternalStore(
  subscribe,
  () => {
    start();
    return settled() ? grant.indexedOwner() : null;
  },
  () => null,
);
