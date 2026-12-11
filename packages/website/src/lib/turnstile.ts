"use client";

import { AUTH_CAPTCHA_HEADER } from "@stella/contracts/auth-challenge";

const TURNSTILE_SITE_KEY =
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? "";
const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js";
const TURNSTILE_SCRIPT_ID = "stella-turnstile-script";
const CHALLENGE_TIMEOUT_MS = 90_000;

type TurnstileApi = {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      appearance: "interaction-only";
      theme: "auto";
      callback: (token: string) => void;
      "error-callback": () => void;
      "expired-callback": () => void;
    },
  ) => string;
  remove: (widgetId: string) => void;
};

const loadedTurnstile = () =>
  (window as Window & { turnstile?: TurnstileApi }).turnstile;

let scriptPromise: Promise<TurnstileApi> | null = null;

const loadTurnstile = async (): Promise<TurnstileApi> => {
  const ready = loadedTurnstile();
  if (ready) return ready;
  if (scriptPromise) return await scriptPromise;
  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const failed = () => reject(new Error("Human verification could not load."));
    const loaded = () => {
      const api = loadedTurnstile();
      if (api) resolve(api);
      else failed();
    };
    const existing = document.getElementById(TURNSTILE_SCRIPT_ID);
    if (existing) {
      existing.addEventListener("load", loaded, { once: true });
      existing.addEventListener("error", failed, { once: true });
      return;
    }
    const script = document.createElement("script");
    script.id = TURNSTILE_SCRIPT_ID;
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    script.addEventListener("load", loaded, { once: true });
    script.addEventListener("error", failed, { once: true });
    document.head.appendChild(script);
  }).catch((cause: unknown) => {
    scriptPromise = null;
    throw cause;
  });
  return await scriptPromise;
};

/** An open modal dialog makes the rest of the page inert, so the check goes inside the top one. */
const challengeHost = (): HTMLElement => {
  try {
    const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog:modal");
    return dialogs[dialogs.length - 1] ?? document.body;
  } catch {
    return document.body;
  }
};

export const getWebsiteChallengeToken = async (): Promise<
  string | undefined
> => {
  if (!TURNSTILE_SITE_KEY) return undefined;
  const turnstile = await loadTurnstile();
  const layer = document.createElement("div");
  layer.setAttribute("aria-live", "polite");
  Object.assign(layer.style, {
    position: "fixed",
    inset: "0",
    zIndex: "2147483647",
    display: "grid",
    placeItems: "center",
    pointerEvents: "none",
  });
  const container = document.createElement("div");
  container.style.pointerEvents = "auto";
  layer.appendChild(container);
  challengeHost().appendChild(layer);

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    let widgetId: string | null = null;
    const finish = (result: { token: string } | { error: Error }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      if (widgetId) turnstile.remove(widgetId);
      layer.remove();
      if ("token" in result) resolve(result.token);
      else reject(result.error);
    };
    const timeoutId = window.setTimeout(
      () =>
        finish({
          error: new Error("Human verification timed out. Please try again."),
        }),
      CHALLENGE_TIMEOUT_MS,
    );
    widgetId = turnstile.render(container, {
      sitekey: TURNSTILE_SITE_KEY,
      appearance: "interaction-only",
      theme: "auto",
      callback: (token) => finish({ token }),
      "error-callback": () =>
        finish({
          error: new Error("Human verification failed. Please try again."),
        }),
      "expired-callback": () =>
        finish({
          error: new Error("Human verification expired. Please try again."),
        }),
    });
  });
};

export const turnstileHeader = (token: string | undefined) =>
  token ? { [AUTH_CAPTCHA_HEADER]: token } : undefined;
