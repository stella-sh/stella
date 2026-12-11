import { useEffect, useMemo } from "react";
import { useDesktopAuthSession } from "@/global/auth/services/auth-session";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { isUnsupportedEngineCall } from "@stella/contracts/backend/engines";
import type { LocalModelPreferences } from "@stella/contracts/desktop/desktop-types";
import {
  cloudEnginesApi,
  useAccountProviders,
  useCloudEngines,
} from "./cloud-engines-api";
import { runAfterSignIn } from "@/global/auth/sign-in-then";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { toDeviceTime, toServerTime } from "@stella/contracts/server-clock";
import { publishCloudExecutionSelection } from "./cloud-execution-store";
import {
  cloudExecutionFromLocal,
  localPatchForCloudExecution,
  sameCloudExecution,
} from "./cloud-model-selection-mirror";

const LOCAL_PREFERENCES_CHANGED_EVENT = "stella:local-model-preferences-changed";

const system = () => window.desktop?.system;

const readLocal = async (): Promise<LocalModelPreferences | null> =>
  (await system()?.getLocalModelPreferences?.()) ?? null;

type ServerSelection = {
  execution: CloudExecutionSelection;
  selectedAt: number | null | undefined;
  unreadable: boolean;
};

const PENDING_PICK_RETRY_MS = 30_000;
const PENDING_PICK_RETRY_MAX_MS = 10 * 60_000;

const isStellaDefault = (execution: CloudExecutionSelection): boolean =>
  execution.engine === "stella" && execution.model === "stella/default";

export type AccountModelInitialization = "seeded" | "kept" | "unsupported" | "unavailable";

type SelectionController = ReturnType<typeof createSelectionController>;

let activeController: SelectionController | null = null;

/**
 * Keeps this computer's model and the account's pick the same, the newer one winning: the account's
 * `selectedAt` against when this computer's choice last changed (`modelChangedAt`, by any writer, in server time).
 * An account pick this version can't read is never written over, and nothing follows its stand-in.
 */
