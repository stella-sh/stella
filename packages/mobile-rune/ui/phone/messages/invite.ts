// A Messages invite on the phone: a stella://invite/<code> link (stella.sh/i/<code> opens it), an invite link
// tapped in a message, or one pasted under Join a team. The code waits (across restarts and accounts) until the
// person answers in the invite page: Join / Add friend, or Not now. Nothing joins without that press.
import { useSyncExternalStore } from "react";
import type { SocialInvitePreview } from "@stella/contracts/backend/social";
import { cleanInviteCode, inviteLinkCode, type InviteSiteEvent } from "@stella/contracts/install-source";
import { onEngineEvent } from "../../../../desktop-rune/host/bridge";
import { diagnosticsSharing } from "../../../js/diagnostics";

const KEY = "stella.messages.pendingInvite";
let pending: string | null = cleanInviteCode(__native.storageGet(KEY));
const listeners = new Set<() => void>();
const publish = (next: string | null) => {
  pending = next;
  if (next) __native.storageSet(KEY, next);
  else __native.storageRemove(KEY);
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const usePendingInvite = (): string | null => useSyncExternalStore(subscribe, () => pending, () => pending);
export const setPendingInvite = (code: string) => publish(code);
/** The person answered (joined, added, Not now): the waiting invite goes. */
export function answerPendingInvite(code: string): void {
  if (pending === code) publish(null);
}

/** An invite in any form the app meets: stella://invite/<code>, a stella.sh/i/<code> link, or the bare code. */
export const inviteCodeOf = (text: string): string | null =>
  inviteLinkCode(text) ?? cleanInviteCode(/\/i\/([^/?#\s]+)/u.exec(text)?.[1]) ?? cleanInviteCode(text);

export const inviteEventKind = (preview: SocialInvitePreview): string => (preview.kind === "community" ? "team" : preview.kind);

/** One step counted on stella.sh (no code, name or account), only while this account shares diagnostics (the phone's only opt-in). */
export function recordInviteStep(event: Extract<InviteSiteEvent, "invite/accept" | "invite/join">, kind: string): void {
  if (!diagnosticsSharing.get()) return;
  void fetch("https://stella.sh/api/site-event", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: `${event}:${kind}` }) }).catch(() => undefined);
}

/** Links the app is opened with: an invite waits for the person. */
export function listenForInviteLinks(): void {
  onEngineEvent("open-url", ({ url }) => {
    const code = typeof url === "string" ? inviteLinkCode(url) : null;
    if (code) setPendingInvite(code);
  });
}
