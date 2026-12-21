import { useCallback, useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { backendClient } from "@/platform/backend/backend-client";
import { Icon } from "../../../../../desktop-rune/ui/kit";
import { glyph } from "../../icons";
import { rt, Button } from "../../kit";
import { notifySuccess, tapLight } from "../../kit";
import { Actions, Card, CARD_TEXT, SettledCard, useOnboardingColors } from "../card";
import { useAppVisible } from "../use-app-visible";
import { connectGoogleInApp } from "../../connect-claim";

const STATUS_POLL_MS = 3000;

type Phase = "idle" | "opening" | "waiting" | "connected" | "error";

const GMAIL_MARK =
  '<g transform="translate(0 3) scale(0.272727) translate(-52 -42)"><path fill="#4285f4" d="M58 108h14V74L52 59v43c0 3.32 2.69 6 6 6"/><path fill="#34a853" d="M120 108h14c3.32 0 6-2.69 6-6V59l-20 15"/><path fill="#fbbc04" d="M120 48v26l20-15v-8c0-7.42-8.47-11.65-14.4-7.2"/><path fill="#ea4335" d="M72 74V48l24 18 24-18v26L96 92"/><path fill="#c5221f" d="M52 51v8l20 15V48l-5.6-4.2c-5.94-4.45-14.4-.22-14.4 7.2"/></g>';

const CONNECTED = rt(13.5, 500);

const readConnected = async () => (await backendClient.call("integrations.status", { id: "gmail" })).connected;

export function GmailCard({ active, answered, onAnswer }: { active: boolean; answered: "done" | "skipped" | undefined; onAnswer: (answer: "done" | "skipped") => void }) {
  const t = useT();
  const c = useOnboardingColors();
  const visible = useAppVisible();
  const [phase, setPhase] = useState<Phase>("idle");

  useEffect(() => {
    if (answered) return;
    let cancelled = false;
    void readConnected()
      .then((connected) => {
        if (!cancelled && connected) setPhase((current) => (current === "idle" ? "connected" : current));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [answered]);

  useEffect(() => {
    if (answered || phase !== "waiting" || !visible) return;
    let cancelled = false;
    const check = () => {
      void readConnected()
        .then((connected) => {
          if (cancelled || !connected) return;
          notifySuccess();
          setPhase("connected");
        })
        .catch(() => undefined);
    };
    check();
    const timer = setInterval(check, STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [answered, visible, phase]);

  const connect = useCallback(async () => {
    tapLight();
    setPhase("opening");
    try {
      const { url } = await backendClient.call("integrations.connectLink", { id: "gmail" });
      setPhase("waiting");
      // Google's sign-in runs over the app; closing it (or a failure, already explained in a toast)
      // puts the card back as it was.
      const outcome = await connectGoogleInApp(url, { service: "gmail" });
      if (outcome === "connected") {
        notifySuccess();
        setPhase("connected");
      } else {
        setPhase((current) => (current === "waiting" ? "idle" : current));
      }
    } catch {
      setPhase("error");
    }
  }, []);

  if (answered) {
    return answered === "done" ? (
      <SettledCard icon={glyph("check")} tone="success" title={t("mobile.onboarding.gmail.settledTitle")} />
    ) : (
      <SettledCard icon={glyph("mail")} title={t("mobile.onboarding.gmail.settledSkippedTitle")} />
    );
  }

  const connected = phase === "connected";

  return (
    <Card>
      <row w="full" align="center" gap={12}>
        <box w={40} h={40} radius={12} center shrink={false} fill={c.muted}>
          <icon svg={GMAIL_MARK} name="phone/onboarding/gmail" view={24} size={22} inert />
        </box>
        <col grow={1} minW={0}>
          <text {...CARD_TEXT.title} color={c.text}>
            {t("mobile.onboarding.gmail.title")}
          </text>
          {connected ? (
            <row align="center" gap={5} mt={2} enter={{ opacity: 0, dur: 0.22, bounce: 0 }}>
              <Icon icon={glyph("check")} size={13} color={c.ok} />
              <text {...CONNECTED} color={c.ok}>
                {t("mobile.onboarding.gmail.connected")}
              </text>
            </row>
          ) : null}
        </col>
      </row>
      <text {...CARD_TEXT.body} color={c.textMuted}>
        {t("mobile.onboarding.gmail.body")}
      </text>
      {phase === "error" ? (
        <text role="alert" {...CARD_TEXT.body} color={c.danger}>
          {t("mobile.onboarding.gmail.error")}
        </text>
      ) : null}
      <Actions>
        {connected ? (
          <Button variant="primary" grow id="phone-onboarding-gmail-continue" label={t("mobile.common.continue")} onPress={() => onAnswer("done")} disabled={!active} />
        ) : (
          <>
            <Button variant="primary" grow
              id="phone-onboarding-gmail-connect"
              label={phase === "waiting" ? t("mobile.onboarding.gmail.waiting") : t("mobile.onboarding.gmail.connect")}
              icon={glyph("mail")}
              onPress={() => void connect()}
              busy={phase === "opening"}
              disabled={!active}
            />
            <Button variant="secondary" id="phone-onboarding-gmail-skip" label={t("mobile.onboarding.gmail.skip")} onPress={() => onAnswer("skipped")} disabled={!active} />
          </>
        )}
      </Actions>
    </Card>
  );
}
