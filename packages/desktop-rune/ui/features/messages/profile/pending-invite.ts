import { useEffect, useRef, useSyncExternalStore } from "react";
import type { SocialInvitePreview } from "@stella/contracts/backend/social";
import { cleanInviteCode, type InviteSiteEvent } from "@stella/contracts/install-source";
import { isWebsiteHost } from "@/platform/capabilities";
import { messagesNav } from "../messages-nav";
import { useSocialAvailable, useSocialInboxValue } from "../social-source";
import { openInvite, useProfileOverlays } from "./profile-store";

/**
 * The invite this person hasn't answered yet: on the desktop the one the download carried or a stella://invite
 * link opened (kept by the app's main process across restarts and accounts); on the web the one stella.sh/i/<code>
 * handed over as `#invite=<code>`. It's shown once Messages has a profile, and goes only on an answer.
 */
type Pending = { code: string } | null;

const WEB_KEY = "stella:pending-invite";
let pending: Pending = null;
let loaded = false;
const listeners = new Set<() => void>();
const publish = (next: Pending) => {
  pending = next;
  loaded = true;
  listeners.forEach((listener) => listener());
};

const readWeb = (): Pending => {
  try {
    const hash = new URLSearchParams(window.location.hash.replace(/^#\??/, ""));
    const fromHash = cleanInviteCode(hash.get("invite"));
    if (fromHash) {
      window.sessionStorage.setItem(WEB_KEY, fromHash);
      hash.delete("invite");
      const rest = hash.toString();
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ""}`);
    }
    const code = cleanInviteCode(window.sessionStorage.getItem(WEB_KEY));
    return code ? { code } : null;
  } catch {
    return null;
  }
};

const refresh = () => {
  if (isWebsiteHost()) {
    publish(readWeb());
    return;
  }
  const system = window.desktop?.system;
  if (!system?.getPendingInvite) return publish(null);
  void system.getPendingInvite().then(
    (invite) => publish(invite ? { code: invite.code } : null),
    () => publish(null),
  );
};

const subscribe = (listener: () => void) => {
  if (listeners.size === 0 && !loaded) {
    refresh();
    window.desktop?.system?.onPendingInviteChanged?.(() => refresh());
  }
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const usePending = (): Pending => useSyncExternalStore(subscribe, () => pending);

/** The person answered (joined, added, or Not now): the waiting invite goes everywhere it was kept. */
export function answerPendingInvite(code: string): void {
  if (pending?.code !== code) return;
  if (isWebsiteHost()) {
    try {
      window.sessionStorage.removeItem(WEB_KEY);
    } catch {}
  } else {
    void window.desktop?.system?.clearPendingInvite?.(code);
  }
  publish(null);
}

export const isPendingInvite = (code: string): boolean => pending?.code === code;

export const inviteEventKind = (preview: SocialInvitePreview | null): string =>
  preview === null ? "" : preview.kind === "community" ? "team" : preview.kind;

/** One step counted on stella.sh (no code, name or account), only when this install's anonymous counts are on. */
export function recordInviteStep(event: Extract<InviteSiteEvent, "invite/accept" | "invite/join">, kind: string): void {
  if (isWebsiteHost()) {
    void fetch("/api/site-event", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: `${event}:${kind}` }), keepalive: true }).catch(() => undefined);
    return;
  }
  window.desktop?.system?.recordInviteEvent?.(event, kind);
}

/**
 * Mounted once with Messages: when an invite waits, a signed-in person without a Messages profile is taken to
 * setting one up, then the invite card opens. Nothing is joined or sent until they press in the card.
 */
export function usePendingInviteHost(): void {
  const invite = usePending();
  const available = useSocialAvailable();
  const profile = useSocialInboxValue((inbox) => (inbox === undefined ? "loading" : inbox.me === null ? "none" : "ready"));
  const { invite: open } = useProfileOverlays();
  const shown = useRef<string | null>(null);
  const nudged = useRef<string | null>(null);
  useEffect(() => {
    // Answered (nothing waiting) or no profile yet: forget what was shown, so the same link opened again shows its card again.
    if (profile !== "ready" || !invite) shown.current = null;
    if (!invite) nudged.current = null;
    if (!invite || !available) return;
    if (profile === "none" && nudged.current !== invite.code) {
      nudged.current = invite.code;
      messagesNav.open();
      return;
    }
    if (profile !== "ready" || open !== null || shown.current === invite.code) return;
    shown.current = invite.code;
    openInvite(invite.code);
  }, [invite, available, profile, open]);
}