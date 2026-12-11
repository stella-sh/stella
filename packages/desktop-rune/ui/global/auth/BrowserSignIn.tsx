import { Button, TextField } from "../../kit";
import { useAuthDialog } from "./AuthDialog.styles";
import { useCallback, useEffect, useState } from "react";
import type { BrowserSignInFailure, BrowserSignInResult } from "@stella/contracts/desktop/browser-sign-in";
import { useT } from "@/shared/i18n";
import type { SignInFrom } from "@stella/contracts/telemetry/anonymous-counts";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { takeSignInFrom } from "./sign-in-from";

type Phase = "idle" | "opening" | "waiting" | "finishing";

const FAILURE_KEYS: Record<BrowserSignInFailure, string> = {
  unreachable: "global.auth.browserUnreachable",
  start_failed: "global.auth.browserStartFailed",
  open_failed: "global.auth.browserOpenFailed",
  unknown_request: "global.auth.browserStale",
  bad_code: "global.auth.browserBadCode",
  save_failed: "global.auth.finishFailed",
};

// One automatic browser open per time the sign-in dialog is shown, however often it redraws.
let autoStarted = false;

/** The sign-in dialog closed: the next time it opens, it opens the browser again. */
export const resetBrowserSignInAutoStart = () => {
  autoStarted = false;
};

/**
 * Desktop sign-in: the person signs in on stella.sh in their own browser, which hands the session
 * back on `stella://sign-in`; the code it shows is typed here when that link doesn't reach the app.
 */
export function BrowserSignIn({ autoStart = false, from: shownFrom }: { autoStart?: boolean; from?: SignInFrom }) {
  const s = useAuthDialog();
  // Where this sign-in was asked for, read once per showing (anonymous `signin_started`).
  const [from] = useState<SignInFrom>(() => {
    const noted = takeSignInFrom();
    return shownFrom ?? noted;
  });
  const t = useT();
  const [phase, setPhase] = useState<Phase>(() => (autoStart && !autoStarted ? "opening" : "idle"));
  const [failure, setFailure] = useState<BrowserSignInFailure | null>(null);
  const [code, setCode] = useState("");

  const settle = useCallback((result: BrowserSignInResult, before: Phase) => {
    if (result.ok) {
      setFailure(null);
      setPhase("finishing");
      return;
    }
    setFailure(result.reason);
    setPhase(before);
  }, []);

  const open = useCallback(() => {
    setFailure(null);
    setPhase("opening");
  }, []);

  useEffect(() => {
    if (phase !== "opening") return;
    autoStarted = true;
    let current = true;
    void window.desktop!.system.startBrowserSignIn()
      .catch((): BrowserSignInResult => ({ ok: false, reason: "start_failed" }))
      .then((result) => {
        // Counted once the browser really opened, whether or not this dialog is still shown.
        if (result.ok) recordAnonymousCount({ type: "signin_started", from });
        if (!current) return;
        if (result.ok) setPhase("waiting");
        else settle(result, "idle");
      });
    return () => {
      current = false;
    };
  }, [from, phase, settle]);

  // The link from the browser lands in the app directly; this shows how it went. Optional
  // call, as in BackendAuthProvider: an older host mid-update doesn't have it.
  useEffect(
    () => window.desktop?.system.onBrowserSignInResult?.((result) => settle(result, "waiting")),
    [settle],
  );

  const submitCode = () => {
    if (!code.trim() || phase === "finishing") return;
    setFailure(null);
    setPhase("finishing");
    void window.desktop!.system.finishBrowserSignIn({ input: code })
      .catch((): BrowserSignInResult => ({ ok: false, reason: "unreachable" }))
      .then((result) => settle(result, "waiting"));
  };

  const error = failure ? <text w="full" {...s.authDialogError}>{t(FAILURE_KEYS[failure])}</text> : null;

  if (phase === "idle") {
    return (
      <>
        <col {...s.authDialogHero}>
          <text w="full" textAlign="center" {...s.authDialogHeadline}>{t("global.auth.welcomeTitle")}</text>
          <text w="full" textAlign="center" {...s.authDialogSub}>{t("global.auth.welcomeSub")}</text>
        </col>
        <col {...s.authDialogForm}>
          <Button variant="primary" size="lg" w="full" onPress={open}>
            {t("global.auth.browserContinue")}
          </Button>
          {error}
        </col>
      </>
    );
  }

  return (
    <>
      <col {...s.authDialogHero}>
        <text w="full" textAlign="center" {...s.authDialogHeadline}>{t("global.auth.browserWaitingTitle")}</text>
      </col>
      <col {...s.authDialogGoogleWrap}>
        <Button size="lg" w="full" disabled={phase !== "waiting"} onPress={open}>
          {t("global.auth.browserOpenAgain")}
        </Button>
      </col>
      <row {...s.authDialogMethodDivider}>
        <box {...s.authDialogMethodDividerLine} />
        <text {...s.authDialogMethodDividerText}>{t("global.auth.browserOrCode")}</text>
        <box {...s.authDialogMethodDividerLine} />
      </row>
      <col w="full" {...s.authDialogForm}>
        <TextField id="browser-sign-in-code" code label={t("global.auth.browserCodeLabel")} hideLabel placeholder={t("global.auth.browserCodeLabel")} value={code} onValueChange={setCode} onSubmit={submitCode} spellcheck={false} />
        <Button variant="primary" size="lg" w="full" disabled={!code.trim()} busy={phase === "finishing"} onPress={() => submitCode()}>
          {phase === "finishing" ? t("global.auth.signingIn") : t("global.auth.browserCodeSubmit")}
        </Button>
        {error}
      </col>
    </>
  );
}
