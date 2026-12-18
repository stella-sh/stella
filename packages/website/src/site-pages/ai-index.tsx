import type { Metadata } from "next";
import Link from "next/link";
import { DownloadButton, FreeNote } from "@/components/download-button";
import { Backdrop } from "@/components/landing/backdrop";
import { Finale } from "@/components/landing/closing";
import { LandingFooter } from "@/components/landing/landing-footer";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { localizeHref, type Locale } from "@/i18n/config";
import { getMessages, localeAlternates, ogLocale } from "@/i18n/server";
import { ANSWER_GROUPS, ANSWER_PAGES, answerTitle } from "@/lib/answers";
import { isLocalizedAnswerKind, localizeAnswerPage } from "@/lib/answers-i18n";
import { getSiteUrl } from "@/lib/site-url";
import { OG_BASE, STELLA_X_HANDLE } from "@/lib/social-metadata";
import a from "@/app/(site)/ai/[slug]/answer.module.css";
import x from "@/app/(site)/ai/index.module.css";

export async function aiIndexMetadata(locale: Locale): Promise<Metadata> {
  const { title, description } = (await getMessages(locale)).ai.index;
  return {
    title: { absolute: `${title} | Stella` },
    description,
    alternates: localeAlternates("/ai", locale, { types: { "text/markdown": "/ai.md" } }),
    openGraph: {
      ...OG_BASE,
      ...ogLocale(locale),
      type: "website",
      title,
      description,
      url: localizeHref(locale, "/ai"),
      images: [{ url: "/og/ai/index.png", width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: "summary_large_image",
      site: STELLA_X_HANDLE,
      title,
      description,
      images: [{ url: "/og/ai/index.png", alt: title }],
    },
  };
}

/** /ai: every page in English; in another language, only the translated ones (comparisons, how-tos, answers). */
export async function AiIndexPage({ locale }: { locale: Locale }) {
  const messages = await getMessages(locale);
  const m = messages.ai;
  const en = locale === "en";
  const pages = ANSWER_PAGES.filter((page) => en || isLocalizedAnswerKind(page.kind)).map((page) =>
    localizeAnswerPage(page, messages.aiPages, locale),
  );
  const groups = ANSWER_GROUPS.filter((group) => (en || isLocalizedAnswerKind(group.kind)) && pages.some((page) => page.kind === group.kind)).map((group) => ({
    kind: group.kind,
    title: en ? group.title : (m.groups[group.kind as keyof typeof m.groups] ?? group.title),
  }));
  const href = (slug: string) => localizeHref(locale, `/ai/${slug}`);
  const site = getSiteUrl();
  const url = new URL(localizeHref(locale, "/ai"), site).href;
  const lang = en ? {} : { inLanguage: locale };
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: m.index.title,
      description: m.index.description,
      url,
      mainEntity: {
        "@type": "ItemList",
        itemListElement: pages.map((page, i) => ({
          "@type": "ListItem",
          position: i + 1,
          name: page.metaTitle,
          url: new URL(href(page.slug), site).href,
        })),
      },
      ...lang,
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: m.breadcrumbAnswers, item: url },
      ],
    },
  ];

  return (
    <div className={`${l.root} ${landingFontVars}`} data-landing-root="" data-native-scroll="">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <Backdrop />
      <LandingHeader />
      <main>
        <section className={a.hero} data-tone="light" data-bg="#ffffff" aria-labelledby="index-title">
          <h1 id="index-title" className={a.title}>
            {m.index.heading}
          </h1>
          <p className={a.answer}>{m.index.intro}</p>
          <div className={a.cta}>
            <DownloadButton />
            <FreeNote />
          </div>
        </section>

        {groups.map((group) => (
          <section key={group.kind} className={x.group} data-tone="light" data-bg="#ffffff" aria-labelledby={`g-${group.kind}`}>
            <h2 id={`g-${group.kind}`} className={x.groupTitle}>
              {group.title}
            </h2>
            <ul className={x.list}>
              {pages
                .filter((page) => page.kind === group.kind)
                .map((page) => (
                  <li key={page.slug}>
                    <Link href={href(page.slug)} className={x.item}>
                      <span className={x.itemTitle}>{answerTitle(page)}</span>
                      <span className={x.itemBody}>{page.metaDescription}</span>
                    </Link>
                  </li>
                ))}
            </ul>
          </section>
        ))}

        <Finale />
      </main>
      <LandingFooter />
    </div>
  );
}