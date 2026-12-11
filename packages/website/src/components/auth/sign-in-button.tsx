"use client";

import { useMessages } from "@/i18n/client";
import { openSignInDialog } from "./sign-in-dialog-events";

export function SignInButton({
  label,
  ariaLabel,
}: {
  label?: string;
  ariaLabel?: string;
}) {
  const fallback = useMessages("common").account.signIn;
  return (
    <button
      type="button"
      className="site-nav__signin"
      aria-label={ariaLabel}
      onClick={openSignInDialog}
    >
      {label ?? fallback}
    </button>
  );
}
