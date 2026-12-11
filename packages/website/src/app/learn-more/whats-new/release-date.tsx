"use client";

import { useSyncExternalStore } from "react";
import { APP_SOURCE_RELEASES_PATH, type AppSourceReleaseTimes } from "@stella/contracts/backend/app-source";
import { releaseDateLabel, releaseTimeLabel, withPublishTimes, type StellaRelease } from "@stella/contracts/stella-releases";
import { readBackendUrl } from "@/lib/backend-url";

type Times = Record<string, string>;

// Release number → when it went live, from the backend's record. A release's notes are published
// before it is, so the newest entry learns its own time here. Asked once per page, shared by every
// date on it.
let times: Times | null = null;
let asked = false;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const backend = readBackendUrl();
  if (!asked && backend) {
    asked = true;
    void fetch(`${backend}${APP_SOURCE_RELEASES_PATH}`)
      .then((response) => (response.ok ? (response.json() as Promise<Partial<AppSourceReleaseTimes>>) : null))
      .then((body) => {
        if (!body?.releases || typeof body.releases !== "object") return;
        times = body.releases;
        for (const notify of listeners) notify();
      })
      .catch(() => {});
  }
  return () => listeners.delete(listener);
};

const never = () => () => {};

/**
 * A release's date as the page was built with it (`label`, the day alone), then, once in the
 * browser, its publish time in the reader's own time zone (the static page can't know the zone), so
 * two releases on the same day read apart. A release without its time written in yet takes the
 * backend's record of when it went live.
 */
export function ReleaseDate({
  label,
  date,
  at,
  release,
  month = "long",
}: { label: string; month?: "long" | "short" } & Pick<StellaRelease, "date" | "at" | "release">) {
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  const live = useSyncExternalStore(at || release === undefined ? never : subscribe, () => times, () => null);
  const [entry] = withPublishTimes([{ date, at, release }], live);
  if (!entry?.at) return <>{label}</>;
  return <time dateTime={entry.at}>{inBrowser ? releaseDateLabel(entry, "en-US", month) : label}</time>;
}

/**
 * When a release went live, as a time of day in the reader's own zone ("11:43 PM"), beside its title
 * under the day's heading. The static page can't know the zone, so it shows once in the browser
 * (its line is held open until then); a release without its time written in yet takes the
 * backend's record of when it went live.
 */
export function ReleaseTime({ date, at, release, from }: Pick<StellaRelease, "date" | "at" | "release" | "from">) {
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  const live = useSyncExternalStore(at || release === undefined ? never : subscribe, () => times, () => null);
  const [entry] = withPublishTimes([{ date, at, release, from }], live);
  const label = inBrowser && entry ? releaseTimeLabel(entry) : null;
  if (!label || !entry?.at) return <>{"\u00a0"}</>;
  return <time dateTime={entry.at}>{label}</time>;
}
