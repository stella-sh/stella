import { useMemo } from "react";
import { turnHoldCopy, type TurnHold } from "@stella/contracts/turn-hold";
import { useLocale, useT } from "@/shared/i18n";

const holdTime = (locale: string, at: number): string => {
  const sameDay = new Date(at).toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(locale, {
    ...(sameDay ? {} : { weekday: "short" as const }),
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
};

/** What a turn running on another computer waits on, in this app's words; null while it's working. */
export const useTurnHoldStatus = (hold: TurnHold | null | undefined): string | null => {
  const t = useT();
  const locale = useLocale();
  return useMemo(() => {
    if (!hold) return null;
    const copy = turnHoldCopy(hold, (at) => holdTime(locale, at));
    return t(`chat.turnHold.${copy.key}`, copy.values);
  }, [hold, locale, t]);
};
