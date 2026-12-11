import { useEffect, useMemo, useState } from "react";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { lighterModelLine } from "@stella/contracts/billing-usage-copy";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useLocale, useT } from "@/shared/i18n";
import { useOnStellaModel } from "./use-connect-plan-pill";

const MAX_TIMER_MS = 60 * 60 * 1000;

/**
 * Plain line shown near the composer while a paid plan is past the near-limit
 * threshold and new chats start on the lighter model until the limit resets.
 */
export function useLighterModelNotice(): string | null {
  const t = useT();
  const locale = useLocale();
  const { isAuthenticated } = useAuthState();
  const eligible = isAuthenticated && !isSelfHostedServer();
  const onStella = useOnStellaModel(eligible);
  const status = useBackendValue("billing.status", eligible && onStella ? {} : "skip");
  const until = status?.usage?.lighterModelUntil ?? null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (typeof until !== "number" || until <= Date.now()) return;
    setNow(Date.now());
    const delay = Math.min(MAX_TIMER_MS, Math.max(1000, until - Date.now() + 500));
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [until]);

  return useMemo(
    () => (eligible && onStella ? lighterModelLine(status, now, locale, t) : null),
    [eligible, locale, now, onStella, status, t],
  );
}
