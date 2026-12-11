import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DownloadButton, FreeNote, HeroAlso, PageApp } from "@/components/download-button";
import { Backdrop } from "@/components/landing/backdrop";
import { Finale } from "@/components/landing/closing";
import { LandingFooter } from "@/components/landing/landing-footer";
import { landingFontVars } from "@/components/landing/fonts";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { LinkedText } from "@/components/landing/linked-text";
import { isLocalizedPath, localizeHref, type Locale } from "@/i18n/config";
import { fmt } from "@/i18n/format";
import { getMessages, localeAlternates, ogLocale, type Messages } from "@/i18n/server";
import { liveCatalogApp } from "@/lib/catalog-apps";
import {
  ANSWER_GROUPS,
  ANSWER_PAGES,
  answerJsonLd,
  answerTitle,
  getAnswerPage,
  type AnswerPage as AnswerPageData,
} from "@/lib/answers";
import { isLocalizedAnswerKind, localizeAnswerPage, type TextTree } from "@/lib/answers-i18n";
import { getSiteUrl } from "@/lib/site-url";
import { OG_BASE, STELLA_X_HANDLE } from "@/lib/social-metadata";
import a from "@/app/(site)/ai/[slug]/answer.module.css";
import { AnswerTables } from "@/app/(site)/ai/[slug]/answer-tables";
import { CompareAnswerPage, type AnswerLink } from "@/app/(site)/ai/[slug]/compare-page";
import { ModelAnswerPage } from "@/app/(site)/ai/[slug]/model-page";
import { PlanMatrix } from "@/app/(site)/ai/[slug]/plan-matrix";
import { SelfChangeProof } from "@/app/(site)/ai/[slug]/self-change-proof";

type AiMessages = Messages["ai"];

/** /ai/<slug> pages: every kind in English; comparisons, guides and answers also in every other language. */
const pageIn = (slug: string, locale: Locale): AnswerPageData | undefined => {
  const page = getAnswerPage(slug);
  if (!page || (locale !== "en" && !isLocalizedAnswerKind(page.kind))) return undefined;
  return page;
};

/** Links to other /ai pages in `locale` (translated title and URL); translated pages only list translated pages. */
const linksTo = (pages: AnswerPageData[], text: Record<string, TextTree>, locale: Locale): AnswerLink[] =>
  pages
    .filter((page) => locale === "en" || isLocalizedAnswerKind(page.kind))
    .map((page) => ({
      slug: page.slug,
      href: localizeHref(locale, `/ai/${page.slug}`),
      title: answerTitle(localizeAnswerPage(page, text, locale)),
    }));

export async function aiAnswerMetadata(locale: Locale, slug: string): Promise<Metadata> {
  const english = pageIn(slug, locale);
  if (!english) return {};
  const messages = await getMessages(locale);
  const page = localizeAnswerPage(english, messages.aiPages, locale);
  const path = `/ai/${page.slug}`;
  const translated = isLocalizedPath(path);
  const url = localizeHref(locale, path);
  const image = { url: `/og/ai/${page.slug}.png`, width: 1200, height: 630, alt: page.metaTitle };
  const markdown = { types: { "text/markdown": `/ai/${page.slug}.md` } };
  return {
    title: { absolute: `${page.metaTitle} | Stella` },
    description: page.metaDescription,
    alternates: translated ? localeAlternates(path, locale, markdown) : { canonical: path, ...markdown },
    openGraph: {
      ...OG_BASE,
      ...(translated ? ogLocale(locale) : {}),
      title: page.metaTitle,
      description: page.metaDescription,
      url,
      type: "article",
      images: [image],
    },
    twitter: {
      card: "summary_large_image",
      site: STELLA_X_HANDLE,
      title: page.metaTitle,
      description: page.metaDescription,
      images: [{ url: image.url, alt: image.alt }],
    },
  };
}

