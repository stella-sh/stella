import type { Metadata, Viewport } from "next";
import { PLAN_CATALOG, PLAN_ORDER } from "@/lib/plans";
import { IBM_Plex_Mono, Manrope, Mona_Sans } from "next/font/google";
import { getSiteUrl } from "@/lib/site-url";
import { AskStella } from "@/components/ask-stella/ask-stella";
import { SignInDialogHost } from "@/components/auth/sign-in-dialog-host";
import { EmbeddedInitScript } from "@/components/embedded/embedded-init-script";
import { EmbeddedThemeBridge } from "@/components/embedded/embedded-theme-bridge";
import { PerfInitScript } from "@/components/perf-init-script";
import { SmoothScroll } from "@/components/smooth-scroll";
import "lenis/dist/lenis.css";
import "./globals.css";

const siteUrl = getSiteUrl();
const description =
  "Stella is the easiest way to use ChatGPT, Claude or Gemini on your computer: sign in with your plan, and it uses your computer, browses the web and works with your files, all from one chat. For Mac, Windows, Linux, iPhone, Android and the web. Free with the plan you already have. Open source.";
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

export const metadata: Metadata = {
  metadataBase: siteUrl,
  title: {
    default: "Stella — Use ChatGPT, Claude or Gemini on your computer. Free.",
    template: "%s | Stella",
  },
  description,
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
    siteName: "Stella",
    type: "website",
    locale: "en_US",
    url: "/",
    images: [
      {
        url: "/og.png",
        width: 1200,
        height: 630,
        alt: "Stella — your personal AI assistant in your browser, on desktop, and on mobile.",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    site: "@stella",
    images: ["/og.png"],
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
  alternates: {
    canonical: "/",
  },
  category: "technology",
};

export const viewport: Viewport = {
  themeColor: "#f3f8ff",
  colorScheme: "light",
};

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${siteUrl.origin}/#website`,
      url: siteUrl.origin,
      name: "Stella",
      description,
      publisher: { "@id": `${siteUrl.origin}/#organization` },
    },
    {
      "@type": "Organization",
      "@id": `${siteUrl.origin}/#organization`,
      name: "Stella",
      alternateName: "Stella (stella.sh)",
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
      alternateName: "Stella (stella.sh)",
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
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <EmbeddedInitScript />
        <PerfInitScript />
      </head>
      <body className={`${sans.variable} ${display.variable} ${mono.variable}`}>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        {children}
        <SignInDialogHost />
        <AskStella />
        <EmbeddedThemeBridge />
        <SmoothScroll />
      </body>
    </html>
  );
}
