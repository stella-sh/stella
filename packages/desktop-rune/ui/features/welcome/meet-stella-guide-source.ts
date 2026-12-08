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

/** The welcome's inline demos in the app's language. */
export function useMeetStellaWelcomeSource(): string {
  const strings = useGuideStrings();
  return useMemo(() => meetStellaWelcomeViewSource(strings), [strings]);
}
