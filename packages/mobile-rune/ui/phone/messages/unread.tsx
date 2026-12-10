import { useEffect, useRef } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useLocale } from "@/shared/i18n";
import { setPushLocale } from "../../native/push";
import { useSocialAvailable, useSocialInbox } from "../../../../desktop-rune/ui/features/messages/social-source";
import { messagesPage, openStella } from "./state";
import { fixed, fontSize, radius } from "../../../../desktop-rune/ui/theme";
import { useTokens } from "../../../../desktop-rune/ui/theme";

/** Unread messages across the account's conversations (the inbox's own count: muted ones are left out there). */
export function useMessagesUnread(): number {
  return useSocialInbox()?.unread ?? 0;
}

/** "3", or "99+". */
export const countLabel = (n: number) => (n > 99 ? "99+" : String(n));

/** The red count over the Messages button. */
export function UnreadBadge({ count }: { count: number }) {
  const t = useTokens();
  if (count <= 0) return null;
  const label = countLabel(count);
  const w = Math.max(18, 8 + label.length * 7);
  return (
    <row absolute={{ right: -4, top: -3 }} w={w} h={18} radius={radius.full} fill={fixed.badge} border={t.c.background} borderWidth={1.5} center inert>
      <text size={fontSize.xs} weight={700} lineHeight={13} color={fixed.white} features="'tnum' 1">
        {label}
      </text>
    </row>
  );
}

/** Keeps the app icon's badge on the unread count while the app runs (the backend's pushes set it while it doesn't). */
export function MessagesBadgeSync() {
  const unread = useMessagesUnread();
  const inbox = useSocialInbox();
  const available = useSocialAvailable();
  const { user } = useAuthSessionState();
  // Pushes are worded by the server in the app's language.
  const locale = useLocale();
  useEffect(() => setPushLocale(locale), [locale]);
  // Signed out or switched account: nothing of the last one stays (its open conversation, page, badge; the shared outbox clears itself).
  const account = available ? (user?.id ?? null) : null;
  const last = useRef(account);
  useEffect(() => {
    if (last.current === account) return;
    const had = last.current;
    last.current = account;
    if (had === null) return;
    openStella();
    messagesPage.set({ name: "list" });
    try {
      __native.post(JSON.stringify({ cmd: "app.setBadge", label: "0" }));
    } catch {}
  }, [account]);
  useEffect(() => {
    if (!inbox || !available) return;
    try {
      __native.post(JSON.stringify({ cmd: "app.setBadge", label: String(unread) }));
    } catch {}
  }, [inbox, unread, available]);
  return null;
}