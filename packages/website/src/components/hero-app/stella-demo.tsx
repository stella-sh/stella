import { DEMO_UI, type DemoStep, type DemoUi } from "@/lib/demo";
import { HERO_APP_UI } from "./app-ui.generated";
import { scriptFromDemo } from "./script";
import { StellaDemoPlayer } from "./stella-demo-player";

/** The site's coded Stella playing a page's example chat (guides, /ai pages), in the page's language. */
export function StellaDemo({ steps, theme = "dark", label, ui = DEMO_UI, locale = "en" }: { steps: DemoStep[]; theme?: "dark" | "light"; label: string; ui?: DemoUi; locale?: string }) {
  return (
    <StellaDemoPlayer
      script={scriptFromDemo(steps)}
      appUi={HERO_APP_UI[locale] ?? HERO_APP_UI.en!}
      locale={locale}
      theme={theme}
      label={label}
      words={{ you: ui.you, stella: ui.stella, play: ui.play, pause: ui.pause, playAgain: ui.playAgain }}
    />
  );
}