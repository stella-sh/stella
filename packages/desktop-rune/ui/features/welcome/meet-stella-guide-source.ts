import { useMemo } from "react";
import { MEET_STELLA_GUIDE_KEYS, meetStellaGuideViewSource, type MeetStellaGuideKey } from "@stella/contracts/meet-stella-guide-view";
import { meetStellaWelcomeViewSource } from "@stella/contracts/meet-stella-welcome-view";
import { useT } from "@/shared/i18n";

function useGuideStrings(): Record<MeetStellaGuideKey, string> {
  const t = useT();
  return useMemo(() => Object.fromEntries(MEET_STELLA_GUIDE_KEYS.map((key) => [key, t(`app.meetStella.${key}`)])) as Record<MeetStellaGuideKey, string>, [t]);
}

/** The Meet Stella guide's view source in the app's language. */
export function useMeetStellaGuideSource(): string {
  const strings = useGuideStrings();
  return useMemo(() => meetStellaGuideViewSource(strings), [strings]);
}

/** The welcome's inline demos in the app's language; `resting`: they wait on their first scene until a tab is picked. */
export function useMeetStellaWelcomeSource(resting = false): string {
  const strings = useGuideStrings();
  const t = useT();
  return useMemo(() => meetStellaWelcomeViewSource({ ...strings, example: t("app.chat.welcome.example") }, { resting }), [strings, resting, t]);
}
