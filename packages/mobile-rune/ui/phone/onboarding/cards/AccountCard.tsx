import { useCallback, useEffect, useRef, useState } from "react";
import { isEngineConnectionUsable, type EngineConnection, type EngineProvider } from "@stella/contracts/backend/engines";
import { useT } from "@/shared/i18n";
import { backendClient } from "@/platform/backend/backend-client";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { nativeSignIn, type NativeSignInResult } from "../../../../../desktop-rune/ui/global/auth/native-sign-in";
import { rune } from "../../../../../desktop-rune/ui/chat/engine";
import { Icon, Icons, type IconData } from "../../../../../desktop-rune/ui/kit";
import { alpha, radius } from "../../../../../desktop-rune/ui/theme";
import { APPLE_LOGO, errorText, Field, notifySuccess, Spinner, tapLight, Button } from "../../kit";
import { glyph } from "../../icons";
import { rt } from "../../kit";
import { onboardingGlyph } from "../glyphs";
import { Actions, Card, CardLabel, CARD_TEXT, SettledCard, SPRING_LAYOUT, useCardFieldFocus, useOnboardingColors } from "../card";

type EngineSpec = { provider: EngineProvider; icon: () => IconData; name: string; descKey: string; pasteHintKey: string; placeholderKey: string; againKey: string };

const ENGINES: EngineSpec[] = [
  {
    provider: "anthropic",
    icon: () => onboardingGlyph("asterisk"),
    name: "Claude",
    descKey: "mobile.onboarding.account.claudeDesc",
    pasteHintKey: "mobile.engineAccounts.pasteHintClaude",
    placeholderKey: "mobile.engineAccounts.pastePlaceholder",
    againKey: "mobile.engineAccounts.openClaudeAgain",
  },
  {
    provider: "chatgpt",
    icon: () => Icons.stella.MessageSquare,
    name: "ChatGPT",
    descKey: "mobile.onboarding.account.chatgptDesc",
    pasteHintKey: "mobile.engineAccounts.pasteHintChatgpt",
    placeholderKey: "mobile.engineAccounts.pastePlaceholderUrl",
    againKey: "mobile.engineAccounts.openChatgptAgain",
  },
];

const LINK = rt(13, 600, -0.1);
const FIELD = rt(14, 400);
const PASTE_H = 44;

const openAuthorizePage = (url: string) => void rune().shell.openExternal(url, { inApp: true });

/**
 * packages/mobile's useEngineConnect, for Stella's cloud: the provider's sign-in opens in the
 * in-app browser, and the code (Claude) or the address it lands on (ChatGPT) comes back pasted.
 */
function useEngineLink(provider: EngineProvider) {
  const [attempt, setAttempt] = useState<{ id: string; url: string } | null>(null);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    setPasted("");
    try {
      const next =
        provider === "chatgpt"
          ? await backendClient.call("engines.startConnect", { provider: "chatgpt" }).then((r) => ({ id: r.connectId, url: r.authorizeUrl }))
          : await backendClient.call("engines.startClaudeCloudLogin", {}).then((r) => ({ id: r.loginId, url: r.authorizeUrl }));
      setAttempt(next);
      openAuthorizePage(next.url);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }, [provider]);

  const finish = useCallback(async () => {
    const current = attemptRef.current;
    const value = pasted.trim();
    if (!current || !value) return;
    setBusy(true);
    setError(null);
    try {
      if (provider === "chatgpt") await backendClient.call("engines.finishConnect", { connectId: current.id, pastedInput: value });
      else await backendClient.call("engines.finishClaudeCloudLogin", { loginId: current.id, code: value });
      setAttempt(null);
      setPasted("");
      notifySuccess();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }, [pasted, provider]);

  const cancel = useCallback(() => {
    const current = attemptRef.current;
    if (current) {
      void (provider === "chatgpt" ? backendClient.call("engines.cancelConnect", { connectId: current.id }) : backendClient.call("engines.cancelClaudeCloudLogin", { loginId: current.id })).catch(() => undefined);
    }
    setAttempt(null);
    setPasted("");
    setError(null);
  }, [provider]);

  const paste = useCallback(async () => {
    const clip = (await rune().clipboard.readText().catch(() => "")).trim();
    if (clip) setPasted(clip);
  }, []);

  return { attempt, pasted, setPasted, busy, error, start, finish, cancel, paste, reopen: () => attempt && openAuthorizePage(attempt.url) };
}

function TextLink({ id, label, onPress, disabled = false, strong = false }: { id?: string; label: string; onPress: () => void; disabled?: boolean; strong?: boolean }) {
  const c = useOnboardingColors();
  return (
    <col id={id} role="button" label={label} focusable={!disabled} minH={32} justify="center" opacity={disabled ? 0.5 : 1} pressScale={0.96} onPress={disabled ? undefined : onPress}>
      {/* Disabled is grey, never a washed-out blue. */}
      <text {...LINK} color={strong && !disabled ? c.textInteractive : c.textMuted}>
        {label}
      </text>
    </col>
  );
}

