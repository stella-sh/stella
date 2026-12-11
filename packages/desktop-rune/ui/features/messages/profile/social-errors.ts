import { BackendRequestError } from "@stella/contracts/backend/client";
import type { useT } from "@/shared/i18n";

type T = ReturnType<typeof useT>;

export type SocialErrorPlace = "profile" | "request" | "message" | "invite" | "picture" | "generic";

/** What to tell the person when a Messages call fails, in their language. */
export function socialErrorText(t: T, error: unknown, place: SocialErrorPlace = "generic"): string {
  if (!(error instanceof BackendRequestError)) return t("messages.profile.errors.offline");
  const code = String(error.code);
  switch (error.reason) {
    case "handle_taken":
      return t("messages.profile.errors.handleTaken");
    case "needs_account":
      return t("messages.profile.errors.needsAccount");
    case "social_suspended":
      return t("messages.profile.errors.suspended");
    case "social_limited":
      return t("messages.profile.errors.limited");
    case "social_no_profile":
      return t("messages.profile.errors.noProfile");
  }
  if (code === "RATE_LIMITED") return t("messages.profile.errors.rateLimited");
  if (code === "UNAVAILABLE") return place === "picture" ? t("messages.profile.errors.picturesUnavailable") : t("messages.profile.errors.unavailable");
  if (code === "UNAUTHENTICATED") return t("messages.profile.errors.needsAccount");
  if (place === "invite" && code === "NOT_FOUND") return t("messages.profile.errors.inviteGone");
  if (place === "request" && code === "FORBIDDEN") return t("messages.profile.errors.notTakingRequests");
  if (place === "message" && code === "FORBIDDEN") return t("messages.profile.errors.cantMessage");
  if (code === "CONFLICT" && /blocked/iu.test(error.message)) return t("messages.profile.errors.youBlocked");
  if (place === "invite" && /own invite/iu.test(error.message)) return t("messages.profile.errors.ownInvite");
  return t("messages.profile.errors.generic");
}