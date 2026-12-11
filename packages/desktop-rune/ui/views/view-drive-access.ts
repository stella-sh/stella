import type { IndexedView } from "@stella/contracts/backend/view-index";
import { backendClient, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { openOwnViewDriveLink } from "./view-drive-links";
import type { OpenViewDrive } from "./ViewRenderer";

/** The view index's conversation for Views and Apps taken from someone's shared link. */
const SHARED_VIEWS_CONVERSATION = "shared";

/**
 * Whether a View or App may open this account's Drive files. Views Stella made for the person may; one taken from someone's
 * shared link never does (it is a stranger's code). The phone knows taken Views from the view index's "shared"
 * conversation (taken on any of the account's devices); until the index has answered, nothing opens.
 */
let settled = false;
let taken = new Set<string>();
let stopIndex: (() => void) | null = null;
let started = false;

const followIndex = () => {
  let stopped = false;
  const stop = backendClient.watch(
    "viewIndex.list",
    {},
    (views: IndexedView[] | null) => {
      if (stopped) return;
      const next = new Set<string>();
      for (const view of views ?? []) if (view.conversationId === SHARED_VIEWS_CONVERSATION && view.filePath) next.add(view.filePath);
      taken = next;
      settled = true;
    },
    () => {
      // No account index to read (signed out): there is no Drive to open either.
      if (!stopped) settled = true;
    },
  );
  stopIndex = () => {
    stopped = true;
    stop();
  };
};

const start = () => {
  if (started) return;
  started = true;
  followIndex();
  subscribeBackendAccount(() => {
    stopIndex?.();
    settled = false;
    taken = new Set();
    followIndex();
  });
};

const openers = new Map<string, OpenViewDrive>();

/** `openDrive` for a View on the owner's own surfaces: opens only if the View wasn't taken from a shared link. */
export const ownViewDriveOpener = (filePath: string): OpenViewDrive => {
  start();
  let open = openers.get(filePath);
  if (!open) {
    open = (drivePath) => {
      if (settled && !taken.has(filePath)) openOwnViewDriveLink(drivePath);
    };
    openers.set(filePath, open);
  }
  return open;
};