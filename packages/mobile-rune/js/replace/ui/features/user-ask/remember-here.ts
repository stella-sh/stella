// The phone's stand-in for desktop-rune/ui/features/user-ask/remember-here.ts. What a cloud task asks
// for is sealed to that task alone, so no other device can keep it: the phone it was typed on saves it,
// as packages/mobile did. It saves first and answers after, so the task hears what really happened; a
// slow save doesn't hold the answer up, and one that fails is said, with the values still at hand.
// All of it is for the account that pressed the button: once that one is gone, nothing is saved,
// answered or said.

import { useMemo, useRef } from "react";
import type { UserAsk, UserAskAnswerFieldValue, UserAskSecureInputDetail } from "@stella/contracts/user-ask";
import type { RememberHere, SavedHere } from "../../../../../../desktop-rune/ui/features/user-ask/remember-here";
import { canSealUserAskValue } from "@stella/contracts/user-ask-seal";
import { useT } from "@/shared/i18n";
import { phoneSheet } from "../../../../../ui/phone/ask";
import { rememberOnDevices, rememberedByPhone, useSavedLogin } from "../../../../../ui/saved-values/saved-values";
import { isAccountChanged, savedValuesAccount, savedValuesMembership, useSavedValuesTrust } from "../../../../../ui/saved-values/trust";

export type { RememberHere, SavedHere };

// Don't serialize the answer behind a full login sync. Any save still in
// progress continues, with the same failure/retry prompt and account checks.
const SAVE_LIMIT_MS = 300;

/** The saved login that answers this card, only when it can go out sealed for whoever asked. */
export const useSavedHere = (ask: UserAsk): SavedHere | null | undefined => {
  // Never show a header-only checking state for a code: saved logins cannot fill it.
  const { detail } = ask;
  const eligible = detail.kind === "secure_input" && detail.save && !detail.save.replacing && detail.fields.some((field) => field.type !== "code");
  const lookup = useSavedLogin(ask, !!eligible && canSealUserAskValue(ask.recipientKey));
  return lookup.status === "checking" ? undefined : lookup.login;
};

export const useRememberHere = (ask: UserAsk, detail: UserAskSecureInputDetail): RememberHere | null => {
  const t = useT();
  const offered = useSavedValuesTrust().standing === "member";
  const mine = rememberedByPhone(ask);
  const recordId = useRef<string>(undefined);
  return useMemo(() => {
    if (!mine) return null;
    const save = async (fields: readonly UserAskAnswerFieldValue[]) => {
      const account = savedValuesAccount();
      const gone = () => account !== null && !account.current();
      const typed = detail.fields.flatMap((field) => {
        const entry = fields.find((candidate) => candidate.fieldId === field.id);
        return entry?.kind === "plain" ? [{ field, value: entry.value }] : [];
      });
      const id = (recordId.current ??= crypto.randomUUID());
      // What is there to say after it: nothing, or that it wasn't kept.
      const store = (): Promise<"saved" | "failed" | "quiet"> =>
        rememberOnDevices({ detail, typed, recordId: id }, account).then(
          ({ kind }) => (kind === "saved" ? "saved" : kind === "nothing" ? "quiet" : "failed"),
          (error: unknown) => (isAccountChanged(error) ? "quiet" : "failed"),
        );

      const tell = async (outcome: ReturnType<typeof store>) => {
        while ((await outcome) === "failed") {
          const again = (await savedValuesMembership()) !== null;
          if (gone()) return;
          const choice = await phoneSheet({
            title: detail.save?.label || t("mobile.savedLogins.section"),
            message: t("shell.display.viewer.saveFailed"),
            actions: again ? [{ id: "again", label: t("common.tryAgain") }] : [],
            cancel: again ? t("mobile.common.cancel") : t("common.gotIt"),
            alert: true,
          });
          if (choice !== "again" || gone()) return;
          outcome = store();
        }
      };

      const outcome = store();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const first = await Promise.race([outcome, new Promise<"slow">((resolve) => (timer = setTimeout(() => resolve("slow"), SAVE_LIMIT_MS)))]);
      clearTimeout(timer);
      if (gone()) return null;
      return { saved: first === "saved", answered: () => void tell(outcome) };
    };
    return { offered, save };
  }, [mine, offered, detail, t]);
};
