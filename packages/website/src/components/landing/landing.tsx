import type { Locale } from "@/i18n/config";
import { Backdrop } from "./backdrop";
import { Finale, OpenSourceAct } from "./closing";
import { LandingFooter } from "./landing-footer";
import { ComputerAct } from "./computer-act";
import { ContentVisibilitySettle } from "./content-visibility-settle";
import { DevicesAct } from "./devices-act";
import { FaqSection } from "./faq";
import { landingFontVars } from "./fonts";
import { LandingHeader } from "./landing-header";
import { MakesAct } from "./makes-act";
import { ModelsAct } from "./models-act";
import { Opening } from "./opening";
import { ParallelAct } from "./parallel-act";
import { HERO_APP_UI } from "../hero-app/app-ui.generated";
import { Reel } from "./reel";
import { Showcase } from "./showcase";
import l from "./landing.module.css";

export function Landing({ locale }: { locale: Locale }) {
  return (
    <div className={`${l.root} ${landingFontVars}`} data-landing-root="" data-native-scroll="">
      <Backdrop />
      <LandingHeader />
      <main>
        <Opening />
        <Reel ui={HERO_APP_UI[locale] ?? HERO_APP_UI.en!} />
        <Showcase />
        <ComputerAct />
        <ParallelAct />
        <DevicesAct />
        <MakesAct />
        <ModelsAct />
        <OpenSourceAct />
        <FaqSection locale={locale} />
        <Finale />
      </main>
      <LandingFooter />
      <ContentVisibilitySettle />
    </div>
  );
}
