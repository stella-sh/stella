import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useChatStore } from "@/context/chat-store-context";
import {
  subscribeToLocalFilesWindow,
  type LocalFilesWindowSnapshot,
} from "@/features/chat/services/local-files-store";
import { notify, retractNotification } from "@/features/notifications/notification-store";
import { translateNow } from "@/shared/i18n/active-translator";
import type { EventRecord } from "@stella/contracts/local-chat";
import { localCacheRetryDelayMs } from "./local-cache-retry";

export const FILES_PAGE_SIZE = 500;

const EMPTY_FILES: EventRecord[] = [];

const EMPTY_SNAPSHOT: LocalFilesWindowSnapshot = {
  window: { files: EMPTY_FILES },
  hasLoaded: false,
  error: null,
};

const deepEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  let aDefined = 0;
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]!;
    const val = aObj[key];
    if (val === undefined) continue;
    aDefined += 1;
    if (!deepEqual(val, bObj[key])) return false;
  }
  let bDefined = 0;
  for (let i = 0; i < bKeys.length; i += 1) {
    if (bObj[bKeys[i]!] !== undefined) bDefined += 1;
  }
  return aDefined === bDefined;
};

const sameFileEventList = (a: readonly EventRecord[], b: readonly EventRecord[]): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!deepEqual(a[i], b[i])) return false;
  }
  return true;
};

const sameFilesSnapshot = (
  a: LocalFilesWindowSnapshot,
  b: LocalFilesWindowSnapshot,
): boolean =>
  a === b ||
  (a.hasLoaded === b.hasLoaded &&
    a.error === b.error &&
    sameFileEventList(a.window.files, b.window.files));

export type ConversationFilesFeed = {
  files: EventRecord[];
  hasOlderFiles: boolean;
  isLoadingOlder: boolean;
  isInitialLoading: boolean;
  loadOlder: () => void;
};

export const useConversationFiles = (
  conversationId?: string,
): ConversationFilesFeed => {
  const { isLocalStorage } = useChatStore();
  const hasLocalCache = isLocalStorage;

  const visitKey = `${hasLocalCache ? "local-cache" : "no-cache"}:${conversationId ?? ""}`;
  const visitToken = useMemo(() => Symbol(visitKey), [visitKey]);

  const [limit, setLimit] = useState(FILES_PAGE_SIZE);
  const [pendingLimit, setPendingLimit] = useState<number | null>(null);

  useEffect(() => {
    setLimit(FILES_PAGE_SIZE);
    setPendingLimit(null);
  }, [visitToken]);

  const [snapshotState, setSnapshotState] = useState<{
    visitToken: symbol;
    snapshot: LocalFilesWindowSnapshot;
  }>({
    visitToken,
    snapshot: EMPTY_SNAPSHOT,
  });
  const [localRetryTick, setLocalRetryTick] = useState(0);
  const localRetryAttemptRef = useRef(0);

  useEffect(() => {
    localRetryAttemptRef.current = 0;
  }, [limit, visitToken]);

  useEffect(() => {
    if (!hasLocalCache || !conversationId) {
      setSnapshotState({
        visitToken,
        snapshot: {
          window: { files: EMPTY_FILES },
          hasLoaded: true,
          error: null,
        },
      });
      return;
    }

    let cancelled = false;
    let retryTimer: number | null = null;
    const scheduleRetry = (): boolean => {
      if (cancelled) return false;
      if (retryTimer !== null) return true;
      const retryDelayMs = localCacheRetryDelayMs(localRetryAttemptRef.current);
      if (retryDelayMs === null) return false;
      localRetryAttemptRef.current += 1;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!cancelled) {
          setLocalRetryTick((current) => current + 1);
        }
      }, retryDelayMs);
      return true;
    };
    const unsubscribe = subscribeToLocalFilesWindow(
      { conversationId, limit },
      (snapshot) => {
        if (cancelled) return;
        if (retryTimer !== null) {
          window.clearTimeout(retryTimer);
          retryTimer = null;
        }
        setSnapshotState((prev) =>
          prev.visitToken === visitToken && sameFilesSnapshot(prev.snapshot, snapshot)
            ? prev
            : { visitToken, snapshot },
        );
        const noticeId = `load-failed:files:${conversationId}`;
        if (!snapshot.error) {
          if (snapshot.hasLoaded) {
            localRetryAttemptRef.current = 0;
            // Loaded: an earlier failure is over, so it leaves the bell's history too.
            retractNotification(noticeId);
          }
          return;
        }
        const willRetry = scheduleRetry();
        notify({
          id: noticeId,
          kind: "problem",
          title: translateNow("shell.notifications.loadFailed.files"),
          detail: translateNow(
            willRetry
              ? "shell.notifications.loadFailed.retrying"
              : "shell.notifications.loadFailed.stopped",
          ),
        });
      },
    );
    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      unsubscribe();
    };
  }, [conversationId, hasLocalCache, limit, localRetryTick, visitToken]);

  const activeSnapshot =
    snapshotState.visitToken === visitToken
      ? snapshotState.snapshot
      : EMPTY_SNAPSHOT;

  const files = activeSnapshot.window.files;

  const hasOlderFiles = activeSnapshot.hasLoaded && files.length >= limit;

  const isLoadingOlder = pendingLimit !== null && files.length < pendingLimit;

  useEffect(() => {
    if (pendingLimit === null) return;
    if (files.length >= pendingLimit) {
      setPendingLimit(null);
      return;
    }
    if (activeSnapshot.hasLoaded && !hasOlderFiles) {
      setPendingLimit(null);
    }
  }, [activeSnapshot.hasLoaded, files.length, hasOlderFiles, pendingLimit]);

  const loadOlder = useCallback(() => {
    if (!conversationId || !hasLocalCache) return;
    if (!hasOlderFiles) return;
    if (pendingLimit !== null) return;
    const next = limit + FILES_PAGE_SIZE;
    setPendingLimit(next);
    startTransition(() => {
      setLimit(next);
    });
  }, [conversationId, hasLocalCache, hasOlderFiles, limit, pendingLimit]);

  const isInitialLoading =
    Boolean(conversationId) &&
    hasLocalCache &&
    !activeSnapshot.hasLoaded &&
    files.length === 0;

  return {
    files,
    hasOlderFiles,
    isLoadingOlder,
    isInitialLoading,
    loadOlder,
  };
};
