import { useEffect } from "react";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { refreshEmoteList, setEmotesEnabled } from "./emotes-store";

function AccountEmotes() {
  const on = useBackendValue("preferences.get", {})?.emotesEnabled === true;
  useEffect(() => {
    setEmotesEnabled(on);
    if (on) void refreshEmoteList(true);
  }, [on]);
  useEffect(() => () => setEmotesEnabled(false), []);
  return null;
}

/** Keeps the emotes store on the signed-in account's Emotes setting. */
export function EmotesPreferenceBridge() {
  const mode = useCloudConversationSession();
  if (!mode.isCloudConversationReady) return null;
  return <AccountEmotes key={`${mode.accountScope}:${mode.identityRevision}:${mode.ownerSubject ?? "missing"}`} />;
}
