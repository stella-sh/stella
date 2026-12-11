import type { Metadata } from "next";
import { OG_LOCALES, localizeHref, type Locale } from "@/i18n/config";

type OpenGraph = NonNullable<Metadata["openGraph"]>;

/** Stella's X (Twitter) account, used for twitter:site on every page. */
export const STELLA_X_HANDLE = "@usestella";

/** Branding every Open Graph object carries (Next replaces a parent openGraph wholesale). */
export const OG_BASE = {
  siteName: "Stella",
  locale: "en_US",
} as const;

/** The shared 1200×630 share image for pages without their own artwork. */
export const SHARED_SHARE_IMAGE = {
  url: "/og.png",
  width: 1200,
  height: 630,
  alt: "Stella — your personal AI assistant in your browser, on desktop, and on mobile.",
};

/**
 * Open Graph for ordinary pages: shared branding, website type, this page's own
 * URL and the shared image. Routes with generated or custom artwork don't use it.
 */
export function websiteOpenGraph(
  path: string,
  overrides: Partial<Pick<OpenGraph, "title" | "description">> = {},
  locale: Locale = "en",
): OpenGraph {
  return {
    ...OG_BASE,
    locale: OG_LOCALES[locale],
    type: "website",
    url: localizeHref(locale, path),
    images: [SHARED_SHARE_IMAGE],
    ...overrides,
  };
}