import type { MetadataRoute } from "next";
import { ANSWER_PAGES, compareCheckedIso } from "@/lib/answers";
import { LEARN_PATH } from "@/lib/chores";
import { nichePath, publishedEntries, publishedNiches } from "@/lib/problems";
import { PRODUCT_DOCS } from "@/lib/product-docs";
import { APPS_INDEX_PATH, appPath, publishedCatalogApps } from "@/lib/catalog-apps";
import { getSiteUrl } from "@/lib/site-url";
import { LOCALES, PREFIXED_LOCALES, isLocalizedPath, localizeHref } from "@/i18n/config";

type Route = {
  path: string;
  priority: number;
  changeFrequency: MetadataRoute.Sitemap[number]["changeFrequency"];
};

const ROUTES: Route[] = [
  { path: "/", priority: 1, changeFrequency: "weekly" },
  { path: "/learn-more", priority: 0.8, changeFrequency: "weekly" },
  { path: "/pricing", priority: 0.8, changeFrequency: "weekly" },
  { path: "/download", priority: 0.8, changeFrequency: "monthly" },
  { path: "/ai", priority: 0.7, changeFrequency: "weekly" },
  { path: "/one-chat", priority: 0.7, changeFrequency: "monthly" },
  { path: "/voice", priority: 0.7, changeFrequency: "monthly" },
  { path: "/engines", priority: 0.7, changeFrequency: "monthly" },
  { path: "/learn-more/whats-new", priority: 0.6, changeFrequency: "weekly" },
  { path: "/privacy", priority: 0.3, changeFrequency: "yearly" },
  { path: "/terms", priority: 0.3, changeFrequency: "yearly" },
  { path: "/copyright", priority: 0.2, changeFrequency: "yearly" },
];

/** Only pages with a dated check state when they last changed; a date that moves on every build is worth nothing to a crawler. */
const checkedOn = (dated: { checked: string }): { lastModified?: string } => {
  const iso = compareCheckedIso(dated);
  return iso ? { lastModified: iso } : {};
};

export default function sitemap(): MetadataRoute.Sitemap {
  const base = getSiteUrl();

  const pages: MetadataRoute.Sitemap = ROUTES.map((route) => ({
    url: new URL(route.path, base).href,
    changeFrequency: route.changeFrequency,
    priority: route.priority,
  }));

  const answerEntries: MetadataRoute.Sitemap = ANSWER_PAGES.map((page) => ({
    url: new URL(`/ai/${page.slug}`, base).href,
    ...checkedOn(page.compare ?? { checked: page.checked ?? "" }),
    changeFrequency: "monthly" as const,
    priority: 0.8,
  }));

  const howEntries: MetadataRoute.Sitemap = [
    { url: new URL("/how", base).href, changeFrequency: "weekly", priority: 0.7 },
    { url: new URL(LEARN_PATH, base).href, changeFrequency: "weekly", priority: 0.7 },
    ...publishedNiches().map((niche) => ({
      url: new URL(nichePath(niche), base).href,
      changeFrequency: "weekly" as const,
      priority: 0.7,
    })),
    ...publishedEntries().map((page) => ({
      url: new URL(page.path, base).href,
      lastModified: new Date(`${page.lastChecked}T12:00:00Z`),
      changeFrequency: "monthly" as const,
      priority: 0.8,
    })),
  ];

  const docsEntries: MetadataRoute.Sitemap = [
    { url: new URL("/docs", base).href, changeFrequency: "weekly", priority: 0.6 },
    ...PRODUCT_DOCS.map((doc) => ({
      url: new URL(`/docs/${doc.slug}`, base).href,
      changeFrequency: "weekly" as const,
      priority: 0.5,
    })),
    {
      url: new URL("/docs/media", base).href,
      changeFrequency: "monthly",
      priority: 0.4,
    },
  ];

  const apps = publishedCatalogApps();
  const appEntries: MetadataRoute.Sitemap = apps.length
    ? [
        { url: new URL(APPS_INDEX_PATH, base).href, changeFrequency: "weekly", priority: 0.7 },
        ...apps.map((app) => ({
          url: new URL(appPath(app.id), base).href,
          changeFrequency: "monthly" as const,
          priority: 0.8,
        })),
      ]
    : [];

  const all = [...pages, ...answerEntries, ...howEntries, ...appEntries, ...docsEntries];
  return withTranslations(all, base);
}

/**
 * Every page that has translations gets hreflang alternates (all 28 languages
 * plus x-default) and one more entry per language under /<locale>/.
 */
function withTranslations(entries: MetadataRoute.Sitemap, base: URL): MetadataRoute.Sitemap {
  const out: MetadataRoute.Sitemap = [];
  const translated: MetadataRoute.Sitemap = [];
  for (const entry of entries) {
    const path = new URL(entry.url).pathname;
    if (!isLocalizedPath(path)) {
      out.push(entry);
      continue;
    }
    const languages: Record<string, string> = {};
    for (const locale of LOCALES) languages[locale] = new URL(localizeHref(locale, path), base).href;
    languages["x-default"] = new URL(path, base).href;
    out.push({ ...entry, alternates: { languages } });
    for (const locale of PREFIXED_LOCALES) {
      translated.push({
        ...entry,
        url: languages[locale]!,
        priority: Math.round((entry.priority ?? 0.5) * 0.9 * 100) / 100,
        alternates: { languages },
      });
    }
  }
  return [...out, ...translated];
}
