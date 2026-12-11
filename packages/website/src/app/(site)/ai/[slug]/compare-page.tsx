import Link from "next/link";
import { DownloadButton, FreeNote, HeroAlso } from "@/components/download-button";
import { RunResult } from "@/components/run-result";
import { TaskClips } from "@/components/task-clip";
import { LinkedText } from "@/components/landing/linked-text";
import type { Locale } from "@/i18n/config";
import { fmt } from "@/i18n/format";
import type { Messages } from "@/i18n/server";
import type { AnswerPage, CompareVisual, Comparison } from "@/lib/answers";
import a from "./answer.module.css";
import c from "./compare.module.css";
import { CostBars } from "./cost-bars";
import { PlanMatrix } from "./plan-matrix";
import { SelfChangeProof } from "./self-change-proof";

function Laptop() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 32" width="48" height="32" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <rect x="8" y="3" width="32" height="21" rx="2.5" />
      <path d="M3 28.5h42" strokeLinecap="round" />
    </svg>
  );
}

function Cloud() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 32" width="48" height="32" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
      <path d="M14 27h22a8 8 0 0 0 .8-15.96A11 11 0 0 0 15.6 9.2 9 9 0 0 0 14 27Z" />
    </svg>
  );
}

type AiMessages = Messages["ai"];

/** A link to another /ai page, already in the page's language. */
export type AnswerLink = { slug: string; href: string; title: string };

