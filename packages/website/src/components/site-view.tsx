"use client";

import { useEffect } from "react";
import { siteEvent } from "@/components/download-button";

const APP_ROUTES = /^\/(maps|challenge|auth|chat|sign-in|api|privacy|join|add-friend|canvas|crew|billing)(\/|$)/;

/** Where a landing came from, in one word (no address is sent). */
const sourceOf = (referrer: string): string => {
  if (!referrer) return "none";
  let host = "";
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch {
    return "other";
  }
  if (/(^|\.)google\./.test(host)) return "google";
  if (/(^|\.)bing\.com$/.test(host)) return "bing";
  if (/(^|\.)duckduckgo\.com$/.test(host)) return "duckduckgo";
  if (/(^|\.)(chatgpt\.com|openai\.com)$/.test(host)) return "chatgpt";
  return "other";
};

/**
 * Counts a landing on stella.sh: a page reached from another site or typed (not a reload, not a step
 * back), the same meaning as a Web Analytics visit. Nothing is stored in the browser. The site's own
 * server records it with the same rules as installer clicks, so "clicks per visit" reads from one source.
 */
export function SiteView() {
  useEffect(() => {
    try {
      if (window.top !== window.self || APP_ROUTES.test(window.location.pathname)) return;
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (nav && nav.type !== "navigate") return;
      const referrer = document.referrer;
      if (referrer && new URL(referrer).origin === window.location.origin) return;
      siteEvent(`view:${sourceOf(referrer)}`);
    } catch {
    }
  }, []);
  return null;
}