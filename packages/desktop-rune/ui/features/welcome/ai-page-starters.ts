// The /ai topic page a new install came from (stella.sh/ai/<page>, contracts/ai-page-jobs.ts), so the starter chips can
// offer that page's jobs. The welcome's guide names it when this chat opens with one; other chats ask main once.
import { useSyncExternalStore } from "react";
import { aiPageJobs, parseAiPageSource, type AiPageJob } from "@stella/contracts/ai-page-jobs";

let installGuideId: string | null | undefined;
let asked = false;
const listeners = new Set<() => void>();

const settle = (id: string | null) => {
  installGuideId = id;
  for (const listener of [...listeners]) listener();
};

const ask = () => {
  if (asked) return;
  asked = true;
  const read = window.desktop?.system?.getInstallGuide?.();
  if (!read) return settle(null);
  void read.then((guide) => settle(guide?.id ?? null), () => settle(null));
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * The jobs to offer as starters: the install's /ai topic page's, without the one the welcome already offers.
 * `undefined` while main is still being asked (show nothing yet, so the chips don't swap under the cursor).
 */
export const useAiPageStarters = (welcomeGuideId: string | null, ready: boolean): readonly AiPageJob[] | undefined => {
  const needInstall = ready && !welcomeGuideId;
  const fromInstall = useSyncExternalStore(subscribe, () => installGuideId, () => null);
  if (!ready) return [];
  if (needInstall) ask();
  const id = welcomeGuideId ?? fromInstall;
  if (id === undefined) return undefined;
  const source = parseAiPageSource(id);
  if (!source) return [];
  const skip = welcomeGuideId ? source.job : null;
  return aiPageJobs(source.page).filter((job) => job.id !== skip);
};