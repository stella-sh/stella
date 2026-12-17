import { Button, TextField, type ButtonSize, type ButtonVariant } from "../../kit";
import type { Style } from "../../theme";
import type { ReactNode } from "react";
import { useT } from "@/shared/i18n";
import { useMagicLinkAuth } from "@/global/auth/useMagicLinkAuth";
import {
  detectEmailProvider,
  openEmailProvider,
} from "@/global/auth/lib/email-providers";

type MagicLinkAuthFlowProps = {
  intro?: ReactNode;
  emailLabel?: string;
  hideEmailLabel?: boolean;
  emailPlaceholder?: string;
  submitLabel?: string;
  sendingLabel?: string;
  buttonVariant?: ButtonVariant;
  buttonSize?: ButtonSize;
  autoFocus?: boolean;
  sentMessage?: ReactNode;
  openInboxLabel?: (providerName: string) => string;
  resendCooldownLabel?: (secondsLeft: number) => string;
  resendLabel?: string;
  skipLabel?: string;
  onSkip?: () => void;
  styles?: Partial<Record<"root" | "form" | "extras" | "extrasOpen" | "extrasInner" | "sent" | "openInbox" | "error" | "skip", Style>>;
};

export function MagicLinkAuthFlow({
  intro,
  emailLabel: emailLabelProp,
  hideEmailLabel = false,
  emailPlaceholder: emailPlaceholderProp,
  submitLabel: submitLabelProp,
  sendingLabel: sendingLabelProp,
  buttonVariant = "primary",
  buttonSize = "md",
  autoFocus = false,
  sentMessage: sentMessageProp,
  openInboxLabel: openInboxLabelProp,
  resendCooldownLabel: resendCooldownLabelProp,
  resendLabel: resendLabelProp,
  skipLabel: skipLabelProp,
  onSkip,
  styles = {},
}: MagicLinkAuthFlowProps) {
  const t = useT();
  const emailLabel = emailLabelProp ?? t("global.auth.emailLabel");
  const emailPlaceholder =
    emailPlaceholderProp ?? t("global.auth.emailPlaceholder");
  const submitLabel = submitLabelProp ?? t("global.auth.sendSignInEmail");
  const sendingLabel = sendingLabelProp ?? t("global.auth.sending");
  const sentMessage = sentMessageProp ?? t("global.auth.checkInbox");
  const openInboxLabel =
    openInboxLabelProp ??
    ((provider: string) => t("global.auth.openInbox", { provider }));
  const resendCooldownLabel =
    resendCooldownLabelProp ??
    ((secondsLeft: number) =>
      t("global.auth.resendIn", { seconds: secondsLeft }));
  const resendLabel = resendLabelProp ?? t("global.auth.resendEmail");
  const skipLabel = skipLabelProp ?? t("global.auth.skipForNow");
  const {
    email,
    setEmail,
    status,
    sentToEmail,
    error,
    handleMagicLinkSubmit,
    resend,
    resendCooldownSeconds,
    isResending,
  } = useMagicLinkAuth();

  const normalized = email.trim().toLowerCase();
  const matchesSent = sentToEmail !== null && normalized === sentToEmail;
  const showExtras = matchesSent && (status === "sent" || status === "verifying");
  const provider = showExtras ? detectEmailProvider(normalized) : null;

  const inFlight = status === "sending" || isResending;
  const resendDisabled = matchesSent && (resendCooldownSeconds > 0 || isResending);
  const submitDisabled =
    !normalized || inFlight || status === "verifying" || resendDisabled;

  const submitText =
    status === "sending"
      ? sendingLabel
      : status === "verifying"
        ? t("global.auth.signingIn")
        : isResending
          ? sendingLabel
          : matchesSent
            ? resendCooldownSeconds > 0
              ? resendCooldownLabel(resendCooldownSeconds)
              : resendLabel
            : submitLabel;

  const onSubmit = () => {
    if (submitDisabled) return;
    if (matchesSent) {
      void resend();
    } else {
      void handleMagicLinkSubmit();
    }
  };

  return (
    <col w="full" {...styles.root}>
      {intro}
      <col w="full" {...styles.form}>
        <TextField
          id="magic-link-email"
          label={emailLabel}
          hideLabel={hideEmailLabel}
          placeholder={emailPlaceholder}
          value={email}
          onValueChange={setEmail}
          onSubmit={onSubmit}
          inputMode="email"
          autofill="email"
          spellcheck={false}
          autoFocus={autoFocus}
        />
        <Button variant={buttonVariant} size={buttonSize} w="full" disabled={submitDisabled} onPress={onSubmit}>
          {submitText}
        </Button>
      </col>

      <col w="full" h={showExtras ? undefined : 0} clip={0} layout={0.28} {...styles.extras} {...(showExtras ? styles.extrasOpen : null)} inert={!showExtras}>
        <col w="full" {...styles.extrasInner}>
          {sentMessage ? (
            typeof sentMessage === "string" ? <text w="full" {...styles.sent}>{sentMessage}</text> : sentMessage
          ) : null}
          {provider ? (
            <Button variant="primary" size={buttonSize} w="full" onPress={() => openEmailProvider(provider)}>
              {openInboxLabel(provider.name)}
            </Button>
          ) : null}
        </col>
      </col>

      {error ? <text w="full" {...styles.error}>{error}</text> : null}

      {onSkip ? (
        <Button variant="ghost" onPress={onSkip}>
          {skipLabel}
        </Button>
      ) : null}
    </col>
  );
}
