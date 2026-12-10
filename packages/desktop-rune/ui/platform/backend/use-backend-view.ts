import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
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

export type BackendViewState<T> =
  | { status: "loading"; value: T | undefined; error: undefined; valueFor?: string }
  | { status: "ready"; value: T; error: undefined; valueFor?: string }
  | { status: "error"; value: T | undefined; error: BackendRequestError; valueFor?: string };

const LOADING = { status: "loading", value: undefined, error: undefined } as const;

export const useBackendAccountEpoch = (): number =>
  useSyncExternalStore(subscribeBackendAccount, readBackendAccountEpoch);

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
  const known = (): BackendViewState<ViewResult<K>> => {
    if (stableArgs === "skip") return LOADING;
    const held = backendClient.peek(view, stableArgs);
    return held ? { status: "ready", value: held.value, error: undefined, valueFor: argsJson ?? undefined } : LOADING;
  };
  const [held, setHeld] = useState<{ epoch: number; state: BackendViewState<ViewResult<K>> }>(() => ({ epoch, state: known() }));
  const keepPreviousValue = options.keepPreviousValue === true;

  useEffect(() => {
    const update = (next: (previous: BackendViewState<ViewResult<K>> | undefined) => BackendViewState<ViewResult<K>>) =>
      setHeld((h) => {
        const state = next(h.epoch === epoch ? h.state : undefined);
        return h.epoch === epoch && state === h.state ? h : { epoch, state };
      });
    if (stableArgs === "skip" || !backendClient.peek(view, stableArgs)) {
      update((previous) =>
        keepPreviousValue && previous && stableArgs !== "skip"
          ? { status: "loading", value: previous.value, error: undefined, ...(previous.valueFor !== undefined ? { valueFor: previous.valueFor } : {}) }
          : LOADING,
      );
    }
    if (stableArgs === "skip") return;
    const valueFor = stableStringify(stableArgs);
    return backendClient.watch(
      view,
      stableArgs,
      (value) =>
        update((previous) =>
          previous && previous.status === "ready" && previous.value === value && previous.valueFor === valueFor
            ? previous
            : { status: "ready", value, error: undefined, valueFor },
        ),
      (error) =>
        update((previous) => ({
          status: "error",
          value: previous?.value,
          error,
          ...(previous?.valueFor !== undefined ? { valueFor: previous.valueFor } : {}),
        })),
    );
  }, [view, stableArgs, epoch, keepPreviousValue]);

  const state = held.epoch === epoch ? held.state : known();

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
