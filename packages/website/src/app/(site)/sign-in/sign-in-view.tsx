"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ArrowRight, MailCheck } from "lucide-react";
import {
  APP_SIGN_IN_REQUEST_ID_PATTERN,
  APP_SIGN_IN_REQUEST_PARAM,
  appSignInLink,
  formatAppSignInCode,
  normalizeAppSignInCode,
} from "@stella/contracts/app-sign-in";
import { authClient } from "@/lib/auth-client";
import { signOut } from "@/lib/sign-out";
import {
  useAuthKey,
  useDesktopBridgeAuthUser,
} from "@/lib/desktop-bridge-auth";
import { useMagicLinkAuth } from "@/lib/use-magic-link-auth";
import { isBackendConfigured } from "@/lib/backend-url";
import { SocialSignInButtons } from "@/components/auth/social-sign-in-buttons";
import { autoContinues, forgetLaunch, keepLaunch, readLaunch, setAutoContinue } from "./pending-sign-in";
import styles from "./sign-in.module.css";
import { StellaMark } from "@/components/stella-mark";

type SessionUser = {
  id?: string;
  email?: string;
  name?: string;
  isAnonymous?: boolean | null;
};

export function SignInView() {
  const configured = isBackendConfigured();

  if (!configured) {
    return (
      <main className={styles.page}>
        <div className={styles.shell}>
          <Link className={styles.brand} href="/">
            <span className={styles.brandLogo}>
              <StellaMark size={32} />
            </span>
            <span className={styles.brandText}>Stella</span>
          </Link>
          <h1 className={styles.title}>Sign-in unavailable</h1>
          <p className={styles.subtitle}>
            This build of stella.sh isn&apos;t configured to talk to the Stella
            backend. Set <code>NEXT_PUBLIC_STELLA_BACKEND_URL</code> and redeploy.
          </p>
          <Link className={styles.homeLink} href="/">
            Back to stella.sh
          </Link>
        </div>
      </main>
    );
  }

  return <ConfiguredSignInView />;
}

const readAppRequestId = (): string | null => {
  const value =
    new URLSearchParams(window.location.search)
      .get(APP_SIGN_IN_REQUEST_PARAM)
      ?.trim() ?? "";
  return APP_SIGN_IN_REQUEST_ID_PATTERN.test(value) ? value : null;
};

const subscribeNothing = () => () => {};

const useAppRequestId = (): string | null | undefined =>
  useSyncExternalStore(subscribeNothing, readAppRequestId, () => undefined);

const HANDBACK_KEY = "stella:app-sign-in:code";

const readHandback = (requestId: string): string | null => {
  try {
    const saved = JSON.parse(
      window.sessionStorage.getItem(HANDBACK_KEY) ?? "null",
    ) as { requestId?: unknown; code?: unknown } | null;
    return saved?.requestId === requestId && typeof saved.code === "string"
      ? saved.code
      : null;
  } catch {
    return null;
  }
};

const saveHandback = (requestId: string, code: string) => {
  try {
    window.sessionStorage.setItem(
      HANDBACK_KEY,
      JSON.stringify({ requestId, code }),
    );
  } catch {}
};

function ConfiguredSignInView() {
  const authKey = useAuthKey();
  const appRequestId = useAppRequestId();
  useEffect(() => {
    if (appRequestId) keepLaunch(appRequestId);
  }, [appRequestId]);

  if (authKey < 0) {
    return <MagicLinkPanel appRequestId={appRequestId ?? null} />;
  }

  return <SignedInSessionView key={authKey} appRequestId={appRequestId ?? null} />;
}

function SignedInSessionView({
  appRequestId,
}: {
  appRequestId: string | null;
}) {
  const session = authClient.useSession();
  const desktopUser = useDesktopBridgeAuthUser();
  const sessionData = session.data as { user?: SessionUser } | null | undefined;
  const user = sessionData?.user ?? desktopUser;
  const isSignedIn = Boolean(user) && user?.isAnonymous !== true;

  if (isSignedIn && user) {
    return appRequestId ? (
      <AppHandoffPanel requestId={appRequestId} user={user} />
    ) : (
      <SignedInPanel user={user} />
    );
  }

  return <MagicLinkPanel appRequestId={appRequestId} />;
}

