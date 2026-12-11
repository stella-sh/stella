import type { StarterTap } from "@stella/contracts/telemetry/anonymous-counts";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";

export const sendStarter = (text: string, starter: StarterTap): void => {
  window.dispatchEvent(new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text, starter } }));
};
