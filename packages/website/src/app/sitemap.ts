import type { MetadataRoute } from "next";
import { ANSWER_PAGES } from "@/lib/answers";
import { LEARN_PATH } from "@/lib/chores";
import { nichePath, publishedEntries, publishedNiches } from "@/lib/problems";
import { PRODUCT_DOCS } from "@/lib/product-docs";
import { APPS_INDEX_PATH, appPath, publishedCatalogApps } from "@/lib/catalog-apps";
import { getSiteUrl } from "@/lib/site-url";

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

export default function sitemap(): MetadataRoute.Sitemap {
  const base = getSiteUrl();
  const now = new Date();

  const pages: MetadataRoute.Sitemap = ROUTES.map((route) => ({
    url: new URL(route.path, base).href,
    lastModified: now,
    changeFrequency: route.changeFrequency,
    priority: route.priority,
  }));

  const answerEntries: MetadataRoute.Sitemap = ANSWER_PAGES.map((page) => ({
    url: new URL(`/ai/${page.slug}`, base).href,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.8,
  }));

  const howEntries: MetadataRoute.Sitemap = [
    { url: new URL("/how", base).href, lastModified: now, changeFrequency: "weekly", priority: 0.7 },
    { url: new URL(LEARN_PATH, base).href, lastModified: now, changeFrequency: "weekly", priority: 0.7 },
    ...publishedNiches().map((niche) => ({
      url: new URL(nichePath(niche), base).href,
      lastModified: now,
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
    { url: new URL("/docs", base).href, lastModified: now, changeFrequency: "weekly", priority: 0.6 },
    ...PRODUCT_DOCS.map((doc) => ({
      url: new URL(`/docs/${doc.slug}`, base).href,
      lastModified: now,
      changeFrequency: "weekly" as const,
      priority: 0.5,
    })),
    {
      url: new URL("/docs/media", base).href,
      lastModified: now,
      changeFrequency: "monthly",
      priority: 0.4,
    },
  ];

  const apps = publishedCatalogApps();
  const appEntries: MetadataRoute.Sitemap = apps.length
    ? [
        { url: new URL(APPS_INDEX_PATH, base).href, lastModified: now, changeFrequency: "weekly", priority: 0.7 },
        ...apps.map((app) => ({
          url: new URL(appPath(app.id), base).href,
          lastModified: now,
          changeFrequency: "monthly" as const,
          priority: 0.8,
        })),
      ]
    : [];

  return [...pages, ...answerEntries, ...howEntries, ...appEntries, ...docsEntries];
}
