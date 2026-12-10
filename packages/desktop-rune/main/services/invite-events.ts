import { INVITE_SITE_EVENTS, type InviteSiteEvent } from "@stella/contracts/install-source";

const SITE_EVENT_URL = "https://stella.sh/api/site-event";

/**
 * Counts one step of an invite in stella.sh's own event counter (no code, name or account: the step and the kind
 * of invite), only when this install's anonymous counts are on.
 */
export const recordInviteSiteEvent = (allowed: () => boolean, event: InviteSiteEvent, kind: string): void => {
  if (!INVITE_SITE_EVENTS.includes(event) || !allowed()) return;
  const detail = kind === "friend" || kind === "group" || kind === "team" ? kind : "";
  void fetch(SITE_EVENT_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: `${event}:${detail}` }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
};
