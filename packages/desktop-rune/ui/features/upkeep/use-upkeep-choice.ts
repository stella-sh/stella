import { useCallback, useEffect, useRef, useState } from "react";
import type { BackgroundUpkeepAnswer, BackgroundUpkeepChoice } from "@stella/contracts/upkeep";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";

const decided = (choice: BackgroundUpkeepChoice | null | undefined): choice is BackgroundUpkeepAnswer =>
  choice === "on" || choice === "off";

type LocalChoice = { choice: BackgroundUpkeepChoice | null; owner: string | null };

function useLocalChoice(): LocalChoice | undefined {
  const [local, setLocal] = useState<LocalChoice | undefined>(undefined);
  useEffect(() => {
    const api = window.desktop?.upkeep;
    if (!api) return;
    let cancelled = false;
    const read = () =>
      void api
        .getChoice()
        .then((result) => {
          if (!cancelled) setLocal(result);
        })
        .catch(() => undefined);
    read();
    const unsubscribe = api.onChoiceChanged(read);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
  return local;
}

export type UpkeepChoice = {
  choice: BackgroundUpkeepChoice | null;
  loading: boolean;
  answer: (answer: BackgroundUpkeepAnswer) => Promise<void>;
};

export function useUpkeepChoice(): UpkeepChoice {
  const local = useLocalChoice();
  const session = useAuthSessionState();
  const { isCloudConversationReady, ownerSubject } = useCloudConversationSession();
  const prefs = useBackendValue("preferences.get", isCloudConversationReady ? {} : "skip");
  const account =
    isCloudConversationReady && prefs && "backgroundUpkeep" in prefs ? (prefs.backgroundUpkeep ?? null) : undefined;
  const owner = isCloudConversationReady ? (ownerSubject ?? null) : null;
  const editing = useRef(false);

  useEffect(() => {
    if (editing.current || account === undefined || local === undefined || !owner) return;
    const api = window.desktop?.upkeep;
    if (decided(account)) {
      if (local.choice !== account || local.owner !== owner) void api?.setChoice(account, owner).catch(() => undefined);
    } else if (decided(local.choice)) {
      if (local.owner === null || local.owner === owner) {
        void backendClient
          .call("preferences.set", { backgroundUpkeep: local.choice, backgroundUpkeepIfUndecided: true })
          .catch(() => undefined);
      } else {
        void api?.setChoice(null, null).catch(() => undefined);
      }
    }
  }, [account, local, owner]);

  const answer = useCallback(
    async (next: BackgroundUpkeepAnswer) => {
      const api = window.desktop?.upkeep;
      if (!api && account === undefined) throw new Error("Nowhere to keep the choice.");
      editing.current = true;
      try {
        if (account !== undefined) await backendClient.call("preferences.set", { backgroundUpkeep: next });
        if (api) await api.setChoice(next, owner);
      } finally {
        editing.current = false;
      }
    },
    [account, owner],
  );

  const localChoice = local && (account === undefined || local.owner === null || local.owner === owner) ? local.choice : null;
  const choice = decided(account)
    ? account
    : decided(localChoice)
      ? localChoice
      : account === "ask" || local?.choice === "ask"
        ? "ask"
        : null;
  const accountLoading = session.isLoading || (session.hasSession && !isCloudConversationReady) || (isCloudConversationReady && prefs === undefined);
  const localLoading = local === undefined && !!window.desktop?.upkeep;
  return { choice, loading: accountLoading || localLoading, answer };
}
