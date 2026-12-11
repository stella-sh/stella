import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppShot } from "@/components/catalog/app-ui";
import c from "@/components/catalog/catalog.module.css";
import { Backdrop } from "@/components/landing/backdrop";
import { Finale } from "@/components/landing/closing";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { HeroCta } from "@/components/problems/how-ui";
import h from "@/components/problems/how.module.css";
import {
  APPS_DESCRIPTION,
  APPS_INDEX_PATH,
  APPS_TITLE,
  CATALOG_APPS_LIVE,
  appPath,
  platformNames,
  publishedCatalogApps,
} from "@/lib/catalog-apps";
import { getSiteUrl } from "@/lib/site-url";
import { SHARED_SHARE_IMAGE, STELLA_X_HANDLE, websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = CATALOG_APPS_LIVE
  ? {
      title: { absolute: `${APPS_TITLE} | Stella` },
      description: APPS_DESCRIPTION,
      alternates: { canonical: APPS_INDEX_PATH, types: { "text/markdown": `${APPS_INDEX_PATH}.md` } },
      openGraph: websiteOpenGraph(APPS_INDEX_PATH, { title: APPS_TITLE, description: APPS_DESCRIPTION }),
      twitter: { card: "summary_large_image", site: STELLA_X_HANDLE, title: APPS_TITLE, description: APPS_DESCRIPTION, images: [SHARED_SHARE_IMAGE.url] },
    }
  : {};

export default function AppsIndex() {
  if (!CATALOG_APPS_LIVE) notFound();
  const apps = publishedCatalogApps();
  const site = getSiteUrl();
  const url = new URL(APPS_INDEX_PATH, site).href;
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: APPS_TITLE,
      description: APPS_DESCRIPTION,
      url,
      mainEntity: {
        "@type": "ItemList",
        itemListElement: apps.map((app, i) => ({
          "@type": "ListItem",
          position: i + 1,
          name: app.name,
          url: new URL(appPath(app.id), site).href,
        })),
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "Free apps", item: url },
      ],
    },
  ];

  return (
    <div className={`${l.root} ${landingFontVars}`} data-landing-root="" data-native-scroll="">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <Backdrop />
      <LandingHeader />
      <main>
        <div className={h.page} data-tone="light" data-bg="#ffffff">
          <header className={h.hero}>
            <h1 className={h.title}>Free apps.</h1>
            <p className={h.sub}>Download Stella from an App’s page and it opens ready to use. No account.</p>
            <HeroCta desktopOnly also={{ href: "#apps", label: "See the apps" }} />
          </header>

          <section id="apps" className={c.hub} aria-label="The apps">
            <ul className={h.cards}>
              {apps.map((app) => (
                <li key={app.id}>
                  <Link href={appPath(app.id)} className={h.card}>
                    <AppShot app={app} className={c.cardShot} />
                    <h2 className={h.cardTitle}>{app.name}</h2>
                    <p className={h.cardLede}>{app.line}</p>
                    <span className={c.runs}>Free · {platformNames(app.platforms)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
          <div className={h.end} />
        </div>
        <Finale />
      </main>
      <LandingFooter />
    </div>
  );
}