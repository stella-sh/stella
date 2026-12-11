import { APPS_INDEX_PATH, CATALOG_APPS_LIVE } from "@/lib/catalog-apps";
import type { Messages } from "@/i18n/messages/en";

type FooterLabel = keyof Messages["common"]["footer"];

export type FooterLink = {
  label: FooterLabel;
  href: string;
  external?: boolean;
};

export type FooterGroup = {
  title: FooterLabel;
  items: FooterLink[];
};

export const chromeExtensionLink: FooterLink = {
  label: "chromeExtension",
  href: "https://chromewebstore.google.com/detail/stella-browser/kfnchfpocpmdblhfgcnpfaaebaioojnl",
  external: true,
};

export const homeFooterGroups: FooterGroup[] = [
  {
    title: "product",
    items: [
      { label: "learnMore", href: "/learn-more" },
      { label: "howTo", href: "/how" },
      ...(CATALOG_APPS_LIVE ? [{ label: "freeApps" as const, href: APPS_INDEX_PATH }] : []),
      { label: "oneChat", href: "/one-chat" },
      { label: "voice", href: "/voice" },
      { label: "crew", href: "/crew" },
      { label: "engines", href: "/engines" },
      { label: "compare", href: "/ai" },
      { label: "pricing", href: "/pricing" },
      { label: "signIn", href: "/sign-in" },
    ],
  },
  {
    title: "resources",
    items: [
      { label: "whatsNew", href: "/learn-more/whats-new" },
      chromeExtensionLink,
      { label: "download", href: "/download" },
      { label: "iphoneApp", href: "https://apps.apple.com/us/app/stella-your-ai/id6761148311", external: true },
      { label: "androidApp", href: "https://play.google.com/store/apps/details?id=com.fromyou.stella", external: true },
      { label: "installLinux", href: "/download#linux" },
      { label: "installArch", href: "/download#linux" },
    ],
  },
  {
    title: "community",
    items: [
      { label: "privacy", href: "/privacy" },
      { label: "terms", href: "/terms" },
    ],
  },
];