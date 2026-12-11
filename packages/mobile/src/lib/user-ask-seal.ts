import "./secure-random";
import { getRandomBytes } from "expo-crypto";
import {
  USER_ASK_CLOUD_ORIGIN_DEVICE_ID,
  type UserAskRecipientKey,
  type UserAskSealedValue,
} from "@stella/contracts/user-ask";
import {
  canSealUserAskValue as canSealForKey,
  sealUserAskValue as sealForKey,
} from "@stella/contracts/user-ask-seal";
import { hybridPins } from "./hybrid-peers";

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
    ...(args.originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID
      ? {}
      : { ratchet: { peer: args.originDeviceId, peers: hybridPins("user-ask") } }),
    randomBytes: getRandomBytes,
  });
