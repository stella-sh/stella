import { cloudSendRecovery } from "@/features/cloud/cloud-send-recovery";
import { voiceSends } from "@/features/dictation/services/voice-sends";

// Retry and Remove on a message shown as not sent. A dictation not sent (`voiceSends`) is its own:
// the chat's send recovery doesn't know it.
const ownUnsentDictation = (clientMsgId: string) => voiceSends.get(clientMsgId)?.status === "unsent";

export const retryNotSent = (clientMsgId: string) => {
  if (ownUnsentDictation(clientMsgId)) voiceSends.resend(clientMsgId);
  else cloudSendRecovery()?.retry(clientMsgId);
};

export const removeNotSent = (clientMsgId: string) => {
  if (ownUnsentDictation(clientMsgId)) voiceSends.remove(clientMsgId);
  else cloudSendRecovery()?.dismiss(clientMsgId);
};
