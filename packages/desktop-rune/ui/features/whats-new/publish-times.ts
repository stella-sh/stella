// When each release went live, from the backend's record of the moment its commit became a tip. A
// release's notes ship before it's published, so the newest one learns its own time here; the
// last answer is kept so What's New still shows it offline.

import { useEffect, useState } from "react";
import { APP_SOURCE_RELEASES_PATH, type AppSourceReleaseTimes } from "@stella/contracts/backend/app-source";
import { backendUrl } from "@/platform/backend/backend-url";
import { uiState } from "@/platform/ui-state";

const KEPT_KEY = "stella.whatsNew.publishTimes";

type Times = Record<string, string>;

const isTimes = (value: unknown): value is Times =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.values(value).every((at) => typeof at === "string");

const timesEqual = (a: Times | null, b: Times | null): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
};

let cachedRaw: string | null | undefined = undefined;
let cachedTimes: Times | null = null;

const kept = (): Times | null => {
  const raw = uiState.getItem(KEPT_KEY);
  if (raw === cachedRaw) return cachedTimes;
  cachedRaw = raw;
  try {
    const value = JSON.parse(raw ?? "null") as unknown;
    cachedTimes = isTimes(value) ? value : null;
  } catch {
    cachedTimes = null;
  }
  return cachedTimes;
};

let fetched: Promise<Times | null> | null = null;

const fetchTimes = (): Promise<Times | null> => {
  if (!backendUrl) return Promise.resolve(null);
  fetched ??= fetch(`${backendUrl}${APP_SOURCE_RELEASES_PATH}`, { signal: AbortSignal.timeout(10_000) })
    .then(async (response) => {
      if (!response.ok) return null;
      const { releases } = (await response.json()) as Partial<AppSourceReleaseTimes>;
      if (!isTimes(releases)) return null;
      const serialized = JSON.stringify(releases);
      if (serialized !== cachedRaw) {
        cachedRaw = serialized;
        cachedTimes = releases;
        uiState.setItem(KEPT_KEY, serialized);
      }
      return cachedTimes;
    })
    .catch(() => null)
    .finally(() => {
      // Ask again next time What's New opens: a release may have gone live since.
      setTimeout(() => (fetched = null), 60_000);
    });
  return fetched;
};

/** Release number → publish time (UTC ISO): the last kept answer at once, then the backend's. */
export const usePublishTimes = (): Times | null => {
  const [times, setTimes] = useState(kept);
  useEffect(() => {
    let live = true;
    void fetchTimes().then((fresh) => {
      if (live && fresh) {
        setTimes((prev) => (timesEqual(prev, fresh) ? prev : fresh));
      }
    });
    return () => {
      live = false;
    };
  }, []);
  return times;
};