function EngineRow({ spec, connection, disabled }: { spec: EngineSpec; connection: EngineConnection | null; disabled: boolean }) {
  const t = useT();
  const c = useOnboardingColors();
  const link = useEngineLink(spec.provider);
  const connected = connection !== null;
  const waiting = link.attempt !== null && !connected;
  const reportFocus = useCardFieldFocus();
  const focusedRef = useRef(false);
  // The field goes away (connected, cancelled) or the row does while it has focus: hand the composer back.
  useEffect(() => {
    if (waiting || !focusedRef.current) return;
    focusedRef.current = false;
    reportFocus(false);
  }, [waiting, reportFocus]);
  useEffect(
    () => () => {
      if (focusedRef.current) reportFocus(false);
    },
    [reportFocus],
  );

  return (
    <col w="full" gap={10} layout={SPRING_LAYOUT}>
      <row w="full" align="center" gap={12}>
        <box w={34} h={34} radius={radius.lg} center shrink={false} fill={connected ? alpha(c.ok, 0.14) : c.muted}>
          <Icon icon={connected ? glyph("check") : spec.icon()} size={15} color={connected ? c.ok : c.text} />
        </box>
        <col grow={1} minW={0} gap={1}>
          <text {...CARD_TEXT.rowTitle} color={c.text} maxLines={1}>
            {spec.name}
          </text>
          <text {...CARD_TEXT.rowDesc} color={c.textMuted} maxLines={2}>
            {connected ? t("mobile.onboarding.account.connectedAs", { name: connection.email ?? connection.label }) : t(spec.descKey)}
          </text>
        </col>
        {connected || waiting ? null : link.busy ? (
          <Spinner color={c.textMuted} size={18} />
        ) : (
          <Button
            id={`phone-onboarding-connect-${spec.provider}`}
            size="sm"
            variant="secondary"
            accessibilityLabel={t("mobile.onboarding.account.connectLabel", { name: spec.name })}
            label={t("mobile.onboarding.account.connect")}
            disabled={disabled}
            onPress={() => void link.start()}
          />
        )}
      </row>

      {waiting ? (
        <col id={`phone-onboarding-paste-area-${spec.provider}`} w="full" gap={8} enter={{ opacity: 0, dur: 0.22, bounce: 0 }}>
          <text {...CARD_TEXT.rowDesc} color={c.textMuted}>
            {t(spec.pasteHintKey)}
          </text>
          <Field
            id={`phone-onboarding-paste-${spec.provider}`}
            h={PASTE_H}
            px={14}
            text={FIELD}
            fill={c.background}
            value={link.pasted}
            placeholder={t(spec.placeholderKey)}
            inputMode={spec.placeholderKey.endsWith("Url") ? "url" : "text"}
            error={!!link.error}
            onChange={link.setPasted}
            onFocus={(focused) => {
              focusedRef.current = focused;
              reportFocus(focused);
              // The keyboard shrinks the scroll after focus lands; bring the field and its actions back above it.
              if (focused) setTimeout(() => void rune().scroll.intoView(`phone-onboarding-paste-area-${spec.provider}`).catch(() => undefined), 350);
            }}
            onSubmit={() => void link.finish()}
            trailing={<TextLink label={t("mobile.engineAccounts.pasteFromClipboard")} onPress={() => void link.paste()} strong />}
          />
          {link.error ? (
            <text role="alert" {...CARD_TEXT.rowDesc} color={c.danger}>
              {link.error}
            </text>
          ) : null}
          <row w="full" align="center" gap={18}>
            <TextLink label={t("mobile.common.cancel")} onPress={link.cancel} disabled={link.busy} />
            <TextLink label={t(spec.againKey)} onPress={() => link.reopen()} disabled={link.busy} />
            <box grow={1} />
            <TextLink id={`phone-onboarding-finish-${spec.provider}`} label={link.busy ? t("mobile.engineAccounts.connecting") : t("mobile.engineAccounts.finish")} onPress={() => void link.finish()} disabled={link.busy || !link.pasted.trim()} strong />
          </row>
        </col>
      ) : link.error ? (
        <text role="alert" {...CARD_TEXT.rowDesc} color={c.danger}>
          {link.error}
        </text>
      ) : null}
    </col>
  );
}

