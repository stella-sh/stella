import type { Metadata } from "next";
import Link from "next/link";
import { Backdrop } from "@/components/landing/backdrop";
import { Finale } from "@/components/landing/closing";
import { LandingFooter } from "@/components/landing/landing-footer";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { HeroMascot } from "@/components/problems/hero-mascot";
import h from "@/components/problems/how.module.css";
import { HowFinder } from "@/components/problems/how-finder";
import { GuideGrid, HeroCta, HowTitle } from "@/components/problems/how-ui";
import c from "@/components/chores/chore.module.css";
import { LEARN_PATH } from "@/lib/chores";
import { HOW_INDEX_PATH, nicheEntries, nichePath, publishedChores, publishedEntries, publishedNiches } from "@/lib/problems";
import { getSiteUrl } from "@/lib/site-url";
import { OG_BASE, STELLA_X_HANDLE } from "@/lib/social-metadata";

const TITLE = "How to do it: step-by-step guides";
const DESCRIPTION =
  "Game mods, torrents, video edits, messy folders, PDFs to Excel and more: specific problems answered, and Stella (stella.sh) doing them on your computer.";

export const metadata: Metadata = {
  title: { absolute: `${TITLE} | Stella` },
  description: DESCRIPTION,
  alternates: { canonical: HOW_INDEX_PATH, types: { "text/markdown": `${HOW_INDEX_PATH}.md` } },
  openGraph: {
    ...OG_BASE,
    type: "website",
    title: TITLE,
    description: DESCRIPTION,
    url: HOW_INDEX_PATH,
  },
  twitter: { card: "summary_large_image", site: STELLA_X_HANDLE, title: TITLE, description: DESCRIPTION },
};

export default function HowIndex() {
  const site = getSiteUrl();
  const url = new URL(HOW_INDEX_PATH, site).href;
  const niches = publishedNiches();
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: TITLE,
      description: DESCRIPTION,
      url,
      mainEntity: {
        "@type": "ItemList",
        itemListElement: publishedEntries().map((page, i) => ({
          "@type": "ListItem",
          position: i + 1,
          name: page.title,
          url: new URL(page.path, site).href,
        })),
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "How-to", item: url },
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
          <header className={h.hero} data-mascot="">
            <HeroMascot />
            <HowTitle text="Stuck? Here’s how." />
            <p className={h.sub}>Find your problem. Ask Stella, and it gets done on your computer.</p>
            <HeroCta also={{ href: "#guides", label: "See the guides" }} />
          </header>

          <aside className={c.entry} aria-labelledby="learn-entry">
            <h2 id="learn-entry" className={c.entryTitle}>
              Computer chores, step by step.
            </h2>
            <p>Exact Mac and Windows steps to convert, split, merge and back up files, each with a real sample output.</p>
            <Link href={LEARN_PATH}>See all {publishedChores().length}</Link>
          </aside>

          <span id="guides" />
          <HowFinder
            total={publishedEntries().length}
            niches={niches.map((niche) => ({ slug: niche.slug, name: niche.name }))}
          />

          {niches.map((niche) => {
            const pages = nicheEntries(niche.slug);
            return (
              <section
                key={niche.slug}
                className={h.group}
                aria-labelledby={`niche-${niche.slug}`}
                data-how-group={niche.slug}
                data-find-name={niche.name.toLowerCase()}
              >
                <div className={h.groupHead}>
                  <h2 id={`niche-${niche.slug}`} className={h.h2}>
                    {niche.name}.
                  </h2>
                  <Link href={nichePath(niche)} className={h.groupLink}>
                    {pages.length === 1 ? "Open the guide" : `All ${pages.length} guides`}
                  </Link>
                </div>
                <GuideGrid pages={pages} findable />
              </section>
            );
          })}
          <div className={h.end} />
        </div>
        <Finale />
      </main>
      <LandingFooter />
    </div>
  );
}
