import Link from "next/link";
import f from "@/components/landing/faq.module.css";
import { LinkedText } from "@/components/landing/linked-text";
import h from "@/components/problems/how.module.css";
import { GuideGrid, HeroCta, HowTitle } from "@/components/problems/how-ui";
import { TaskClips } from "@/components/task-clip";
import { CLIP_SETS, RUN_CLIPS, appClip } from "@/lib/task-clips";
import { RunResult } from "@/components/run-result";
import { ModelStrip, PlanCallout } from "@/components/problems/model-strip";
import { StellaDemo } from "@/components/hero-app/stella-demo";
import type { Locale } from "@/i18n/config";
import { fmt } from "@/i18n/format";
import type { Messages } from "@/i18n/server";
import type { AnswerPage } from "@/lib/answers";
import { demoFrom } from "@/lib/demo";
import type { AnswerLink } from "./compare-page";
import { getEntryById, getNiche, nichePath, type GuideEntry } from "@/lib/problems";
import { liveCatalogApp } from "@/lib/catalog-apps";
import { JobPicker, PageJobs } from "@/components/download-button";

const ownClips = (page: AnswerPage) => {
  if (page.run && page.run in RUN_CLIPS) return [RUN_CLIPS[page.run as keyof typeof RUN_CLIPS]];
  if (page.proof) return [appClip(page.proof.clip, page.proof.caption)];
  return null;
};

/** Model pages and the "use your plan" guides. Model pages are English-only; guides come translated. */
export function ModelAnswerPage({
  page,
  m,
  locale,
  more,
}: {
  page: AnswerPage;
  m: Messages["ai"];
  locale: Locale;
  /** Other pages of the same kind with a demo, in the page's language. */
  more: AnswerLink[];
}) {
  const en = locale === "en";
  const demo = page.demo;
  const steps = demo ? (en ? demoFrom(demo) : demoFrom(demo, m.demoCaptions)) : [];
  const demoLabel = fmt(m.guide.demoLabel, { headline: page.headline });
  const demoUi = en ? {} : { ui: m.demo, locale };
  const clipLabels = en ? {} : { labels: m.clip };
  const guides = (page.guides ?? []).map(getEntryById).filter((g): g is GuideEntry => Boolean(g));
  const niche = guides[0] ? getNiche(guides[0].niche) : undefined;
  const own = ownClips(page);
  const app = liveCatalogApp(page.app);

  return (
    <PageJobs page={page.slug}>
    <article className={h.page} data-tone="light" data-bg="#ffffff">
      <header className={h.hero} data-clip="">
        <HowTitle text={page.headline} />
        {page.lede ? <p className={h.sub}>{page.lede}</p> : null}
        <HeroCta desktopOnly={page.kind === "model" || Boolean(page.desktopOnly)} {...(app ? { app } : {})} />
        {en ? <JobPicker className={h.jobs} label="Pick what Stella does first:" /> : null}
        {own ? (
          <TaskClips clips={own} className={h.heroClip} {...clipLabels} />
        ) : demo ? (
          <div className={h.heroDemo}>
            <StellaDemo steps={steps} label={demoLabel} {...demoUi} />
          </div>
        ) : (
          <TaskClips clips={CLIP_SETS.model} className={h.heroClip} {...clipLabels} />
        )}
        {page.planCallout ? (
          <PlanCallout recommended={page.recommended} body={niche?.planBody} className={h.plan} />
        ) : (
          <ModelStrip recommended={page.recommended} className={h.models} {...(en ? {} : { labels: m.models })} />
        )}
      </header>

      {own && demo && !page.run && !page.proof ? (
        <div className={h.stage}>
          <StellaDemo steps={steps} label={demoLabel} {...demoUi} />
        </div>
      ) : null}

      <section className={h.section} aria-labelledby="answer-title" id="answer">
        <div className={h.sectionHead}>
          <h2 id="answer-title" className={h.h2}>
            {m.shortAnswer}
          </h2>
        </div>
        <div>
          <p className={h.answer}>
            <LinkedText text={page.answer} />
          </p>
        </div>
      </section>

      {page.run ? (
        <RunResult
          id={page.run}
          title={page.runTitle ?? m.run.title}
          {...(en ? {} : { labels: m.run, note: m.run.notes[page.run], lang: "en", copyLabels: m.copy })}
        />
      ) : null}

      {page.why?.length ? (
        <section className={h.section} aria-labelledby="why-title" id="why">
          <div className={h.sectionHead}>
            <h2 id="why-title" className={h.h2}>
              {page.whyTitle ?? m.guide.whyTitle}
            </h2>
          </div>
          <div className={h.whyList}>
            {page.why.map((item) => (
              <div key={item.title} className={h.why}>
                <h3>{item.title}</h3>
                <p>
                  <LinkedText text={item.body} />
                </p>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {guides.length ? (
        <nav className={h.group} aria-labelledby="guides-title">
          <div className={h.groupHead}>
            <h2 id="guides-title" className={h.h2}>
              {m.guide.justAsk}
            </h2>
            {niche ? (
              <Link href={nichePath(niche)} className={h.groupLink}>
                {fmt(m.guide.allGuides, { niche: niche.name })}
              </Link>
            ) : null}
          </div>
          <GuideGrid pages={guides} />
        </nav>
      ) : null}

      <section className={f.faq} aria-labelledby="faq-title" id="faq">
        <div className={f.head}>
          <h2 id="faq-title" className={f.title}>
            {m.questions}
          </h2>
        </div>
        <div className={f.list}>
          {page.questions.map((item, i) => (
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
      <nav className={h.group} aria-labelledby="more-title">
        <div className={h.groupHead}>
          <h2 id="more-title" className={h.h2}>
            {m.guide.more}
          </h2>
        </div>
        <ul className={h.niches}>
          {more.map((other) => (
            <li key={other.slug}>
              <Link href={other.href}>{other.title}</Link>
            </li>
          ))}
        </ul>
      </nav>
      <div className={h.end} />
    </article>
    </PageJobs>
  );
}