const createSelectionController = () => {
  let accountProviders: ReadonlySet<string> = new Set();
  let server: ServerSelection | null = null;
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Failed pushes in a row: each try again waits twice as long (jittered), up to PENDING_PICK_RETRY_MAX_MS. */
  let retryAttempts = 0;
  /** The preferences revision whose choice the account refused: it stays on this computer only. */
  let refusedRevision: number | null = null;
  /** The choice date this mirror last saw here: a change it didn't make since then is newer than the account's pick. */
  let seenChangedAt: number | null = null;

  const enqueue = <T,>(step: () => Promise<T>): Promise<T | undefined> => {
    const run = queue.then(() => (disposed ? undefined : step()));
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const derive = (local: LocalModelPreferences) => cloudExecutionFromLocal(local, accountProviders);

  const scheduleRetry = () => {
    if (retryTimer !== null || disposed) return;
    const ceiling = Math.min(PENDING_PICK_RETRY_MAX_MS, PENDING_PICK_RETRY_MS * 2 ** retryAttempts);
    retryAttempts += 1;
    retryTimer = globalThis.setTimeout(() => {
      retryTimer = null;
      void enqueue(reconcile).catch(() => undefined);
    }, ceiling / 2 + Math.random() * (ceiling / 2));
  };

  const push = async (own: CloudExecutionSelection, revision: number) => {
    publishCloudExecutionSelection(own);
    try {
      await cloudEnginesApi.setExecution(own);
      retryAttempts = 0;
    } catch (error) {
      if (error instanceof BackendRequestError && error.code === "BAD_REQUEST") {
        refusedRevision = revision;
        return;
      }
      scheduleRetry();
      throw error;
    }
  };

  /** Saves `target` as the account's pick only if it has none; a pick any device saved first stays and is followed. */
  const seed = async (target: CloudExecutionSelection): Promise<AccountModelInitialization> => {
    try {
      const written = await cloudEnginesApi.setExecutionIfUnpicked(target);
      if (!written.applied) return "kept";
    } catch (error) {
      if (!isUnsupportedEngineCall(error)) throw error;
      return "unsupported";
    }
    publishCloudExecutionSelection(target);
    return "seeded";
  };

  const reconcile = async () => {
    const account = server;
    const local = account && !account.unreadable ? await readLocal() : null;
    if (!account || !local || disposed) return;
    // A change seen arriving here is newer whatever the clocks say; one made while this mirror wasn't
    // listening is compared by date.
    const changedSinceSeen = seenChangedAt !== null && local.modelChangedAt !== seenChangedAt;
    seenChangedAt = local.modelChangedAt;
    const own = derive(local);
    if (account.selectedAt === null) {
      if (own && !isStellaDefault(own) && (await seed(own)) === "unsupported") await push(own, local.modelRevision);
      return;
    }
    // What this computer holds when it follows the account's pick.
    const patch = localPatchForCloudExecution(local, account.execution);
    const target = derive({ ...local, ...patch });
    if (own && target && sameCloudExecution(own, target)) return;
    if (changedSinceSeen || (local.modelChangedAt > 0 && toServerTime(local.modelChangedAt) > (account.selectedAt ?? 0))) {
      // Chosen here since the account's pick: it becomes the account's.
      if (own && refusedRevision !== local.modelRevision) await push(own, local.modelRevision);
      return;
    }
    // Only while nothing changed here since `local` was read (a change made meanwhile is newer and wins), dated
    // as the account's pick so a later one still wins over it.
    const written = await system()?.setLocalModelPreferencesAt?.(
      patch,
      local.modelRevision,
      account.selectedAt ? toDeviceTime(account.selectedAt) : undefined,
    );
    if (!written?.applied) return;
    seenChangedAt = written.preferences.modelChangedAt;
    window.dispatchEvent(new CustomEvent(LOCAL_PREFERENCES_CHANGED_EVENT));
  };

  const schedule = () => {
    void enqueue(reconcile).catch(() => undefined);
  };

  return {
    setAccountProviders(next: ReadonlySet<string>) {
      accountProviders = next;
    },
    serverSelection(next: ServerSelection) {
      if (
        server &&
        server.selectedAt === next.selectedAt &&
        server.unreadable === next.unreadable &&
        sameCloudExecution(server.execution, next.execution)
      ) {
        return;
      }
      server = next;
      schedule();
    },
    whenSettled(action: () => void) {
      void enqueue(async () => action()).catch(() => undefined);
    },
    localChanged: schedule,
    async initialize(
      choose: (local: LocalModelPreferences) => Partial<LocalModelPreferences> | null,
    ): Promise<AccountModelInitialization> {
      const outcome = await enqueue(async (): Promise<AccountModelInitialization> => {
        const local = await readLocal();
        const patch = local ? choose(local) : null;
        const target = local && patch ? derive({ ...local, ...patch }) : null;
        if (!local || !patch || !target) return "kept";
        const seeded = await seed(target);
        if (seeded !== "seeded") return seeded;
        const written = await system()?.setLocalModelPreferencesAt?.(patch, local.modelRevision);
        if (written?.applied) {
          window.dispatchEvent(new CustomEvent(LOCAL_PREFERENCES_CHANGED_EVENT));
        } else if (written) {
          // A choice made here while the default went out is the user's: it replaces the default.
          const own = derive(written.preferences);
          if (own) await push(own, written.preferences.modelRevision);
        }
        return seeded;
      });
      return outcome ?? "unavailable";
    },
    dispose() {
      disposed = true;
      if (retryTimer !== null) globalThis.clearTimeout(retryTimer);
    },
  };
};

/**
 * Gives an account with no model choice this computer's `choose` change, atomically: a choice
 * any device saves first stays, and this computer follows it instead. Signed out (or without the
 * bridge) it is "unavailable" and the caller changes only this computer.
 */
export const initializeAccountModel = async (
  choose: (local: LocalModelPreferences) => Partial<LocalModelPreferences> | null,
): Promise<AccountModelInitialization> =>
  activeController ? await activeController.initialize(choose) : "unavailable";
export function CloudModelSelectionBridge() {
  const session = useDesktopAuthSession();
  const accountId =
    (session.data as { user?: { id?: string } } | null | undefined)?.user?.id?.trim() ||
    null;
  const hasLocalRuntime = Boolean(
    window.desktop?.system?.setLocalModelPreferencesAt,
  );
  const enabled = accountId !== null && hasLocalRuntime;
  const connections = useCloudEngines(enabled);
  const providers = useAccountProviders(enabled);

  const controller = useMemo(
    () => (accountId && hasLocalRuntime ? createSelectionController() : null),
    [accountId, hasLocalRuntime],
  );
  useEffect(() => {
    if (!controller) return;
    activeController = controller;
    return () => {
      if (activeController === controller) activeController = null;
      controller.dispose();
    };
  }, [controller]);

  const providerList = providers?.providers;
  const connectedProviders = useMemo(
    () =>
      new Set(
        (providerList ?? [])
          .filter((provider) => provider.connection?.status === "ok")
          .map((provider) => provider.id),
      ),
    [providerList],
  );
  useEffect(() => {
    controller?.setAccountProviders(connectedProviders);
  }, [controller, connectedProviders]);

  const execution = connections?.selection ?? connections?.execution;
  const selectedAt = connections?.selectedAt;
  const unreadable = connections?.selectionUnreadable === true;
  const loaded = connections !== undefined;

  useEffect(() => {
    if (!controller || !loaded || !execution) return;
    controller.serverSelection({ execution, selectedAt, unreadable });
  }, [controller, loaded, execution, selectedAt, unreadable]);

  useEffect(() => {
    if (!controller || !loaded) return;
    controller.whenSettled(runAfterSignIn);
  }, [controller, loaded]);

  useEffect(() => {
    if (!controller || !loaded) return;
    const onLocalChange = () => controller.localChanged();
    window.addEventListener(LOCAL_PREFERENCES_CHANGED_EVENT, onLocalChange);
    return () =>
      window.removeEventListener(LOCAL_PREFERENCES_CHANGED_EVENT, onLocalChange);
  }, [controller, loaded]);

  return null;
}
