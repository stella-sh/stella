import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppShot } from "@/components/catalog/app-ui";
import c from "@/components/catalog/catalog.module.css";
import { PageApp } from "@/components/download-button";
import { Backdrop } from "@/components/landing/backdrop";
import { Finale } from "@/components/landing/closing";
import f from "@/components/landing/faq.module.css";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { LinkedText } from "@/components/landing/linked-text";
import { HeroCta } from "@/components/problems/how-ui";
import h from "@/components/problems/how.module.css";
import {
  APPS_INDEX_PATH,
  appGuideId,
  appPath,
  platformNames,
  publishedCatalogApps,
  type CatalogAppEntry,
} from "@/lib/catalog-apps";
import { getSiteUrl } from "@/lib/site-url";
import { SHARED_SHARE_IMAGE, STELLA_X_HANDLE, websiteOpenGraph } from "@/lib/social-metadata";

export const dynamicParams = false;

type Params = { params: Promise<{ slug: string }> };

const findApp = (slug: string) => publishedCatalogApps().find((app) => app.id === slug);

export function generateStaticParams() {
  return publishedCatalogApps().map((app) => ({ slug: app.id }));
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { slug } = await params;
  const app = findApp(slug);
  if (!app) return {};
  const path = appPath(app.id);
  return {
    title: { absolute: `${app.metaTitle} | Stella` },
    description: app.metaDescription,
    alternates: { canonical: path, types: { "text/markdown": `${path}.md` } },
    openGraph: websiteOpenGraph(path, { title: app.metaTitle, description: app.metaDescription }),
    twitter: {
      card: "summary_large_image",
      site: STELLA_X_HANDLE,
      title: app.metaTitle,
      description: app.metaDescription,
      images: [SHARED_SHARE_IMAGE.url],
    },
  };
}

/** Only what is true of the App: free, and the systems it runs on. No ratings. */
function jsonLd(app: CatalogAppEntry, site: URL) {
  const url = new URL(appPath(app.id), site).href;
  return [
    {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name: app.name,
      description: app.metaDescription,
      url,
      applicationCategory: "UtilitiesApplication",
      operatingSystem: platformNames(app.platforms),
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      publisher: { "@type": "Organization", name: "Stella", url: site.origin },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "Free apps", item: new URL(APPS_INDEX_PATH, site).href },
        { "@type": "ListItem", position: 3, name: app.name, item: url },
      ],
    },
  ];
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className={h.section} aria-labelledby={`${id}-title`} id={id}>
      <div className={h.sectionHead}>
        <h2 id={`${id}-title`} className={h.h2}>
          {title}
        </h2>
      </div>
      <div>{children}</div>
    </section>
  );
}

export default async function CatalogAppPage({ params }: Params) {
  const { slug } = await params;
  const app = findApp(slug);
  if (!app) notFound();

  return (
    <PageApp app={app.id}>
    <div className={`${l.root} ${landingFontVars}`} data-landing-root="" data-native-scroll="">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd(app, getSiteUrl())) }} />
      <Backdrop />
      <LandingHeader />
      <main>
          <article className={h.page} data-tone="light" data-bg="#ffffff">
            <header className={h.hero} data-clip="">
              <h1 className={h.title} data-long={app.name.length > 20 ? "" : undefined}>
                {app.name}
              </h1>
              <p className={h.sub}>{app.line}</p>
              <HeroCta guide={appGuideId(app.id)} />
              <AppShot app={app} className={h.heroClip} eager />
            </header>

            <Section id="facts" title="What it does.">
              <ul className={c.facts}>
                {app.facts.map((fact) => (
                  <li key={fact.title}>
                    <h3>{fact.title}</h3>
                    <p>{fact.body}</p>
                  </li>
                ))}
              </ul>
            </Section>

            <Section id="compare" title="Free, for real.">
              <p className={c.compare}>{app.compare.line}</p>
              {app.compare.sources ? (
                <p className={c.sources}>
                  <LinkedText text={app.compare.sources} />
                </p>
              ) : null}
            </Section>

            <section className={f.faq} aria-labelledby="faq-title" id="faq">
              <div className={f.head}>
                <h2 id="faq-title" className={f.title}>
                  Questions.
                </h2>
              </div>
              <div className={f.list}>
                {app.faq.map((item, i) => (
                  <details key={item.q} className={f.item} open={i === 0}>
                    <summary className={f.q}>
                      <span>{item.q}</span>
                      <i className={f.icon} aria-hidden="true" />
                    </summary>
                    <div className={f.a}>
                      <p>
                        <LinkedText text={item.a} />
                      </p>
                    </div>
                  </details>
                ))}
              </div>
            </section>
            <div className={h.end} />
          </article>
          <Finale title={`Get ${app.name}.`} note={`Free · ${platformNames(app.platforms)}`} />
      </main>
      <LandingFooter />
    </div>
    </PageApp>
  );
}