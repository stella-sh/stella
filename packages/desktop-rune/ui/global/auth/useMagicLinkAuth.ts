import { steadyNow } from "@stella/contracts/server-clock";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  applyAndVerifyAccountSessionToken,
  buildMagicLinkSendRequest,
} from "@/global/auth/services/account-connection";
import {
  generateClaimSecret,
  hashClaimSecret,
} from "@/global/auth/lib/claim-secret";
import {
  createSignInAttemptId,
  signInHandoffIo,
} from "@/global/auth/lib/sign-in-handoff-io";
import {
  MAX_TRACKED_SIGN_IN_ATTEMPTS,
  readSignInHandoffStart,
  signInAttemptDeadline,
  watchSignInAttempts,
  type SignInAttempt,
} from "@stella/contracts/auth-handoff";
import { requireBackendUrl } from "@/platform/backend/backend-url";
import { useT, useTPlural } from "@/shared/i18n";
import { getPlatformChallengeToken } from "@/platform/auth/challenge-token";
import {
  fetchWithDeadline,
  isTransientRequestError,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

type Status = "idle" | "sending" | "sent" | "verifying" | "error";

type MagicLinkError =
  | { kind: "key"; key: string }
  | { kind: "plural"; key: string; count: number }
  | { kind: "text"; text: string };

class MagicLinkKeyError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(key);
    this.key = key;
  }
}

const toMagicLinkError = (err: unknown): MagicLinkError => {
  if (err instanceof MagicLinkKeyError) return { kind: "key", key: err.key };
  if (err instanceof Error) return { kind: "text", text: err.message };
  return { kind: "key", key: "global.auth.magicLinkFailed" };
};

const RESEND_COOLDOWN_MS = 30_000;

interface UseMagicLinkAuthResult {
  email: string;
  setEmail: Dispatch<SetStateAction<string>>;
  status: Status;
  sentToEmail: string | null;
  error: string | null;
  handleMagicLinkSubmit: () => Promise<void>;
  resend: () => Promise<void>;
  resendCooldownSeconds: number;
  isResending: boolean;
  reset: () => void;
}

type MagicLinkAuthState = Omit<UseMagicLinkAuthResult, "error"> & {
  errorState: MagicLinkError | null;
};

const MagicLinkAuthContext = createContext<MagicLinkAuthState | null>(null);

