import type { Metadata } from "next";
import Link from "next/link";
import { Backdrop } from "@/components/landing/backdrop";
import { Finale } from "@/components/landing/closing";
import { LandingFooter } from "@/components/landing/landing-footer";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import c from "@/components/chores/chore.module.css";
import { StepText } from "@/components/chores/step-text";
import h from "@/components/problems/how.module.css";
import { LEARN_DESCRIPTION, LEARN_GROUPS, LEARN_PATH, LEARN_TITLE, chorePath, getChoreById } from "@/lib/chores";
import { HOW_INDEX_PATH, publishedChores } from "@/lib/problems";
import { getSiteUrl } from "@/lib/site-url";
import { SHARED_SHARE_IMAGE, STELLA_X_HANDLE, websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  title: { absolute: `${LEARN_TITLE} | Stella` },
  description: LEARN_DESCRIPTION,
  alternates: { canonical: LEARN_PATH, types: { "text/markdown": `${LEARN_PATH}.md` } },
  openGraph: websiteOpenGraph(LEARN_PATH, { title: LEARN_TITLE, description: LEARN_DESCRIPTION }),
  twitter: {
    card: "summary_large_image",
    site: STELLA_X_HANDLE,
    title: LEARN_TITLE,
    description: LEARN_DESCRIPTION,
    images: [SHARED_SHARE_IMAGE],
  },
};

export default function LearnHub() {
  const site = getSiteUrl();
  const url = new URL(LEARN_PATH, site).href;
  const groups = LEARN_GROUPS.map((group) => ({ ...group, chores: group.ids.map((id) => getChoreById(id)!) }));
  publishedChores();
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: LEARN_TITLE,
      description: LEARN_DESCRIPTION,
      url,
      mainEntity: {
        "@type": "ItemList",
        itemListElement: groups
          .flatMap((group) => group.chores)
          .map((chore, i) => ({ "@type": "ListItem", position: i + 1, name: chore.title, url: new URL(chorePath(chore), site).href })),
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "How-to", item: new URL(HOW_INDEX_PATH, site).href },
        { "@type": "ListItem", position: 3, name: LEARN_TITLE, item: url },
      ],
    },
  ];

  return (
    <div className={`${l.root} ${landingFontVars}`} data-landing-root="" data-native-scroll="">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <Backdrop />
      <LandingHeader />
      <main>
        <div className={`${h.page} ${c.page}`} data-tone="light" data-bg="#ffffff">
          <header className={c.hero}>
            <h1 className={c.title}>{LEARN_TITLE}.</h1>
            <p className={c.answer}>The short answer, the exact steps for a Mac or a Windows PC, and a real sample output for each.</p>
            <ul className={c.jump} aria-label="Chapters">
              {groups.map((group) => (
                <li key={group.id}>
                  <a href={`#${group.id}`}>{group.title.replace(/\.$/, "")}</a>
                </li>
              ))}
            </ul>
          </header>

          {groups.map((group) => (
            <section key={group.id} id={group.id} className={c.chapter} aria-labelledby={`${group.id}-title`}>
              <div className={h.groupHead}>
                <h2 id={`${group.id}-title`} className={h.h2}>
                  {group.title}
                </h2>
              </div>
              <ul className={c.chapterList}>
                {group.chores.map((chore) => (
                  <li key={chore.slug}>
                    <Link href={chorePath(chore)}>
                      <h3 className={c.chapterTitle}>{chore.title}</h3>
                      <p className={c.chapterAnswer}>
                        <StepText text={chore.answer.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")} />
                      </p>
                      <span className={c.chapterFile}>{chore.proof.files[0]!.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ))}

          <nav className={c.crumbs} aria-label="Breadcrumb">
            <ol>
              <li>
                <Link href="/">Stella</Link>
              </li>
              <li>
                <Link href={HOW_INDEX_PATH}>How-to</Link>
              </li>
              <li aria-current="page">{LEARN_TITLE}</li>
            </ol>
          </nav>
          <div className={h.end} />
        </div>
        <Finale />
      </main>
      <LandingFooter />
    </div>
  );
}