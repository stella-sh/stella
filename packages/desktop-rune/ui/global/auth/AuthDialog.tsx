import { Button, Icons, type IconData, Dialog, DialogBody, DialogCloseButton } from "../../kit";
import { useAuthDialog } from "./AuthDialog.styles";
import { useCallback, useEffect, useState } from "react";
import { MagicLinkAuthFlow } from "./MagicLinkAuthFlow";
import { authClient } from "@/global/auth/lib/auth-client";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { accountLabel, useAccountHint } from "@/global/auth/hooks/use-account-hint";
import { useAuthBootstrapState } from "@/global/auth/BackendAuthProvider";
import { RememberedAccountSignIn } from "./RememberedAccountSignIn";
import { dropAfterSignIn } from "@/global/auth/sign-in-then";
import { stageHeldSendForRedirect } from "@/features/chat/held-send";
import { startBrowserGoogleSignIn } from "@/global/auth/services/account-connection";
import { refreshAuthSession } from "@/global/auth/services/auth-session";
import { useT } from "@/shared/i18n";
import { BrowserSignIn, resetBrowserSignInAutoStart } from "./BrowserSignIn";
import type { SignInFrom } from "@stella/contracts/telemetry/anonymous-counts";

interface AuthDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type SocialSignInResult = {
  data?: {
    url?: string;
  } | null;
  error?: {
    message?: string;
    statusText?: string;
  } | null;
};

export const AuthDialog = ({ open, onOpenChange }: AuthDialogProps) => {
  const s = useAuthDialog();
  const t = useT();
  const { hasConnectedAccount } = useAuthSessionState();
  const bootstrapStatus = useAuthBootstrapState().status;
  const signedIn = hasConnectedAccount && bootstrapStatus === "ready";
  useEffect(() => {
    if (signedIn && open) onOpenChange(false);
  }, [signedIn, open, onOpenChange]);
  // Each showing opens the browser once, whether the dialog closes or goes away with its route.
  useEffect(() => {
    if (!open) return;
    return resetBrowserSignInAutoStart;
  }, [open]);
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) dropAfterSignIn();
      onOpenChange(next);
    },
    [onOpenChange],
  );

  return (
    <Dialog id="auth-dialog" open={open} onOpenChange={handleOpenChange} fit label={t("global.auth.welcomeTitle")}>
        <row {...s.authDialogClose}>
          <DialogCloseButton />
        </row>
        <DialogBody><col w="full" {...s.authDialogBody}>
          <SignInChoices onDismiss={() => handleOpenChange(false)} />
        </col></DialogBody>
    </Dialog>
  );
};

function SignInChoices({ onDismiss }: { onDismiss: () => void }) {
  const hint = useAccountHint();
  const [showMethods, setShowMethods] = useState(false);
  if (hint === undefined) return null;
  const account = accountLabel(hint);
  if (hint?.signedOut && account && !showMethods) {
    return (
      <RememberedAccountSignIn hint={hint} account={account} onSignIn={() => setShowMethods(true)} onDismiss={onDismiss} />
    );
  }
  return <AuthMethods autoStart />;
}

/**
 * The ways to sign in. The desktop app signs in through the person's own browser (`autoStart`
 * opens it right away, for a dialog someone opened by pressing "Sign in"); the web chat offers
 * Google, a passkey and an emailed link in the page.
 */
export function AuthMethods({ autoStart = false, from }: { autoStart?: boolean; from?: SignInFrom } = {}) {
  if (window.desktop) return <BrowserSignIn autoStart={autoStart} from={from} />;
  return <WebAuthMethods />;
}

