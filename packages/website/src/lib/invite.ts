import { headers } from "next/headers";
import { cache } from "react";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
  SOCIAL_INVITE_CODE_PATTERN,
  SOCIAL_PUBLIC_INVITE_PATH,
  type SocialPublicInvite,
  type SocialPublicInviteFrom,
} from "@stella/contracts/backend/social";
import { localeFromAcceptLanguage } from "@/i18n/accept-language";
import type { Locale } from "@/i18n/config";
import { readBackendUrl } from "@/lib/backend-url";
import { recordInviteRender } from "../../site-events.mjs";

export type InviteKind = "friend" | "group" | "team";
export type ShownInvite = Extract<SocialPublicInvite, { status: "ok" }>;
export type InviteLookup = ShownInvite | { status: "invalid" } | { status: "busy"; retryAfterSec: number };

type Fetcher = { fetch: (request: Request) => Promise<Response> };
type InviteEnv = { BACKEND?: Fetcher; SITE_EVENTS?: unknown };

const LOOKUP_TIMEOUT_MS = 4000;
const NAME_MAX = 120;

/** The code as the backend knows it (lower case), or null for anything that can't be one. */
export const inviteCode = (raw: string | undefined): string | null => {
  let text = raw ?? "";
  try {
    text = decodeURIComponent(text);
  } catch {
    return null;
  }
  const code = text.trim().toLowerCase();
  return SOCIAL_INVITE_CODE_PATTERN.test(code) ? code : null;
};

const cloudflare = (): { env: InviteEnv; cf?: unknown } | null => {
  try {
    const context = getCloudflareContext();
    return { env: context.env as InviteEnv, cf: context.cf };
  } catch {
    return null;
  }
};

const text = (value: unknown, max = NAME_MAX): string | null =>
  typeof value === "string" ? value.trim().slice(0, max) : null;

const picture = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

const fromOf = (value: unknown): SocialPublicInviteFrom | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const name = text(raw.name);
  const handle = text(raw.handle, 40)?.replace(/^@+/, "");
  if (!name || !handle) return null;
  return { name, handle, pictureUrl: picture(raw.pictureUrl) };
};

const parse = (status: number, body: unknown): InviteLookup => {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (status === 429 || raw.status === "busy") {
    const wait = count(raw.retryAfterSec);
    return { status: "busy", retryAfterSec: Math.min(Math.max(wait, 1), 3600) };
  }
  if (raw.status !== "ok") return { status: "invalid" };
  const from = fromOf(raw.from);
  if (!from) return { status: "invalid" };
  if (raw.kind === "friend") return { status: "ok", kind: "friend", from };
  const target = (raw.kind === "group" ? raw.group : raw.kind === "team" ? raw.team : null) as Record<string, unknown> | null;
  if (!target || typeof target !== "object") return { status: "invalid" };
  if (raw.kind === "group") {
    return { status: "ok", kind: "group", from, group: { title: text(target.title) ?? "", memberCount: count(target.memberCount), pictureUrl: picture(target.pictureUrl) } };
  }
  const name = text(target.name);
  if (!name) return { status: "invalid" };
  return { status: "ok", kind: "team", from, team: { name, memberCount: count(target.memberCount), pictureUrl: picture(target.pictureUrl) } };
};

const visitorIp = (incoming: Headers): string | null => {
  const ip = incoming.get("cf-connecting-ip")?.trim();
  return ip && ip.length <= 64 ? ip : null;
};

/**
 * The public answer for a code, asked once per request (metadata, page and image share it). Through the
 * `BACKEND` service binding on Cloudflare, else the backend URL (local `next dev`). The visitor's own
 * headers never go along; only their address, as `x-stella-visitor-ip`, for the backend's per-network limits.
 */
export const lookupInvite = cache(async (code: string): Promise<InviteLookup> => {
  const incoming = await headers();
  const outgoing = new Headers({ accept: "application/json" });
  const ip = visitorIp(incoming);
  if (ip) outgoing.set("x-stella-visitor-ip", ip);
  const binding = cloudflare()?.env.BACKEND;
  const base = binding ? "https://backend.internal" : readBackendUrl();
  if (!base) return { status: "busy", retryAfterSec: 30 };
  const request = new Request(`${base}${SOCIAL_PUBLIC_INVITE_PATH}${code}`, {
    headers: outgoing,
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  try {
    const response = binding ? await binding.fetch(request) : await fetch(request, { cache: "no-store" });
    if (response.status !== 200 && response.status !== 429) {
      await response.body?.cancel();
      return { status: "busy", retryAfterSec: 10 };
    }
    return parse(response.status, await response.json().catch(() => null));
  } catch {
    return { status: "busy", retryAfterSec: 10 };
  }
});

/** The visitor's language for a page shared without one in its address. */
export const visitorLocale = cache(async (): Promise<Locale> => localeFromAcceptLanguage((await headers()).get("accept-language")));

/** Counts the page being shown: `invite/view` with its kind, or `invite/invalid`. Never the code, a name or a handle. */
export async function countInviteRender(result: InviteLookup): Promise<void> {
  if (result.status === "busy") return;
  const context = cloudflare();
  if (!context?.env.SITE_EVENTS) return;
  const request = { headers: await headers(), cf: context.cf };
  if (result.status === "ok") recordInviteRender(request, context.env, "invite/view", result.kind);
  else recordInviteRender(request, context.env, "invite/invalid", "");
}

export const memberTarget = (invite: ShownInvite) =>
  invite.kind === "group" ? invite.group : invite.kind === "team" ? invite.team : null;