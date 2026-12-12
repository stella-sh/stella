// The phone's live voice button opens the full-screen voice call (ui/phone/voice) for the chat
// the composer belongs to, as packages/mobile's composer opens RealtimeVoiceOverlay.

import { rune } from "../../../../../desktop-rune/ui/chat/engine";
import { inPhoneCall } from "../../../../ui/phone/calls/controller";
import { phoneVoice, usePhoneVoiceCall } from "../../../../ui/phone/voice/voice-store";
import { useRealtimeVoiceOffered } from "../shared/lib/realtime-voice-visibility";
import { requestAiConsent } from "../../../../ui/phone/ai-consent/ai-consent";

export function useRealtimeVoiceToggle(conversationId: string | null): { active: boolean; toggle: () => void } {
  const call = usePhoneVoiceCall();
  const offered = useRealtimeVoiceOffered();
  return {
    active: call !== null,
    toggle: () => {
      if (call) return phoneVoice.close();
      if (!conversationId || !offered) return;
      void rune().blur();
      void requestAiConsent().then((agreed) => {
        if (agreed && !inPhoneCall()) phoneVoice.open(conversationId);
      });
    },
  };
}