function Where({ v, them }: { v: Extract<CompareVisual, { kind: "where" }>; them: string }) {
  return (
    <section className={c.block} aria-labelledby="where-title">
      <h2 id="where-title" className={c.title}>
        {v.title}
      </h2>
      <div className={c.where}>
        <div className={c.side} data-us="">
          <Laptop />
          <p className={c.sideName}>Stella</p>
          <h3 className={c.sideTitle}>{v.stella.title}</h3>
          <ul className={c.list}>
            {v.stella.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div className={c.side}>
          <Cloud />
          <p className={c.sideName}>{them}</p>
          <h3 className={c.sideTitle}>{v.them.title}</h3>
          <ul className={c.list}>
            {v.them.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

function Platforms({ v, them, m }: { v: Extract<CompareVisual, { kind: "platforms" }>; them: string; m: AiMessages }) {
  const cell = (value: string | { note: string } | null) =>
    value && typeof value === "object" ? (
      <span className={c.unknown}>{value.note}</span>
    ) : value ? (
      <>
        <span className={c.yes} aria-hidden="true" />
        {value}
      </>
    ) : (
      <span className={c.no}>
        <span className={c.srOnly}>{m.no}</span>
        <span aria-hidden="true">—</span>
      </span>
    );
  return (
    <section className={c.block} aria-labelledby="platforms-title">
      <h2 id="platforms-title" className={c.title}>
        {v.title}
      </h2>
      <table className={c.grid}>
        <thead>
          <tr>
            <th scope="col">
              <span className={c.srOnly}>{m.where}</span>
            </th>
            <th scope="col" data-us="">
              Stella
            </th>
            <th scope="col">{them}</th>
          </tr>
        </thead>
        <tbody>
          {v.rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">{row.name}</th>
              <td data-us="">{cell(row.stella)}</td>
              <td>{cell(row.them)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Setup({ v, them }: { v: Extract<CompareVisual, { kind: "setup" }>; them: string }) {
  const column = (name: string, steps: string[], us: boolean) => (
    <div className={c.side} data-us={us ? "" : undefined}>
      <h3 className={c.sideTitle}>{name}</h3>
      <ol className={c.steps}>
        {steps.map((step, i) => (
          <li key={step}>
            <span className={c.stepNo}>{i + 1}</span>
            <span>{step}</span>
          </li>
        ))}
      </ol>
    </div>
  );
  return (
    <section className={c.block} aria-labelledby="setup-title">
      <h2 id="setup-title" className={c.title}>
        {v.title}
      </h2>
      <div className={c.where}>
        {column("Stella", v.stella, true)}
        {column(them, v.them, false)}
      </div>
    </section>
  );
}

function Surfaces({ v }: { v: Extract<CompareVisual, { kind: "surfaces" }> }) {
  return (
    <section className={c.block} aria-labelledby="surfaces-title">
      <h2 id="surfaces-title" className={c.title}>
        {v.title}
      </h2>
      <div className={c.surfaces}>
        {v.items.map((item) => (
          <div key={item.name} className={c.surface}>
            <h3 className={c.sideTitle}>{item.name}</h3>
            <p className={c.status}>{item.status}</p>
            <p className={c.body}>{item.body}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function Visual({ compare, m, locale }: { compare: Comparison; m: AiMessages; locale: Locale }) {
  const v = compare.visual;
  if (!v) return null;
  switch (v.kind) {
    case "where":
      return <Where v={v} them={compare.them} />;
    case "platforms":
      return <Platforms v={v} them={compare.them} m={m} />;
    case "setup":
      return <Setup v={v} them={compare.them} />;
    case "surfaces":
      return <Surfaces v={v} />;
    case "cost":
      return (
        <section className={c.block} aria-labelledby="cost-title">
          <h2 id="cost-title" className={c.title}>
            {v.title}
          </h2>
          <CostBars bars={v.bars} note={v.note} labels={m.cost} locale={locale} />
        </section>
      );
    case "plan-matrix":
      return (
        <div className={c.wrap}>
          <PlanMatrix apps={v.apps} title={v.title} m={m} locale={locale} />
        </div>
      );
    case "self-change":
      return (
        <div className={c.wrap}>
          <SelfChangeProof clip={false} m={m} locale={locale} />
        </div>
      );
  }
}

function Decision({ compare, m }: { compare: Comparison; m: AiMessages }) {
  return (
    <section id="side-by-side" className={c.block} aria-labelledby="compare-title">
      <h2 id="compare-title" className={c.title}>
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
            <th scope="col">{compare.them}</th>
          </tr>
        </thead>
        <tbody>
          {compare.rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td className={a.us} data-col="Stella">
                {row.stella}
              </td>
              <td data-col={compare.them}>{row.them}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className={a.pick}>
        <div>
          <h3>{compare.pickThem ?? fmt(m.pickThem, { them: compare.them })}</h3>
          <ul>
            {compare.themBetter.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div>
          <h3>{m.pickStella}</h3>
          <ul>
            {compare.stellaBetter.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      </div>
      <p className={c.method}>
        {fmt(m.compareMethod, { them: compare.them })} {compare.checked} {m.sourcesLabel}{" "}
        {compare.sources.map((source, i) => (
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

export function CompareAnswerPage({
  page,
  m,
  locale,
  others,
  allHref,
}: {
  page: AnswerPage;
  m: AiMessages;
  locale: Locale;
  /** The other comparisons, in the page's language. */
  others: AnswerLink[];
  allHref: string;
}) {
  const compare = page.compare;
  if (!compare) return null;
  const en = locale === "en";
  return (
    <>
      <section className={a.hero} data-tone="light" data-bg="#ffffff" aria-labelledby="answer-title" data-clip={compare.proof ? "" : undefined}>
        <h1 id="answer-title" className={a.title} data-long={page.headline.length > 34 ? "" : undefined}>
          {page.headline}
        </h1>
        <div className={a.cta}>
          <DownloadButton desktopOnly={page.desktopOnly ?? false} />
          <HeroAlso href="#side-by-side">{m.sideBySideLink}</HeroAlso>
          <FreeNote desktopOnly={page.desktopOnly ?? false} />
        </div>
        {compare.proof ? <TaskClips clips={[compare.proof]} className={a.heroClip} {...(en ? {} : { labels: m.clip })} /> : null}
      </section>

      <section className={c.verdict} data-tone="light" data-bg="#ffffff" aria-label={m.shortAnswerLabel}>
        <p className={c.verdictText}>
          <LinkedText text={page.answer} />
        </p>
      </section>

      <div className={c.flow} data-tone="light" data-bg="#ffffff">
        <Visual compare={compare} m={m} locale={locale} />
        {compare.run ? (
          <div className={c.wrap}>
            <RunResult
              id={compare.run}
              title={compare.runTitle}
              {...(en ? {} : { labels: m.run, note: m.run.notes[compare.run], lang: "en", copyLabels: m.copy })}
            />
          </div>
        ) : null}
        <Decision compare={compare} m={m} />

        {page.questions.length ? (
          <section className={c.block} aria-labelledby="answer-questions">
            <h2 id="answer-questions" className={c.title}>
              {m.questions}
            </h2>
            <div className={c.qa}>
              {page.questions.map((item) => (
                <div key={item.q} className={c.qaItem}>
                  <h3>{item.q}</h3>
                  <p>
                    <LinkedText text={item.a} />
                  </p>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <nav className={c.others} aria-label={m.moreComparisons}>
          <p className={c.othersTitle}>{m.moreComparisons}</p>
          <div className={c.othersList}>
            {others.map((other) => (
              <Link key={other.slug} href={other.href}>
                {other.title}
              </Link>
            ))}
            <Link href={allHref}>{m.allAnswers}</Link>
          </div>
        </nav>
      </div>
    </>
  );
}