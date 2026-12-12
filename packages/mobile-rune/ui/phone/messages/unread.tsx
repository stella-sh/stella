import { useEffect, useRef } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useLocale } from "@/shared/i18n";
import { setPushLocale } from "../../native/push";
import { useSocialAvailable, useSocialInbox } from "../../../../desktop-rune/ui/features/messages/social-source";
import { forgetConversationNotifications, messagesPage, openStella } from "./state";
import { provideMessagesLinks } from "../../../../desktop-rune/ui/features/messages/messages-links";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { inviteCodeOf, usePendingInvite } from "./invite";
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
  useInviteHost(available, inbox === undefined ? "loading" : inbox.me ? "ready" : "none");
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
  // Read anywhere (this phone, another device, the web): that conversation's notifications go. The silent read push does
  // this while the app is asleep; this covers the app running, and on start whatever was read while it was away.
  const unreadOf = useRef<Map<string, number> | null>(null);
  useEffect(() => {
    if (!inbox || !available) return;
    const before = unreadOf.current;
    const now = new Map<string, number>();
    for (const c of inbox.conversations) {
      now.set(c.id, c.unread);
      if (c.unread === 0 && (before === null || (before.get(c.id) ?? 0) > 0)) forgetConversationNotifications(c.id);
    }
    unreadOf.current = now;
  }, [inbox, available]);
  useEffect(() => {
    unreadOf.current = null;
  }, [account]);
  return null;
}
/**
 * A waiting invite: someone signed in without a Messages profile is taken to setting one up (the drawer's list
 * shows it), then the invite page opens. An invite link tapped in a message opens it the same way.
 */
function useInviteHost(available: boolean, profile: "loading" | "none" | "ready") {
  const invite = usePendingInvite();
  const shown = useRef<string | null>(null);
  const nudged = useRef<string | null>(null);
  useEffect(() => {
    provideMessagesLinks({
      openInvite: (url) => {
        const code = inviteCodeOf(url);
        if (code) messagesPage.open({ name: "invite", code });
        else openExternalUrl(url);
      },
    });
  }, []);
  useEffect(() => {
    // Answered (pending cleared) or no profile yet: forget what was shown, so the same link opened again shows its page again.
    if (profile !== "ready" || !invite) shown.current = null;
    if (!invite) nudged.current = null;
    if (!invite || !available) return;
    if (profile === "none" && nudged.current !== invite) {
      nudged.current = invite;
      messagesPage.open({ name: "list" });
      return;
    }
    if (profile !== "ready" || shown.current === invite) return;
    shown.current = invite;
    messagesPage.open({ name: "invite", code: invite });
  }, [invite, available, profile]);
}
