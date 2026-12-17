import type { Metadata, Viewport } from "next";
import { I18nProvider } from "@/i18n/client";
import { textDir, type Locale } from "@/i18n/config";
import { getMessages, ogLocale } from "@/i18n/server";
import { PLAN_CATALOG, PLAN_ORDER } from "@/lib/plans";
import { IBM_Plex_Mono, Manrope, Mona_Sans } from "next/font/google";
import { getSiteUrl } from "@/lib/site-url";
import { AfterDownloadHost } from "@/components/after-download";
import { AskStella } from "@/components/ask-stella/ask-stella";
import { SignInDialogHost } from "@/components/auth/sign-in-dialog-host";
import { EmbeddedInitScript } from "@/components/embedded/embedded-init-script";
import { EmbeddedThemeBridge } from "@/components/embedded/embedded-theme-bridge";
import { PerfInitScript } from "@/components/perf-init-script";
import { SiteView } from "@/components/site-view";
import { SmoothScroll } from "@/components/smooth-scroll";
import "lenis/dist/lenis.css";
import "@/app/globals.css";
import { OG_BASE, STELLA_X_HANDLE } from "@/lib/social-metadata";

const siteUrl = getSiteUrl();
const sans = Manrope({
  variable: "--font-sans",
  subsets: ["latin"],
  display: "swap",
  preload: false,
  adjustFontFallback: true,
});

const display = Mona_Sans({
  variable: "--font-display",
  subsets: ["latin"],
  axes: ["wdth"],
  display: "swap",
  preload: true,
  adjustFontFallback: true,
});

const mono = IBM_Plex_Mono({
  variable: "--font-mono",
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500"],
  preload: false,
  adjustFontFallback: true,
});

/** Site-wide metadata for one language; pages add their own title, canonical and alternates. */
export async function siteMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).common.meta;
  const image = { url: "/og.png", width: 1200, height: 630, alt: m.shareImageAlt };
  return {
  metadataBase: siteUrl,
  title: {
    default: m.titleDefault,
    template: "%s | Stella",
  },
  description: m.description,
  applicationName: "Stella",
  keywords: [
    "Stella",
    "AI assistant",
    "personal AI",
    "desktop AI",
    "voice assistant",
    "AI scheduling",
    "computer assistant",
  ],
  authors: [{ name: "Stella" }],
  creator: "Stella",
  publisher: "Stella",
  formatDetection: {
    email: false,
    address: false,
    telephone: false,
  },
  openGraph: {
    ...OG_BASE,
    ...ogLocale(locale),
    type: "website",
    images: [image],
  },
  twitter: {
    card: "summary_large_image",
    site: STELLA_X_HANDLE,
    images: [image],
  },
  robots: {
    index: true,
    follow: true,
    // Full snippets and large image previews for every crawler (Bing and AI answer engines read this tag, not googlebot's).
    "max-snippet": -1,
    "max-image-preview": "large",
    "max-video-preview": -1,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  category: "technology",
  };
}

export const viewport: Viewport = {
  themeColor: "#f3f8ff",
  colorScheme: "light",
};

const siteJsonLd = (description: string) => ({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${siteUrl.origin}/#website`,
      url: siteUrl.origin,
      name: "Stella",
      alternateName: ["Stella AI", "stella.sh"],
      description,
      publisher: { "@id": `${siteUrl.origin}/#organization` },
    },
    {
      "@type": "Organization",
      "@id": `${siteUrl.origin}/#organization`,
      name: "Stella",
      alternateName: ["Stella AI", "Stella (stella.sh)"],
      legalName: "FROMYOU, LLC",
      url: siteUrl.origin,
      logo: new URL("/stella-logo.png", siteUrl).href,
      sameAs: [
        "https://github.com/stella-sh/stella",
        "https://apps.apple.com/us/app/stella-your-ai/id6761148311",
        "https://play.google.com/store/apps/details?id=com.fromyou.stella",
      ],
    },
    {
      "@type": "SoftwareApplication",
      "@id": `${siteUrl.origin}/#app`,
      name: "Stella",
      alternateName: ["Stella AI", "Stella (stella.sh)"],
      description,
      url: siteUrl.origin,
      downloadUrl: new URL("/download", siteUrl).href,
      applicationCategory: "BusinessApplication",
      operatingSystem: "macOS, Windows, Linux, iOS, Android, Web",
      license: "https://opensource.org/licenses/MIT",
      isAccessibleForFree: true,
      publisher: { "@id": `${siteUrl.origin}/#organization` },
      featureList: [
        "Uses your computer: sees the screen, clicks and types in your apps (macOS, Windows, and Linux on Hyprland desktops such as Omarchy)",
        "Browses the web and fills in forms",
        "Creates and edits documents, spreadsheets, presentations and PDFs",
        "One ongoing chat with tasks running in the background",
        "Several tasks at once, on your computer or in the cloud (paid plans)",
        "Image, video, music and 3D generation (paid plans)",
        "Dictation and “Hey Stella” wake word",
        "Runs on the ChatGPT, Claude or Gemini plan you already have (Claude through Claude Code, Gemini on a Google AI plan), your own API keys, local models or Stella's models",
        "Changes itself on request: rewrites any part of its own app, with preview and undo",
        "Open source under MIT",
      ],
      offers: [
        ...PLAN_ORDER.map((id) => ({
          "@type": "Offer",
          name: PLAN_CATALOG[id].label,
          price: String(PLAN_CATALOG[id].monthlyPriceCents / 100),
          priceCurrency: "USD",
          ...(PLAN_CATALOG[id].interval ? { description: "Per month" } : {}),
        })),
      ],
      sameAs: [
        "https://apps.apple.com/us/app/stella-your-ai/id6761148311",
        "https://play.google.com/store/apps/details?id=com.fromyou.stella",
        "https://github.com/stella-sh/stella",
      ],
    },
  ],
});

/** The <html> document both root layouts share: English at / and every translated tree under /<locale>. */
export async function SiteDocument({ locale, children }: { locale: Locale; children: React.ReactNode }) {
  const messages = await getMessages(locale);
  const jsonLd = siteJsonLd(messages.common.meta.description);
  return (
    <html lang={locale} dir={textDir(locale)} suppressHydrationWarning>
      <head>
        <EmbeddedInitScript />
        <PerfInitScript />
      </head>
      <body className={`${sans.variable} ${display.variable} ${mono.variable}`}>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        <I18nProvider locale={locale} messages={{ common: messages.common, askStella: messages.askStella }}>
          {children}
          <SignInDialogHost />
          <AfterDownloadHost />
          <AskStella />
          <EmbeddedThemeBridge />
          <SmoothScroll />
          <SiteView />
        </I18nProvider>
      </body>
    </html>
  );
}
