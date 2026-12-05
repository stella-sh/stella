export const AUTH_CAPTCHA_HEADER = "x-captcha-response" as const;

export const AUTH_CHALLENGE_PAGE_PATH = "/challenge" as const;

export type AuthChallengeClient = "desktop" | "web";
export const AUTH_CHALLENGE_DEEP_LINK_HOST = "turnstile" as const;
export const AUTH_CHALLENGE_TOKEN_PARAM = "token" as const;
export const AUTH_CHALLENGE_STATE_PARAM = "state" as const;


export const AUTH_CHALLENGE_EMBED_PARAM = "embed" as const;
export const AUTH_CHALLENGE_THEME_PARAM = "theme" as const;

export type AuthChallengeEmbedPhase = "ready" | "interactive" | "solved" | "retrying";

export type AuthChallengeEmbedMessage = {
  type: "stella-challenge";
  phase: AuthChallengeEmbedPhase;
};