function MagicLinkPanel({ appRequestId }: { appRequestId: string | null }) {
  const { email, hasCode, setEmail, status, error, handleMagicLinkSubmit, reset } =
    useMagicLinkAuth(
      appRequestId
        ? {
            launch: () => readLaunch(appRequestId),
            returnTo: () =>
              `/sign-in?${new URLSearchParams({ [APP_SIGN_IN_REQUEST_PARAM]: appRequestId })}`,
          }
        : {},
    );
  const continueToApp = useCallback(() => {
    if (appRequestId) setAutoContinue(appRequestId, true);
  }, [appRequestId]);

  const sending = status === "sending";
  const sent = status === "sent";

  return (
    <main className={styles.page}>
      <div className={styles.shell}>
        <Link className={styles.brand} href="/">
          <span className={styles.brandLogo}>
            <StellaMark size={32} />
          </span>
          <span className={styles.brandText}>Stella</span>
        </Link>

        {sent ? (
          <SentPanel email={email.trim()} requestId={appRequestId} hasCode={hasCode} onReset={reset} />
        ) : (
          <>
            <h1 className={styles.title}>Sign in to Stella</h1>
            <p className={styles.subtitle}>
              Use Apple, Google, or enter your email and we&apos;ll send you a
              one-time sign-in link. No password needed.
            </p>

            <SocialSignInButtons onStart={continueToApp} />

            <div className={styles.methodDivider}>
              <span>or use email</span>
            </div>

            <form
              className={styles.form}
              onSubmit={(event) => {
                continueToApp();
                void handleMagicLinkSubmit(event);
              }}
            >
              <label className={styles.field}>
                <span className={styles.label}>Email</span>
                <input
                  className={styles.input}
                  type="email"
                  name="email"
                  autoComplete="email"
                  inputMode="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={sending}
                  required
                />
              </label>

              {error ? <p className={styles.errorBanner}>{error}</p> : null}

              <button
                className={styles.button}
                type="submit"
                disabled={sending || !email.trim()}
              >
                {sending ? (
                  <>
                    <span className={styles.spinner} aria-hidden="true" />
                    Sending link…
                  </>
                ) : (
                  <>
                    Email me a sign-in link
                    <ArrowRight size={16} />
                  </>
                )}
              </button>
            </form>

            <div className={styles.divider} />

            <p className={styles.footnote}>
              By continuing you agree to our <Link href="/terms">Terms</Link>{" "}
              and <Link href="/privacy">Privacy Policy</Link>.
            </p>

            <Link className={styles.homeLink} href="/">
              Back to stella.sh
            </Link>
          </>
        )}
      </div>
    </main>
  );
}

type Handoff =
  | { kind: "confirm" }
  | { kind: "approving" }
  | { kind: "done"; code: string }
  | { kind: "ended"; reason: "expired" | "used" | "otherBrowser" }
  | { kind: "error"; message: string };

const requestApproval = async (requestId: string): Promise<Handoff> => {
  try {
    const result = await authClient.$fetch<{ code?: string }>(
      "/app-sign-in/approve",
      { method: "POST", body: { requestId, launch: readLaunch(requestId) ?? "" } },
    );
    const code = result.data?.code;
    if (code) {
      saveHandback(requestId, code);
      return { kind: "done", code };
    }
    const status = result.error?.status;
    if (status === 403 && (result.error as { error?: unknown } | null)?.error === "other_browser") {
      return { kind: "ended", reason: "otherBrowser" };
    }
    if (status === 410 || status === 409) {
      return { kind: "ended", reason: status === 410 ? "expired" : "used" };
    }
    return {
      kind: "error",
      message: "Stella couldn't finish signing in. Try again.",
    };
  } catch {
    return {
      kind: "error",
      message:
        "Stella couldn't finish signing in. Check your connection and try again.",
    };
  }
};

