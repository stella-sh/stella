import { USER_ASK_CLOUD_ORIGIN_DEVICE_ID, type UserAsk, type UserAskSecureInputDetail } from "@stella/contracts/user-ask";
import type { RememberHere } from "../../../../../ui/features/user-ask/remember-here";

const NOTHING_KEPT: RememberHere = { offered: false, replaces: false, save: async () => ({ saved: false, answered: () => {} }) };

/** The website keeps no logins. A computer that asked saves the answer itself; for a cloud task nobody would. */
export const useRememberHere = (ask: UserAsk, _detail: UserAskSecureInputDetail): RememberHere | null =>
  ask.originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID ? NOTHING_KEPT : null;