function WebAuthMethods() {
  const s = useAuthDialog();
  const t = useT();
  return (
    <>
      <col {...s.authDialogHero}>
        <text w="full" textAlign="center" {...s.authDialogHeadline}>{t("global.auth.welcomeTitle")}</text>
        <text w="full" textAlign="center" {...s.authDialogSub}>{t("global.auth.welcomeSubWeb")}</text>
      </col>
      <GoogleAuthButton />
      <PasskeyAuthButton />
      <row {...s.authDialogMethodDivider}>
        <box {...s.authDialogMethodDividerLine} />
        <text {...s.authDialogMethodDividerText}>{t("global.auth.orUseEmail")}</text>
        <box {...s.authDialogMethodDividerLine} />
      </row>
      <MagicLinkAuthFlow hideEmailLabel emailPlaceholder={t("global.auth.emailPlaceholder")} autoFocus buttonVariant="primary" buttonSize="lg" submitLabel={t("common.continue")} sendingLabel={t("global.auth.sending")} resendLabel={t("global.auth.resendEmail")} sentMessage={t("global.auth.magicLinkSentDesktop")} styles={{ form: s.authDialogForm, extras: s.authDialogExtras, extrasOpen: s.authDialogExtrasOpen, extrasInner: s.authDialogExtrasInner, sent: s.authDialogSent, error: s.authDialogError }} />
    </>
  );
}

/** Google's page replaces this one; it comes back signed in. */
function GoogleAuthButton() {
  const s = useAuthDialog();
  const t = useT();
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSignIn = useCallback(async () => {
    setError(null);
    setIsSigningIn(true);
    // A message waiting for the sign-in goes with the tab, to send when it comes back signed in.
    stageHeldSendForRedirect();
    try {
      const result = (await startBrowserGoogleSignIn()) as SocialSignInResult | undefined;
      if (result?.error) {
        setError(result.error.message || result.error.statusText || t("global.auth.googleStartFailed"));
        setIsSigningIn(false);
      }
    } catch {
      setError(t("global.auth.googleStartFailed"));
      setIsSigningIn(false);
    }
  }, [t]);

  return (
    <col {...s.authDialogGoogleWrap}>
      <Button size="lg" w="full" icon={GOOGLE_G} busy={isSigningIn} onPress={() => void handleSignIn()}>
        {isSigningIn ? t("global.auth.googleWaiting") : t("global.auth.googleContinue")}
      </Button>
      {error ? <text w="full" {...s.authDialogError}>{error}</text> : null}
    </col>
  );
}

/** Passkeys bind to the auth domain, so only the web chat offers them. */
function PasskeyAuthButton() {
  const s = useAuthDialog();
  const t = useT();
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSignIn = useCallback(async () => {
    setError(null);
    setIsSigningIn(true);
    try {
      const result = await authClient.signIn.passkey();
      if (result.error) {
        setError(result.error.message || t("global.auth.passkeyFailed"));
        return;
      }
      await refreshAuthSession();
    } catch {
      setError(t("global.auth.passkeyFailed"));
    } finally {
      setIsSigningIn(false);
    }
  }, [t]);

  return (
    <col {...s.authDialogGoogleWrap}>
      <Button size="lg" w="full" icon={Icons.stella.KeyRound} busy={isSigningIn} onPress={() => void handleSignIn()}>
        {t("global.auth.passkeyContinue")}
      </Button>
      {error ? <text w="full" {...s.authDialogError}>{error}</text> : null}
    </col>
  );
}

/** Google's "G", in its own colours (the brand mark). */
const GOOGLE_G: IconData = { name: "auth/google-g", view: 18, body: '<path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.91c1.7-1.57 2.69-3.89 2.69-6.62Z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.95-2.18l-2.91-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.71H.96v2.33A9 9 0 0 0 9 18Z"/><path fill="#FBBC05" d="M3.97 10.71A5.41 5.41 0 0 1 3.69 9c0-.59.1-1.16.28-1.71V4.96H.96A9 9 0 0 0 0 9c0 1.45.35 2.82.96 4.04l3.01-2.33Z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58C13.46.89 11.42 0 9 0A9 9 0 0 0 .96 4.96l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z"/>' };
