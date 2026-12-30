"use client";

import {
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from "react";
import { authClient } from "./auth-client";
import { isBackendConfigured } from "./backend-url";
import { getWebsiteChallengeToken, turnstileHeader } from "./turnstile";

export type MagicLinkStatus = "idle" | "sending" | "sent" | "error";

export interface UseMagicLinkAuthResult {
  email: string;
  hasCode: boolean;
  setEmail: Dispatch<SetStateAction<string>>;
  status: MagicLinkStatus;
  error: string | null;
  handleMagicLinkSubmit: (event: FormEvent) => Promise<void>;
  reset: () => void;
}

export const useMagicLinkAuth = (
  options: { returnTo?: () => string; launch?: () => string | null } = {},
): UseMagicLinkAuthResult => {
  const [hasCode, setHasCode] = useState(false);
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<MagicLinkStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  const handleMagicLinkSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = email.trim();

    if (!trimmed) {
      setError("Enter your email address.");
      return;
    }

    if (!isBackendConfigured()) {
      setStatus("error");
      setError(
        "Sign-in isn't configured for this build. Contact the team or set NEXT_PUBLIC_STELLA_BACKEND_URL.",
      );
      return;
    }

    setError(null);
    setStatus("sending");

    try {
      const token = await getWebsiteChallengeToken();
      const launch = options.launch?.();
      const result = await authClient.signIn.magicLink({
        ...(launch ? { metadata: { launch } } : {}),
        email: trimmed,
        callbackURL: new URL(
          options.returnTo?.() ?? "/sign-in",
          window.location.origin,
        ).toString(),
        fetchOptions: {
          headers: turnstileHeader(token),
          onResponse: ({ response }) => {
            setHasCode(Boolean(launch) && response.headers.get("x-stella-email-code") === "1");
          },
        },
      });
      if (result.error) {
        throw new Error(
          result.error.message ?? "Failed to send sign-in email.",
        );
      }
      setStatus("sent");
    } catch (cause) {
      setStatus("error");
      setError(
        cause instanceof Error
          ? cause.message
          : "Failed to send sign-in email.",
      );
    }
  };

  const reset = () => {
    setEmail("");
    setStatus("idle");
    setError(null);
  };

  return {
    email,
    hasCode,
    setEmail,
    status,
    error,
    handleMagicLinkSubmit,
    reset,
  };
};
