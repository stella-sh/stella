import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import { useT } from "@/shared/i18n";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { Icons } from "../../../../../desktop-rune/ui/kit";
import { glyph } from "../../icons";
import { Button, tapLight } from "../../kit";
import { usePhoneAi } from "../../connect-ai/ai-ready";
import { Actions, Card, CardLabel, CARD_TEXT, SettledCard, useOnboardingColors } from "../card";
import { ENGINES, EngineRow } from "./AccountCard";

// Stella runs on the user's own AI. A phone with no computer and nothing connected gets one card:
// a ChatGPT plan right here (and Claude, where the account's cloud can run it), the other ways
// (free Google AI Studio and OpenRouter keys, any API key, the computer) on the connect card, or
// look around first: Messages, shared Views and Apps work without an AI.

export function AiCard({
  active,
  answered,
  signedIn,
  onConnect,
  onAnswer,
}: {
  active: boolean;
  answered: "done" | "skipped" | undefined;
  signedIn: boolean;
  onConnect: () => void;
  onAnswer: (answer: "done" | "skipped") => void;
}) {
  const t = useT();
  const c = useOnboardingColors();
  const ai = usePhoneAi();
  const engines = useCloudEngines(signedIn);
  const connections = (engines?.connections ?? []).filter(isEngineConnectionUsable);
  const offered = ENGINES.filter((spec) => spec.provider === "chatgpt" || ai.cloudContainers);
  const connected = ai.ready === true;

  if (answered) {
    return answered === "done" || connected ? (
      <SettledCard icon={glyph("check")} tone="success" title={t("mobile.onboarding.ai.settledTitle")} />
    ) : (
      <SettledCard icon={Icons.stella.Plug} title={t("mobile.onboarding.ai.settledSkippedTitle")} description={t("mobile.onboarding.ai.settledSkippedBody")} />
    );
  }

  return (
    <Card>
      <text {...CARD_TEXT.title} color={c.text}>
        {t("mobile.connectAi.title")}
      </text>
      {signedIn ? (
        <>
          <col w="full" gap={4}>
            <CardLabel>{t("mobile.connectAi.planSection")}</CardLabel>
          </col>
          <col w="full" gap={12}>
            {offered.map((spec) => (
              <EngineRow
                key={spec.provider}
                spec={spec}
                connection={connections.find((row) => row.provider === spec.provider && row.active) ?? connections.find((row) => row.provider === spec.provider) ?? null}
                disabled={!active}
              />
            ))}
          </col>
          <box w="full" h={0.5} fill={c.border} />
          <text {...CARD_TEXT.body} color={c.textMuted}>
            {t("mobile.onboarding.ai.otherWays")}
          </text>
        </>
      ) : (
        <text {...CARD_TEXT.body} color={c.textMuted}>
          {t("mobile.onboarding.ai.signedOutBody")}
        </text>
      )}
      <Actions>
        {connected ? (
          <Button variant="primary" grow id="phone-onboarding-ai-continue" label={t("mobile.common.continue")} onPress={() => onAnswer("done")} disabled={!active} />
        ) : signedIn ? (
          <>
            <Button
              variant="primary"
              grow
              id="phone-onboarding-ai-more"
              label={t("mobile.onboarding.ai.moreWays")}
              disabled={!active}
              onPress={() => {
                tapLight();
                onConnect();
              }}
            />
            <Button variant="secondary" id="phone-onboarding-ai-later" label={t("mobile.connectAi.lookAround")} onPress={() => onAnswer("skipped")} disabled={!active} />
          </>
        ) : (
          <>
            <Button
              variant="primary"
              grow
              id="phone-onboarding-ai-sign-in"
              label={t("mobile.connectAi.signIn")}
              disabled={!active}
              onPress={() => {
                tapLight();
                SIGN_IN_TOAST_ACTION.onClick();
              }}
            />
            <Button variant="secondary" id="phone-onboarding-ai-later" label={t("mobile.connectAi.lookAround")} onPress={() => onAnswer("skipped")} disabled={!active} />
          </>
        )}
      </Actions>
    </Card>
  );
}