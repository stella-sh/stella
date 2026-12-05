import "./secure-random";
import { getRandomBytes } from "expo-crypto";
import type { UserAskRecipientKey, UserAskSealedValue } from "@stella/contracts/user-ask";
import {
  canSealUserAskValue as canSealForKey,
  sealUserAskValue as sealForKey,
} from "@stella/contracts/user-ask-seal";
import { persistedHybridPeers } from "./hybrid-peers";

const hybridPeers = persistedHybridPeers("stella.userAsk.hybridPeers.v1");

export const canSealUserAskValue = (
  recipientKey: UserAskRecipientKey | undefined,
): recipientKey is UserAskRecipientKey => canSealForKey(recipientKey);

export const sealUserAskValue = (args: {
  askId: string;
  fieldId: string;
  value: string;
  recipientKey: UserAskRecipientKey;
  originDeviceId: string;
}): UserAskSealedValue =>
  sealForKey({
    askId: args.askId,
    fieldId: args.fieldId,
    value: args.value,
    recipientKey: args.recipientKey,
    ratchet: { peer: args.originDeviceId, peers: hybridPeers },
    randomBytes: getRandomBytes,
  });