function Compare({ page, m }: { page: AnswerPageData; m: AiMessages }) {
  const c = page.compare;
  if (!c) return null;
  return (
    <section id="side-by-side" className={a.compare} data-tone="light" data-bg="#ffffff" aria-labelledby="compare-title">
      <h2 id="compare-title" className={a.sectionTitle}>
        {m.sideBySide}
      </h2>
      <table className={a.table}>
        <thead>
          <tr>
            <th scope="col">
              <span className={a.srOnly}>{m.feature}</span>
            </th>
            <th scope="col" className={a.us}>
              Stella
            </th>
            <th scope="col">{c.them}</th>
          </tr>
        </thead>
        <tbody>
          {c.rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td className={a.us} data-col="Stella">
                {row.stella}
              </td>
              <td data-col={c.them}>{row.them}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className={a.pick}>
        <div>
          <h3>{c.pickThem ?? fmt(m.pickThem, { them: c.them })}</h3>
          <ul>
            {c.themBetter.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div>
          <h3>{m.pickStella}</h3>
          <ul>
            {c.stellaBetter.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>
      <p className={a.checked}>
        {c.checked} {m.sourcesLabel}{" "}
        {c.sources.map((source, i) => (
          <span key={source.href}>
            {i > 0 ? m.listSeparator : null}
            <a href={source.href} target="_blank" rel="noopener noreferrer">
              {source.label}
            </a>
          </span>
        ))}
        {m.sourcesEnd}
      </p>
    </section>
  );
}

function Points({ page, m }: { page: AnswerPageData; m: AiMessages }) {
  if (!page.points?.length) return null;
  return (
    <section className={a.points} data-tone="light" data-bg="#ffffff" aria-label={m.whatStellaDoes}>
      {page.points.map((point) => (
        <div key={point.title} className={a.point}>
          <h2>{point.title}</h2>
          <p>
            <LinkedText text={point.body} />
          </p>
        </div>
      ))}
    </section>
  );
}

function Steps({ page, m }: { page: AnswerPageData; m: AiMessages }) {
  if (!page.steps?.length) return null;
  return (
    <section className={a.steps} data-tone="light" data-bg="#ffffff" aria-labelledby="steps-title">
      <h2 id="steps-title" className={a.sectionTitle}>
        {page.stepsTitle ?? m.stepsTitle}
      </h2>
      <ol className={a.stepList}>
        {page.steps.map((step, i) => (
          <li key={step.title}>
            <span className={a.stepNo}>{String(i + 1).padStart(2, "0")}</span>
            <div>
              <h3>{step.title}</h3>
              <p>
                <LinkedText text={step.body} />
              </p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export async function AiAnswerPage({ locale, slug }: { locale: Locale; slug: string }) {
  const english = pageIn(slug, locale);
  if (!english) notFound();
  const messages = await getMessages(locale);
  const m = messages.ai;
  const text = messages.aiPages;
  const en = locale === "en";
  const page = localizeAnswerPage(english, text, locale);
  const site = getSiteUrl();

  const jsonLd = en
    ? answerJsonLd(page, site)
    : answerJsonLd(page, site, {
        path: localizeHref(locale, `/ai/${page.slug}`),
        indexPath: localizeHref(locale, "/ai"),
        answersName: m.breadcrumbAnswers,
        inLanguage: locale,
        english,
        offerDescription: m.offerDescription,
      });
  const groupTitle = (group: (typeof ANSWER_GROUPS)[number]) =>
    en ? group.title : (m.groups[group.kind as keyof AiMessages["groups"]] ?? group.title);
  const groups = ANSWER_GROUPS.filter((group) => en || isLocalizedAnswerKind(group.kind))
    .map((group) => ({
      kind: group.kind,
      title: groupTitle(group),
      pages: linksTo(
        ANSWER_PAGES.filter((other) => other.kind === group.kind && other.slug !== page.slug),
        text,
        locale,
      ),
    }))
    .filter((group) => group.pages.length > 0);

  return (
    <PageApp app={liveCatalogApp(page.app)?.id}>
    <div className={`${l.root} ${landingFontVars}`} data-landing-root="" data-native-scroll="">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <Backdrop />
      <LandingHeader />
      <main>
        {page.demo ? (
          <ModelAnswerPage
            page={page}
            m={m}
            locale={locale}
            more={linksTo(
              ANSWER_PAGES.filter((other) => other.kind === page.kind && other.demo && other.slug !== page.slug),
              text,
              locale,
            )}
          />
        ) : page.kind === "compare" && page.compare ? (
          <CompareAnswerPage
            page={page}
            m={m}
            locale={locale}
            others={linksTo(
              ANSWER_PAGES.filter((other) => other.kind === "compare" && other.slug !== page.slug),
              text,
              locale,
            )}
            allHref={localizeHref(locale, "/ai")}
          />
        ) : (
          <>
        <section className={a.hero} data-tone="light" data-bg="#ffffff" aria-labelledby="answer-title">
          <h1 id="answer-title" className={a.title} data-long={page.headline.length > 34 ? "" : undefined}>
            {page.headline}
          </h1>
          <div className={a.cta}>
            <DownloadButton desktopOnly={page.desktopOnly ?? false} />
            {page.compare || page.tables?.length ? <HeroAlso href="#side-by-side">{m.sideBySideLink}</HeroAlso> : null}
            <FreeNote desktopOnly={page.desktopOnly ?? false} />
          </div>
        </section>

        <section className={a.short} data-tone="light" data-bg="#ffffff" aria-labelledby="short-title">
          <h2 id="short-title" className={a.sectionTitle}>
            {m.shortAnswer}
          </h2>
          <p className={a.answer}>
            <LinkedText text={page.answer} />
          </p>
        </section>

        {page.visual === "change-card" ? <SelfChangeProof m={m} locale={locale} /> : null}

        <Compare page={page} m={m} />
        <AnswerTables page={page} m={m} />
        {page.planMatrix ? <PlanMatrix m={m} locale={locale} /> : null}
        <Steps page={page} m={m} />

        <Points page={page} m={m} />

        <section className={a.qa} data-tone="light" data-bg="#ffffff" aria-labelledby="answer-questions">
          <h2 id="answer-questions" className={a.qaTitle}>
            {m.questions}
          </h2>
          <div className={a.qaList}>
            {page.questions.map((item) => (
              <div key={item.q} className={a.qaItem}>
                <h3>{item.q}</h3>
                <p>
                  <LinkedText text={item.a} />
                </p>
              </div>
            ))}
            <Link href={localizeHref(locale, "/#faq")} className={a.qaMore}>
              {m.moreQuestions}
            </Link>
          </div>
        </section>

        <nav className={a.more} data-tone="light" data-bg="#ffffff" aria-label={m.moreAbout}>
          {groups.map((group) => (
            <div key={group.kind} className={a.moreGroup}>
              <p className={a.moreTitle}>{group.title}</p>
              {group.pages.map((other) => (
                <Link key={other.slug} href={other.href}>
                  {other.title}
                </Link>
              ))}
            </div>
          ))}
        </nav>
          </>
        )}

        <Finale />
      </main>
      <LandingFooter />
    </div>
    </PageApp>
  );
}