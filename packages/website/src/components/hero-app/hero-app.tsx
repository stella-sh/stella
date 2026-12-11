import type { HeroAppUi } from "./app-ui.generated";
import type { AppScript } from "./script";
import { StellaApp } from "./stella-app";

export type { HeroAppUi };

const TRIP: AppScript = {
  rows: [
    { kind: "user", text: "Make me a guide to the Italian Riviera. Three days, all by train." },
    {
      kind: "assistant",
      text: "From **Genoa** to **Cinque Terre**, with a stop for focaccia in **Camogli**. Your guide is ready to print.",
      files: ["Italian Riviera.pdf"],
    },
  ],
  beats: [],
};

export function HeroApp({ ui, locale }: { ui: HeroAppUi; locale: string }) {
  return <StellaApp script={TRIP} ui={ui} locale={locale} />;
}