/** The phone's own Apple and Google sign-in, for a phone that so far only uses a paired computer. */
function SignInBlock({ active }: { active: boolean }) {
  const t = useT();
  const c = useOnboardingColors();
  const [pending, setPending] = useState<"apple" | "google" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const apple = nativeSignIn?.apple ?? null;
  const google = nativeSignIn?.google ?? null;

  const run = async (kind: "apple" | "google", begin: () => Promise<NativeSignInResult>) => {
    tapLight();
    setError(null);
    setPending(kind);
    try {
      const result = await begin();
      if ("error" in result) setError(result.error);
    } catch (caught) {
      setError(errorText(caught, t(kind === "apple" ? "mobile.login.appleStartFailed" : "mobile.login.googleStartFailed")));
    } finally {
      setPending(null);
    }
  };

  return (
    <col w="full" gap={10}>
      <text {...CARD_TEXT.title} color={c.text}>
        {t("mobile.onboarding.account.signInTitle")}
      </text>
      <text {...CARD_TEXT.body} color={c.textMuted}>
        {t("mobile.onboarding.account.signInBody")}
      </text>
      {apple ? (
        <Button variant="apple" icon={APPLE_LOGO} w="full" id="phone-onboarding-sign-in-apple" label={t("mobile.login.continueWithApple")} busy={pending === "apple"} disabled={!active || pending !== null}  onPress={() => void run("apple", apple)} />
      ) : null}
      {google ? (
        <Button variant="secondary" w="full" id="phone-onboarding-sign-in-google" label={pending === "google" ? t("mobile.login.openingGoogle") : t("mobile.login.continueWithGoogle")} disabled={!active || pending !== null} onPress={() => void run("google", () => google(null))} />
      ) : null}
      {error ? (
        <text role="alert" {...CARD_TEXT.rowDesc} color={c.danger}>
          {error}
        </text>
      ) : null}
    </col>
  );
}

export function AccountCard({ active, answered, signedIn, email, onAnswer }: { active: boolean; answered: "done" | "skipped" | undefined; signedIn: boolean; email: string | null; onAnswer: (answer: "done" | "skipped") => void }) {
  const t = useT();
  const c = useOnboardingColors();
  const engines = useCloudEngines(signedIn);
  const connections = (engines?.connections ?? []).filter(isEngineConnectionUsable);
  const connectedNames = ENGINES.filter((spec) => connections.some((row) => row.provider === spec.provider)).map((spec) => spec.name);
  const anythingDone = signedIn || connectedNames.length > 0;

  if (answered) {
    const parts = [signedIn ? (email ?? "") : t("mobile.onboarding.account.guestSettled"), ...connectedNames].filter(Boolean);
    return (
      <SettledCard
        icon={signedIn ? glyph("check") : Icons.stella.User}
        tone={signedIn ? "success" : "neutral"}
        title={signedIn ? t("mobile.onboarding.account.settledSignedIn") : t("mobile.onboarding.account.settledGuest")}
        description={parts.join(" · ")}
      />
    );
  }

  return (
    <Card>
      {signedIn ? (
        <row w="full" align="center" gap={12} enter={{ opacity: 0, dur: 0.24, bounce: 0 }}>
          <box w={34} h={34} radius={radius.lg} center shrink={false} fill={alpha(c.ok, 0.14)}>
            <Icon icon={glyph("check")} size={13} color={c.ok} />
          </box>
          <col grow={1} minW={0} gap={1}>
            <text {...CARD_TEXT.rowTitle} color={c.text} maxLines={1}>
              {t("mobile.onboarding.account.settledSignedIn")}
            </text>
            {email ? (
              <text {...CARD_TEXT.rowDesc} color={c.textMuted} maxLines={1}>
                {email}
              </text>
            ) : null}
          </col>
        </row>
      ) : (
        <SignInBlock active={active} />
      )}

      {signedIn ? (
        <>
          <box w="full" h={0.5} fill={c.border} />
          <col w="full" gap={4}>
            <CardLabel>{t("mobile.onboarding.account.subscriptionsLabel")}</CardLabel>
            <text {...CARD_TEXT.body} color={c.textMuted}>
              {t("mobile.onboarding.account.subscriptionsBody")}
            </text>
          </col>
          <col w="full" gap={12}>
            {ENGINES.map((spec) => (
              <EngineRow
                key={spec.provider}
                spec={spec}
                connection={connections.find((row) => row.provider === spec.provider && row.active) ?? connections.find((row) => row.provider === spec.provider) ?? null}
                disabled={!active}
              />
            ))}
          </col>
        </>
      ) : null}

      <Actions>
        {anythingDone ? (
          <Button variant="primary" grow id="phone-onboarding-account-continue" label={t("mobile.common.continue")} onPress={() => onAnswer("done")} disabled={!active} />
        ) : (
          <Button variant="secondary" id="phone-onboarding-account-skip" label={t("mobile.onboarding.account.skip")} onPress={() => onAnswer("skipped")} disabled={!active} grow />
        )}
      </Actions>
    </Card>
  );
}
