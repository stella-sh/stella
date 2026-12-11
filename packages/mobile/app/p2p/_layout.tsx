import { Stack } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { AiConsentModal } from "../../src/components/AiConsentModal";
import { declineAiConsent, grantAiConsent, hasAiConsent, subscribeAiConsentRequested } from "../../src/lib/ai-consent";

// A computer's chats live here, outside (main), so their first send asks for AI consent here too.
// Declining only closes the sheet: there is no account to sign out of, and the draft stays.
export default function P2pLayout() {
  const [consentVisible, setConsentVisible] = useState(false);
  useEffect(
    () =>
      subscribeAiConsentRequested(() => {
        if (!hasAiConsent()) setConsentVisible(true);
      }),
    [],
  );
  const onAccept = useCallback(() => {
    void grantAiConsent().then(() => setConsentVisible(false));
  }, []);
  const onDecline = useCallback(() => {
    declineAiConsent();
    setConsentVisible(false);
  }, []);
  return (
    <>
      <Stack screenOptions={{ headerShown: false }} />
      <AiConsentModal visible={consentVisible} route="computer" onAccept={onAccept} onDecline={onDecline} />
    </>
  );
}
