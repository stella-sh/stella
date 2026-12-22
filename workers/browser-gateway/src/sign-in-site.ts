import { getDomain } from "tldts";
import type { BrowserStorageSnapshot } from "./browser-provider.js";

const siteOf = (hostname: string): string => {
  const host = hostname.toLowerCase().replace(/^\./u, "");
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
};

export const splitBySignInSite = (
  snapshot: BrowserStorageSnapshot,
  signInOrigin: string,
): Readonly<{ site: BrowserStorageSnapshot; others: BrowserStorageSnapshot }> => {
  const signInSite = siteOf(new URL(signInOrigin).hostname);
  const site: BrowserStorageSnapshot = { cookies: [], origins: [] };
  const others: BrowserStorageSnapshot = { cookies: [], origins: [] };
  for (const cookie of snapshot.cookies) {
    (siteOf(cookie.domain) === signInSite ? site : others).cookies.push(cookie);
  }
  for (const entry of snapshot.origins) {
    (siteOf(new URL(entry.origin).hostname) === signInSite ? site : others).origins.push(entry);
  }
  return { site, others };
};

export const topPageAnswer = (args: {
  requestUrl: string;
  expectedOrigin: string;
  redirected: boolean;
  alreadySentBack: boolean;
}): "continue" | "stay" | "send_back" => {
  if (URL.canParse(args.requestUrl) && new URL(args.requestUrl).origin === args.expectedOrigin) {
    return "continue";
  }
  return args.redirected && !args.alreadySentBack ? "send_back" : "stay";
};