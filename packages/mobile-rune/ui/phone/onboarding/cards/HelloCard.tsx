import { lazy, Suspense, useState } from "react";
import { useT } from "@/shared/i18n";
import type { LegalDocument } from "@stella/contracts/legal-text";
import { glyph, type GlyphName } from "../../icons";
import { onboardingGlyph } from "../glyphs";
import { Card, CARD_TEXT, IconTile, rowEnter, SettledCard, useOnboardingColors } from "../card";
import { Button } from "../../kit";
import { T } from "../../../../../desktop-rune/ui/kit/compat";

const LegalDialog = lazy(() => import("../../../../../desktop-rune/ui/global/legal/LegalDialog").then((m) => ({ default: m.LegalDialog })));

const PILLARS: { icon: GlyphName; key: string }[] = [
  { icon: "checklist", key: "done" },
  { icon: "clock", key: "background" },
  { icon: "check", key: "asks" },
];

export function HelloCard({ active, answered, fresh, onContinue }: { active: boolean; answered: boolean; fresh: boolean; onContinue: () => void }) {
  const t = useT();
  const c = useOnboardingColors();
  const [legal, setLegal] = useState<LegalDocument | null>(null);

  if (answered) {
    return (
      <SettledCard
        icon={onboardingGlyph("hand-wave")}
        title={t("mobile.onboarding.hello.settledTitle")}
        description={PILLARS.map((pillar) => t(`mobile.onboarding.hello.pillars.${pillar.key}.title`)).join(" · ")}
      />
    );
  }

  return (
    <Card>
      <col w="full" gap={14}>
        {PILLARS.map((pillar, index) => (
          <row key={pillar.key} w="full" align="start" gap={12} loop={fresh ? rowEnter(index, 260) : undefined}>
            <box mt={1}>
              <IconTile icon={glyph(pillar.icon)} />
            </box>
            <col grow={1} minW={0} gap={2}>
              <text {...CARD_TEXT.pillarTitle} color={c.text}>
                {t(`mobile.onboarding.hello.pillars.${pillar.key}.title`)}
              </text>
              <text {...CARD_TEXT.body} color={c.textMuted}>
                {t(`mobile.onboarding.hello.pillars.${pillar.key}.body`)}
              </text>
            </col>
          </row>
        ))}
      </col>

      <Button variant="primary" id="phone-onboarding-hello-cta" label={t("mobile.onboarding.hello.cta")} onPress={onContinue} disabled={!active}  />

      <T w="full" size={12} lh={17 / 12} textAlign="center" color={c.textMuted}>
        {t("mobile.login.legalPrefix")}
        <T underline color={c.textMuted} onPress={() => setLegal("terms")}>
          {t("mobile.login.legalTerms")}
        </T>
        {t("mobile.login.legalConjunction")}
        <T underline color={c.textMuted} onPress={() => setLegal("privacy")}>
          {t("mobile.login.legalPrivacy")}
        </T>
        {t("mobile.login.legalSuffix")}
      </T>
      {legal ? (
        <Suspense fallback={null}>
          <LegalDialog
            document={legal}
            onOpenChange={(open) => {
              if (!open) setLegal(null);
            }}
          />
        </Suspense>
      ) : null}
    </Card>
  );
}
