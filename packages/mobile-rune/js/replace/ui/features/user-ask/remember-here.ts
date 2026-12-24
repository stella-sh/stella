// The phone's stand-in for desktop-rune/ui/features/user-ask/remember-here.ts. What a cloud task asks
// for is sealed to that task alone, so no other device can keep it: the phone it was typed on saves it,
// as packages/mobile did. It saves first and answers after, so the task hears what really happened; a
// slow save doesn't hold the answer up, and one that fails is said, with the values still at hand.

import { useMemo, useRef } from "react";
import type { UserAsk, UserAskAnswerFieldValue, UserAskSecureInputDetail } from "@stella/contracts/user-ask";
import type { RememberHere } from "../../../../../../desktop-rune/ui/features/user-ask/remember-here";
import { useT } from "@/shared/i18n";
import { phoneSheet } from "../../../../../ui/phone/ask";
import { rememberOnDevices, rememberedByPhone } from "../../../../../ui/saved-values/saved-values";
import { savedValuesMembership, savedValuesSession, useSavedValuesTrust } from "../../../../../ui/saved-values/trust";

export type { RememberHere };

const SAVE_LIMIT_MS = 6_000;

export const useRememberHere = (ask: UserAsk, detail: UserAskSecureInputDetail): RememberHere | null => {
  const t = useT();
  const offered = useSavedValuesTrust().standing === "member";
  const mine = rememberedByPhone(ask);
  const recordId = useRef<string>(undefined);
  return useMemo(() => {
    if (!mine) return null;
    const save = async (fields: readonly UserAskAnswerFieldValue[]) => {
      const session = savedValuesSession();
      const typed = detail.fields.flatMap((field) => {
        const entry = fields.find((candidate) => candidate.fieldId === field.id);
        return entry?.kind === "plain" ? [{ field, value: entry.value }] : [];
      });
      const id = (recordId.current ??= crypto.randomUUID());
      const store = () => rememberOnDevices({ detail, typed, recordId: id }).then((kept) => kept !== null, () => false);

      const tell = async (outcome: Promise<boolean>) => {
        while (!(await outcome) && session === savedValuesSession()) {
          const again = (await savedValuesMembership()) !== null;
          const choice = await phoneSheet({
            title: detail.save?.label || t("mobile.savedLogins.section"),
            message: t("shell.display.viewer.saveFailed"),
            actions: again ? [{ id: "again", label: t("common.tryAgain") }] : [],
            cancel: again ? t("mobile.common.cancel") : t("common.gotIt"),
            alert: true,
          });
          if (choice !== "again" || session !== savedValuesSession()) return;
          outcome = store();
        }
      };

      const outcome = store();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const saved = await Promise.race([outcome, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), SAVE_LIMIT_MS)))]);
      clearTimeout(timer);
      return { saved, answered: () => void tell(outcome) };
    };
    return { offered, save };
  }, [mine, offered, detail, t]);
};