function useMagicLinkAuthState(): MagicLinkAuthState {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<MagicLinkError | null>(null);
  const [sentToEmail, setSentToEmail] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number>(0);
  const [now, setNow] = useState(() => steadyNow());
  const [isResending, setIsResending] = useState(false);
  // Every attempt this dialog still waits on. A resend adds one and keeps the earlier ones, so
  // whichever emailed link the person opens signs the app in.
  const attemptsRef = useRef<SignInAttempt[]>([]);
  const [watchGeneration, setWatchGeneration] = useState(0);
  const watchingRef = useRef(false);
  const statusRef = useRef<Status>("idle");
  statusRef.current = status;

  const dropAttempt = (requestId: string) => {
    attemptsRef.current = attemptsRef.current.filter(
      (attempt) => attempt.requestId !== requestId,
    );
  };

  const trackAttempt = (attempt: SignInAttempt) => {
    attemptsRef.current = [...attemptsRef.current, attempt].slice(
      -MAX_TRACKED_SIGN_IN_ATTEMPTS,
    );
    if (!watchingRef.current) setWatchGeneration((value) => value + 1);
  };

  const sendMagicLink = async (
    targetEmail: string,
    mode: "initial" | "resend",
  ): Promise<boolean> => {
    setError(null);
    if (mode === "initial") setStatus("sending");
    else setIsResending(true);

    let attempt: SignInAttempt | null = null;
    try {
      const backendUrl = requireBackendUrl();
      const turnstileToken = await getPlatformChallengeToken();
      const sendRequest = buildMagicLinkSendRequest(targetEmail, turnstileToken);
      const claimSecret = generateClaimSecret();
      const attemptId = createSignInAttemptId();
      const claimHash = await hashClaimSecret(claimSecret);
      // Watched from before the request goes out: if the reply is lost, the email may still
      // arrive and its link still finishes here.
      attempt = {
        requestId: attemptId,
        claimSecret,
        deadline: signInAttemptDeadline({}, steadyNow()),
        unconfirmed: true,
      };
      trackAttempt(attempt);
      const response = await fetchWithDeadline(
        fetch,
        `${backendUrl}/api/auth/link/send`,
        {
          method: "POST",
          headers: sendRequest.headers,
          body: JSON.stringify({
            ...sendRequest.body,
            claimHash,
            attemptId,
          }),
        },
        { label: "sign-in link", timeoutMs: REQUEST_BUDGET_MS.call },
      );

      if (response.status === 429) {
        dropAttempt(attemptId);
        const retryAfterHeader = response.headers.get("Retry-After");
        const retryAfterSec = retryAfterHeader
          ? Math.max(1, parseInt(retryAfterHeader, 10) || 1)
          : 60;
        setCooldownUntil(steadyNow() + retryAfterSec * 1000);
        setError({
          kind: "plural",
          key: "global.auth.tooManyRequests",
          count: retryAfterSec,
        });
        if (mode === "initial") setStatus("error");
        return false;
      }

      const data = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      const started = readSignInHandoffStart(data);
      if (!response.ok || !started) {
        dropAttempt(attemptId);
        if (data?.error) throw new Error(data.error);
        throw new MagicLinkKeyError("global.auth.sendFailed");
      }
      const deadline = signInAttemptDeadline(started, steadyNow());
      attemptsRef.current = attemptsRef.current.map((tracked) =>
        tracked.requestId === attemptId
          ? { requestId: started.requestId, claimSecret, deadline }
          : tracked,
      );
      setSentToEmail(targetEmail);
      setStatus("sent");
      setCooldownUntil(steadyNow() + RESEND_COOLDOWN_MS);
      return true;
    } catch (err) {
      if (attempt && !isTransientRequestError(err)) dropAttempt(attempt.requestId);
      if (mode === "initial") setStatus("error");
      setError(toMagicLinkError(err));
      return false;
    } finally {
      if (mode === "resend") setIsResending(false);
    }
  };

  const handleMagicLinkSubmit = async () => {
    const trimmed = email.trim();

    if (!trimmed) {
      setError({ kind: "key", key: "global.auth.enterEmail" });
      return;
    }

    await sendMagicLink(trimmed, "initial");
  };

  const resend = async () => {
    const trimmed = email.trim();
    if (!trimmed) return;
    if (steadyNow() < cooldownUntil) return;
    if (isResending) return;
    await sendMagicLink(trimmed, "resend");
  };

  useEffect(() => {
    if (cooldownUntil <= steadyNow()) return;
    const id = setInterval(() => setNow(steadyNow()), 500);
    return () => clearInterval(id);
  }, [cooldownUntil]);

  const resendCooldownSeconds = Math.max(
    0,
    Math.ceil((cooldownUntil - now) / 1000),
  );

  useEffect(() => {
    if (watchGeneration === 0 || attemptsRef.current.length === 0) return;
    const controller = new AbortController();
    const { io, dispose } = signInHandoffIo();
    watchingRef.current = true;

    const watch = async () => {
      const outcome = await watchSignInAttempts({
        io,
        backendUrl: requireBackendUrl(),
        attempts: () => attemptsRef.current,
        dropAttempt: (requestId) => {
          attemptsRef.current = attemptsRef.current.filter(
            (attempt) => attempt.requestId !== requestId,
          );
        },
        signal: controller.signal,
      });
      watchingRef.current = false;
      if (controller.signal.aborted || outcome.kind === "canceled") return;
      attemptsRef.current = [];
      if (outcome.kind === "token") {
        setStatus("verifying");
        try {
          await applyAndVerifyAccountSessionToken(outcome.token);
        } catch {
          setStatus("error");
          setError({ kind: "key", key: "global.auth.finishFailed" });
        }
        return;
      }
      // Attempts can outlive what the dialog shows (a send that failed, an address edited
      // since); only a dialog still waiting on them hears that they ended.
      if (statusRef.current !== "sent") return;
      setStatus("error");
      setError({
        kind: "key",
        key:
          outcome.kind === "expired"
            ? "global.auth.signInLinkExpired"
            : "global.auth.finishFailed",
      });
    };

    void watch();
    return () => {
      controller.abort();
      watchingRef.current = false;
      dispose();
    };
  }, [watchGeneration]);

  // An error belongs to the address it was about: editing the address clears it, so a new
  // attempt (or the dialog opened again later) never shows the last one's failure.
  const updateEmail: Dispatch<SetStateAction<string>> = (next) => {
    setEmail(next);
    setError(null);
    setStatus((current) => (current === "error" ? "idle" : current));
  };

  const reset = () => {
    attemptsRef.current = [];
    setWatchGeneration(0);
    setEmail("");
    setStatus("idle");
    setError(null);
    setSentToEmail(null);
    setCooldownUntil(0);
    setIsResending(false);
  };

  return {
    email,
    setEmail: updateEmail,
    status,
    sentToEmail,
    errorState: error,
    handleMagicLinkSubmit,
    resend,
    resendCooldownSeconds,
    isResending,
    reset,
  };
}

export function MagicLinkAuthProvider({ children }: { children: ReactNode }) {
  const value = useMagicLinkAuthState();
  return createElement(MagicLinkAuthContext.Provider, { value }, children);
}

export const useMagicLinkAuth = (): UseMagicLinkAuthResult => {
  const value = useContext(MagicLinkAuthContext);
  const t = useT();
  const tPlural = useTPlural();
  if (!value) {
    throw new Error(
      "useMagicLinkAuth must be used within MagicLinkAuthProvider",
    );
  }
  const { errorState, ...rest } = value;
  const error =
    errorState === null
      ? null
      : errorState.kind === "text"
        ? errorState.text
        : errorState.kind === "plural"
          ? tPlural(errorState.key, errorState.count)
          : t(errorState.key);
  return { ...rest, error };
};