function AppHandoffPanel({
  requestId,
  user,
}: {
  requestId: string;
  user: SessionUser;
}) {
  const [handoff, setHandoff] = useState<Handoff>(() => {
    const code = readHandback(requestId);
    if (code) return { kind: "done", code };
    return autoContinues(requestId) ? { kind: "approving" } : { kind: "confirm" };
  });
  const [copied, setCopied] = useState(false);
  const [switching, setSwitching] = useState(false);
  const started = useRef(false);

  const openApp = useCallback(
    (code: string) => {
      window.location.href = appSignInLink("stella", { requestId, code });
    },
    [requestId],
  );

  const approve = useCallback(() => setHandoff({ kind: "approving" }), []);

  useEffect(() => {
    if (handoff.kind !== "approving" || started.current) return;
    started.current = true;
    setAutoContinue(requestId, false);
    void requestApproval(requestId).then((next) => {
      if (next.kind === "error") started.current = false;
      else if (next.kind === "done" || (next.kind === "ended" && next.reason !== "otherBrowser")) {
        forgetLaunch(requestId);
      }
      setHandoff(next);
      if (next.kind === "done") openApp(next.code);
    });
  }, [handoff.kind, openApp, requestId]);

  const switchAccount = useCallback(async () => {
    setSwitching(true);
    try {
      await signOut();
    } finally {
      setSwitching(false);
    }
  }, []);

  const copyCode = useCallback(async (code: string) => {
    try {
      await navigator.clipboard.writeText(formatAppSignInCode(code));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, []);

  return (
    <main className={styles.page}>
      <div className={styles.shell}>
        <Link className={styles.brand} href="/">
          <span className={styles.brandLogo}>
            <StellaMark size={32} />
          </span>
          <span className={styles.brandText}>Stella</span>
        </Link>

        {handoff.kind === "done" ? (
          <>
            <h1 className={styles.title}>You&apos;re signed in</h1>
            <p className={styles.subtitle}>Go back to Stella to keep going.</p>
            <button
              className={styles.button}
              type="button"
              onClick={() => openApp(handoff.code)}
            >
              Open Stella
              <ArrowRight size={16} />
            </button>
            <div className={styles.statusCard}>
              <p className={styles.statusBody}>
                If Stella didn&apos;t open, enter this code in Stella:
              </p>
              <p className={styles.handbackCode} aria-label="Sign-in code">
                {formatAppSignInCode(handoff.code)}
              </p>
              <button
                type="button"
                className={styles.linkButton}
                onClick={() => void copyCode(handoff.code)}
              >
                {copied ? "Copied" : "Copy code"}
              </button>
            </div>
          </>
        ) : handoff.kind === "ended" ? (
          <>
            <h1 className={styles.title}>
              {handoff.reason === "expired"
                ? "This sign-in has expired"
                : handoff.reason === "used"
                  ? "This sign-in was already used"
                  : "Finish in the browser Stella opened"}
            </h1>
            <p className={styles.subtitle}>
              {handoff.reason === "otherBrowser"
                ? "This page was opened in a different browser than the one Stella opened. Open the sign-in link there, or go back to Stella and sign in again."
                : "Go back to Stella and sign in again."}
            </p>
          </>
        ) : (
          <>
            <h1 className={styles.title}>Sign in to the Stella app</h1>
            <div className={styles.statusCard}>
              <div className={styles.signedInUser}>
                <p className={styles.signedInName}>
                  {user.name?.trim() || user.email || "Your account"}
                </p>
                {user.name?.trim() && user.email ? (
                  <p className={styles.signedInEmail}>{user.email}</p>
                ) : null}
              </div>
            </div>
            {handoff.kind === "error" ? (
              <p className={styles.errorBanner}>{handoff.message}</p>
            ) : null}
            <button
              className={styles.button}
              type="button"
              onClick={approve}
              disabled={handoff.kind === "approving" || switching}
            >
              {handoff.kind === "approving" ? (
                <>
                  <span className={styles.spinner} aria-hidden="true" />
                  Signing in…
                </>
              ) : (
                <>
                  Continue
                  <ArrowRight size={16} />
                </>
              )}
            </button>
            <p className={styles.footnote}>
              Only continue if you started signing in from the Stella app just
              now.
            </p>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.linkButton}
                onClick={() => void switchAccount()}
                disabled={handoff.kind === "approving" || switching}
              >
                {switching ? "Signing out…" : "Use a different account"}
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}

function EmailCodeForm({ requestId, email }: { requestId: string; email: string }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const verify = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await authClient.$fetch("/link/app-email", {
        method: "POST",
        body: { requestId, email, launch: readLaunch(requestId) ?? "", code },
      });
      if (!result.error) return;
      setError(result.error.status === 400
        ? "Check the code in your latest email and try again."
        : result.error.status === 410
          ? "This code no longer works. Go back to Stella and start signing in again."
          : "Couldn't verify the code. Try again in a moment.");
    } catch {
      setError("Check your connection and try again.");
    }
    setBusy(false);
  };
  return (
    <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void verify(); }}>
      <label className={styles.field}>
        <span className={styles.label}>Email code</span>
        <input
          className={styles.input}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          disabled={busy}
          maxLength={12}
          required
        />
      </label>
      {error ? <p role="alert" className={styles.errorBanner}>{error}</p> : null}
      <button type="submit" className={styles.button} disabled={busy || !normalizeAppSignInCode(code)}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

function SentPanel({ email, requestId, hasCode, onReset }: {
  email: string;
  requestId: string | null;
  hasCode: boolean;
  onReset: () => void;
}) {
  return (
    <>
      <h1 className={styles.title}>Check your inbox</h1>
      <div className={styles.statusCard}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
          <MailCheck size={18} aria-hidden="true" />
          <p className={styles.statusBody}>
            {hasCode ? "We sent a code and sign-in link to " : "We sent a sign-in link to "}
            <span className={styles.statusEmail}>{email}</span>.
          </p>
        </div>
        <p className={styles.statusFootnote}>
          {hasCode
            ? "Enter the code here, even if you read the email on your phone. Or open the link on this computer in this same browser."
            : requestId
              ? "Open the email on this computer and follow the link in this same browser."
              : "Click the link in the email to finish signing in."}
        </p>
      </div>

      {hasCode && requestId ? <EmailCodeForm requestId={requestId} email={email} /> : null}

      <div className={styles.actions}>
        <button type="button" className={styles.linkButton} onClick={onReset}>
          Use a different email
        </button>
      </div>

      <Link className={styles.homeLink} href="/">
        Back to stella.sh
      </Link>
    </>
  );
}

function SignedInPanel({ user }: { user: SessionUser }) {
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const handleSignOut = useCallback(async () => {
    setSignOutError(null);
    setSigningOut(true);
    try {
      await signOut();
    } catch (err) {
      setSignOutError(
        err instanceof Error ? err.message : "Failed to sign out.",
      );
    } finally {
      setSigningOut(false);
    }
  }, []);

  return (
    <main className={styles.page}>
      <div className={styles.shell}>
        <Link className={styles.brand} href="/">
          <span className={styles.brandLogo}>
            <StellaMark size={32} />
          </span>
          <span className={styles.brandText}>Stella</span>
        </Link>

        <h1 className={styles.title}>You&apos;re signed in</h1>

        <div className={styles.statusCard}>
          <div className={styles.signedInUser}>
            <p className={styles.signedInName}>
              {user.name?.trim() || "Welcome back"}
            </p>
            {user.email ? (
              <p className={styles.signedInEmail}>{user.email}</p>
            ) : null}
          </div>
        </div>

        {signOutError ? (
          <p className={styles.errorBanner}>{signOutError}</p>
        ) : null}

        <div className={styles.actions}>
          <Link className={styles.homeLink} href="/">
            Back to stella.sh
          </Link>
          <button
            type="button"
            className={styles.linkButton}
            onClick={handleSignOut}
            disabled={signingOut}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </div>
    </main>
  );
}
