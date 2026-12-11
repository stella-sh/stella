export const AUTH_CAPTCHA_HEADER = "x-captcha-response" as const;

export const AUTH_CHALLENGE_PAGE_PATH = "/challenge" as const;

export type AuthChallengeClient = "desktop" | "web";
export const AUTH_CHALLENGE_DEEP_LINK_HOST = "turnstile" as const;
export const AUTH_CHALLENGE_TOKEN_PARAM = "token" as const;
export const AUTH_CHALLENGE_STATE_PARAM = "state" as const;


/**
 * `embed=1`: the page shows only the Turnstile widget on a transparent page,
 * for an app that draws the check inside its own sign-in dialog, and tells
 * the app what it is doing with `AuthChallengeEmbedMessage`s posted to its
 * parent. `theme` (`light` or `dark`) matches the widget to the app.
 */
export const AUTH_CHALLENGE_EMBED_PARAM = "embed" as const;
export const AUTH_CHALLENGE_THEME_PARAM = "theme" as const;

export type AuthChallengeEmbedPhase = "ready" | "interactive" | "solved" | "retrying";

/** Older desktop apps (before sign-in moved to the browser) draw the embed inside their sign-in dialog and read these. */
export type AuthChallengeEmbedMessage = {
  type: "stella-challenge";
  phase: AuthChallengeEmbedPhase;
};
