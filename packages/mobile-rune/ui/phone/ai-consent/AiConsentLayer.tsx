import { useState } from "react";
import { PRIVACY_POLICY } from "@stella/contracts/legal-text";
import { useT } from "@/shared/i18n";
import { I18nProviderBase } from "@/shared/i18n/I18nProvider";
import { ThemeProvider, useTokens } from "../../../../desktop-rune/ui/theme";
import { isSelfHostedLaunch } from "../../../js/servers";
import { usePhoneInsets } from "../insets";
import { CloseButton, PrimaryButton, rt, useRn } from "../kit";
import { aiConsent, useAiConsentAsking, useAiConsentRoute } from "./ai-consent";

// The AI data-sharing ask (App Review 5.1.1(i)/5.1.2(i)) as a short sheet from the bottom: what is
// sent, who receives it, the Privacy Policy, and an explicit Continue. "Not now" (or a tap outside)
// sends nothing. The full disclosure lives in the Privacy Policy; ai-consent.ts keys the stored
// answer to that text, so changing this sheet's wording never asks again. The policy opens as a
// page sheet above it (the kit's dialogs sit on a lower layer than this one).

const RAISE = 210;
const SIDE = 24;
const RADIUS = 22;
const PAGE_RADIUS = 12;
const PAGE_GAP = 10;

const F = {
  title: rt(20, 600, -0.45, 26),
  body: rt(17, 400, -0.15, 23),
  note: rt(14, 400, -0.05, 20),
  link: rt(14, 500, -0.05, 20),
  agree: rt(17, 600, -0.3),
  decline: rt(15, 500),
  pageTitle: rt(17, 600, -0.4),
  pageDone: rt(17, 600),
  policy: rt(14, 400, 0, 21),
} as const;

/** The light scrim: 0.1 over the status bar (about the top 7 % of a phone), easing to 0.32 below it. */
const LIGHT_SCRIM = { angle: 180, stops: [[0, "rgba(0,0,0,0.1)"], [0.07, "rgba(0,0,0,0.1)"], [0.15, "rgba(0,0,0,0.32)"], [1, "rgba(0,0,0,0.32)"]] as [number, string][] };

export function AiConsentLayer() {
  const asking = useAiConsentAsking();
  return asking ? (
    <I18nProviderBase>
      <ThemeProvider>
        <AiConsentSheet />
      </ThemeProvider>
    </I18nProviderBase>
  ) : null;
}

function AiConsentSheet() {
  const t = useT();
  const c = useRn();
  const tokens = useTokens();
  const insets = usePhoneInsets();
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const route = useAiConsentRoute();
  // Dark: a raised surface and a deeper scrim, so the sheet stands off the black page behind it.
  const fill = c.dark ? tokens.c.card : c.background;

  return (
    <>
      {/* Light: the scrim stays light behind the status bar, so iOS keeps its time and icons dark there (over the full .32 they turned white on grey, 2.2:1). */}
      <box fixed absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} raise={RAISE} inert enter={{ opacity: 0, dur: 0.28, bounce: 0 }} {...(c.dark ? { fill: "rgba(0,0,0,0.55)" } : { gradient: LIGHT_SCRIM })} />
      <col
        id="phone-ai-consent"
        role="dialog"
        label={t("mobile.aiConsent.title")}
        fixed
        absolute={{ left: -1, right: -1, bottom: -1 }}
        raise={RAISE + 1}
        fill={fill}
        corners={[RADIUS, RADIUS, 0, 0]}
        clip={RADIUS}
        border={c.dark ? c.borderStrong : c.border}
        borderWidth={0.5}
        px={SIDE + 1}
        pt={28}
        pb={Math.max(insets.bottom, 16) + 9}
        modal={{ clickOutside: !privacyOpen }}
        onDismiss={privacyOpen ? undefined : aiConsent.decline}
        enter={{ y: 420, dur: 0.38, bounce: 0 }}
      >
        <text role="heading" {...F.title} color={c.text}>
          {t("mobile.aiConsent.title")}
        </text>
        <text {...F.body} color={c.text} mt={10} selectable>
          {route === "computer" ? t("mobile.aiConsent.bodyComputer") : isSelfHostedLaunch ? t("mobile.aiConsent.bodySelfHosted") : t("mobile.aiConsent.body")}
        </text>
        <row mt={10} gap={4} align="center" wrap>
          {isSelfHostedLaunch || route === "computer" ? null : (
            <text {...F.note} color={c.textMuted}>
              {t("mobile.aiConsent.selfHost")}
            </text>
          )}
          <text id="phone-ai-consent-privacy" role="link" {...F.link} color={c.textMuted} underline onPress={() => setPrivacyOpen(true)}>
            {t("mobile.aiConsent.privacy")}
          </text>
        </row>
        <col w="full" gap={4} mt={24}>
          <PrimaryButton id="phone-ai-consent-agree" label={t("mobile.aiConsent.agree")} onPress={aiConsent.agree} />
          <PrimaryButton id="phone-ai-consent-decline" variant="ghost" label={t("mobile.aiConsent.decline")} onPress={aiConsent.decline} />
        </col>
      </col>
      {privacyOpen ? <PrivacyPage onClose={() => setPrivacyOpen(false)} /> : null}
    </>
  );
}

/** The Privacy Policy as a page sheet over the consent sheet, as packages/mobile's LegalSheet. */
function PrivacyPage({ onClose }: { onClose: () => void }) {
  const t = useT();
  const c = useRn();
  const insets = usePhoneInsets();
  return (
    <col
      id="phone-ai-consent-privacy-page"
      role="dialog"
      label={t("global.legal.privacy.title")}
      fixed
      absolute={{ left: 0, top: insets.top + PAGE_GAP, right: 0, bottom: 0 }}
      raise={RAISE + 2}
      fill={c.background}
      corners={[PAGE_RADIUS, PAGE_RADIUS, 0, 0]}
      clip={PAGE_RADIUS}
      borderSides={[0.5, 0, 0, 0]}
      border={c.border}
      modal={{}}
      onDismiss={onClose}
      enter={{ y: 900, dur: 0.42, bounce: 0 }}
    >
      <row align="center" justify="between" px={20} py={14} borderSides={[0, 0, 1, 0]} border={c.border} shrink={false}>
        <text role="heading" {...F.pageTitle} color={c.text}>
          {t("global.legal.privacy.title")}
        </text>
        <CloseButton id="phone-ai-consent-privacy-done" label={t("mobile.common.done")} onPress={onClose} />
      </row>
      <col grow={1} minH={0} scrollY px={20} pt={16} pb={insets.bottom + 24}>
        <text {...F.policy} color={c.text} selectable>
          {PRIVACY_POLICY}
        </text>
      </col>
    </col>
  );
}
