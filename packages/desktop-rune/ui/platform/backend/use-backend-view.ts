import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ViewArgs,
  ViewName,
  ViewResult,
} from "@stella/contracts/backend/api";
import {
  stableStringify,
  type BackendRequestError,
} from "@stella/contracts/backend/client";
import {
  backendClient,
  readBackendAccountEpoch,
  readLocalOwnerMode,
  subscribeBackendAccount,
} from "./backend-client";
import { useViewFixture, VIEW_FIXTURE_LOADING } from "./view-fixtures";

/** `valueFor`: the args (`stableStringify`) `value` was read with; with `keepPreviousValue` it can be the previous args' while the new ones load. */
export type BackendViewState<T> =
  | { status: "loading"; value: T | undefined; error: undefined; valueFor?: string }
  | { status: "ready"; value: T; error: undefined; valueFor?: string }
  | { status: "error"; value: T | undefined; error: BackendRequestError; valueFor?: string };

const LOADING = { status: "loading", value: undefined, error: undefined } as const;

export const useBackendAccountEpoch = (): number =>
  useSyncExternalStore(subscribeBackendAccount, readBackendAccountEpoch);

/** Whether no one is signed in and the backend client reaches this computer's own store. */
export const useLocalOwnerMode = (): boolean =>
  useSyncExternalStore(subscribeBackendAccount, readLocalOwnerMode);

export function useBackendView<K extends ViewName>(
  view: K,
  args: ViewArgs<K> | "skip",
  options: { keepPreviousValue?: boolean } = {},
): BackendViewState<ViewResult<K>> {
  const epoch = useBackendAccountEpoch();
  const argsJson = args === "skip" ? null : stableStringify(args);
  const stableArgs = useMemo(
    (): ViewArgs<K> | "skip" =>
      argsJson === null ? "skip" : (JSON.parse(argsJson) as ViewArgs<K>),
    [argsJson],
  );
  const [state, setState] = useState<BackendViewState<ViewResult<K>>>(() => {
    if (stableArgs === "skip") return LOADING;
    const cached = backendClient.peek(view, stableArgs);
    return cached.hasValue
      ? { status: "ready", value: cached.value, error: undefined, valueFor: argsJson! }
      : LOADING;
  });
  const subscribedEpoch = useRef(epoch);
  const keepPreviousValue = options.keepPreviousValue === true;

  useEffect(() => {
    const sameAccount = subscribedEpoch.current === epoch;
    subscribedEpoch.current = epoch;
    if (stableArgs === "skip") {
      setState((previous) => (previous === LOADING ? previous : LOADING));
      return;
    }
    const valueFor = stableStringify(stableArgs);
    const cached = backendClient.peek(view, stableArgs);
    setState((previous) => {
      if (cached.hasValue) {
        if (previous.status === "ready" && previous.value === cached.value && previous.valueFor === valueFor) {
          return previous;
        }
        return { status: "ready", value: cached.value, error: undefined, valueFor };
      }
      if (keepPreviousValue && sameAccount) {
        return { status: "loading", value: previous.value, error: undefined, ...(previous.valueFor !== undefined ? { valueFor: previous.valueFor } : {}) };
      }
      return previous === LOADING ? previous : LOADING;
    });
    return backendClient.watch(
      view,
      stableArgs,
      (value) =>
        setState((previous) =>
          previous.status === "ready" && previous.value === value && previous.valueFor === valueFor
            ? previous
            : { status: "ready", value, error: undefined, valueFor },
        ),
      (error) =>
        setState((previous) => ({
          status: "error",
          value: previous.value,
          error,
          ...(previous.valueFor !== undefined ? { valueFor: previous.valueFor } : {}),
        })),
    );
  }, [view, stableArgs, epoch, keepPreviousValue]);

  const fixture = useViewFixture(view);
  if (fixture !== undefined && stableArgs !== "skip") {
    return fixture === VIEW_FIXTURE_LOADING
      ? LOADING
      : { status: "ready", value: fixture as ViewResult<K>, error: undefined };
  }
  return state;
}

/**
 * The server has no such view: it is older than this client. A hook that moved to a newer view watches the
 * one that server has instead.
 */
export const isUnknownBackendView = (state: BackendViewState<unknown>): boolean =>
  state.status === "error" &&
  state.error.code === "NOT_FOUND" &&
  state.error.message.startsWith("Unknown view");

export function useBackendValue<K extends ViewName>(
  view: K,
  args: ViewArgs<K> | "skip",
): ViewResult<K> | undefined {
  return useBackendView(view, args).value;
}
