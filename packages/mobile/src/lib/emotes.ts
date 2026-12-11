import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  EMOTES_PATH,
  EMPTY_EMOTE_LOOKUP,
  emoteLookup,
  emoteReportMessage,
  readEmoteList,
  type Emote,
  type EmoteList,
  type EmoteLookup,
} from "@stella/contracts/emotes";
import { env } from "../config/env";
import { getBackendClient, useBackendView } from "./backend";
import type { CloudConversationIdentity } from "./cloud-conversation-auth";

const REFRESH_MS = 60 * 60_000;

let list: EmoteList | null = null;
let enabled = false;
let lookup: EmoteLookup = EMPTY_EMOTE_LOOKUP;
let fetchedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

const publish = () => {
  lookup = emoteLookup(list, enabled);
  for (const listener of listeners) listener();
};

/** Fetches the approved list from Stella's backend: once a session, again hourly or when Emotes is turned on. */
const refreshEmoteList = (force = false): Promise<void> => {
  if (!env.backendUrl) return Promise.resolve();
  if (inflight) return inflight;
  if (!force && list && Date.now() - fetchedAt < REFRESH_MS) return Promise.resolve();
  inflight = fetch(`${env.backendUrl}${EMOTES_PATH}`)
    .then(async (response) => {
      fetchedAt = Date.now();
      if (!response.ok) return;
      const next = readEmoteList(await response.json());
      if (!next || next.revision === list?.revision) return;
      list = next;
      publish();
    })
    .catch(() => {})
    .finally(() => {
      inflight = null;
    });
  return inflight;
};

const setEnabled = (value: boolean) => {
  if (value === enabled) return;
  enabled = value;
  publish();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  void refreshEmoteList();
  return () => listeners.delete(listener);
};

/** How `:name:` shortcodes show: drawn when Emotes is on, as a bare name when the list knows it, else as written. */
export const useEmoteLookup = (): EmoteLookup => useSyncExternalStore(subscribe, () => lookup);

/** The account's Emotes setting, kept in the store for every message, and the toggle Settings shows. */
export function useEmotesPreference(identity: CloudConversationIdentity | null) {
  const live = useBackendView("preferences.get", identity ? {} : "skip");
  const accountEnabled = live.value?.emotesEnabled === true;
  const [pending, setPending] = useState<boolean | null>(null);

  const signedIn = identity !== null;
  useEffect(() => {
    setEnabled(signedIn && accountEnabled);
    if (signedIn && accountEnabled) void refreshEmoteList(true);
  }, [signedIn, accountEnabled]);

  const setEmotesEnabled = useCallback((next: boolean) => {
    setPending(next);
    setEnabled(next);
    void getBackendClient()
      .call("preferences.set", { emotesEnabled: next })
      .then((result) => setEnabled(result.emotesEnabled))
      .catch(() => setEnabled(!next))
      .finally(() => setPending(null));
  }, []);

  return {
    enabled: pending ?? accountEnabled,
    available: live.value?.emotesAvailable === true,
    loading: live.value === undefined && live.error === undefined,
    setEmotesEnabled,
  };
}

export const reportEmote = (emote: Emote, platform: string): Promise<null> =>
  getBackendClient().call("feedback.submit", { message: emoteReportMessage(emote), platform });
