"use client";

import type { CSSProperties } from "react";
import type { HeroAppUi } from "./app-ui.generated";
import type { AppScript } from "./script";
import { StellaApp } from "./stella-app";

export type { HeroAppUi };

/** The home hero's exchange (English on every page, as the site's other app demos), under the app's welcome message. */
const HERO_SCRIPT: AppScript = {
  rows: [
    { kind: "user", text: "Find my flight confirmation in my email" },
    {
      kind: "assistant",
      text: "Your flight is **United 1542, SFO to JFK**, Friday at 7:05 AM. Confirmation code **K7XQ2M**. Want a check-in reminder Thursday night?",
    },
  ],
  beats: [
    { type: "send", row: 0 },
    {
      type: "work",
      steps: [
        { status: "Searching your email", pose: "searching" },
        { status: "Reading the confirmation", pose: "reading" },
      ],
    },
    { type: "show", row: 1, read: 4600 },
  ],
};

/** The home hero: the replica, looping, decorative (the page's own words carry the message). */
export function HeroApp({ ui, locale, className, style }: { ui: HeroAppUi; locale: string; className?: string; style?: CSSProperties }) {
  return <StellaApp script={HERO_SCRIPT} ui={ui} locale={locale} loop threshold={0.2} className={className} style={style} />;
}