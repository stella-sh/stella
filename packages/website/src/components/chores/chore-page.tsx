import Link from "next/link";
import { Finale } from "@/components/landing/closing";
import { CopyPromptButton } from "@/components/copy-prompt-button";
import h from "@/components/problems/how.module.css";
import { GuideGrid, HeroCta, PromptCard } from "@/components/problems/how-ui";
import {
  LEARN_PATH,
  choreId,
  chorePath,
  choreSteps,
  formatBytes,
  plainStep,
  sourceLabel,
  type ChoreGuide,
  type ChorePreview,
  type ChoreStep,
} from "@/lib/chores";
import { HOW_INDEX_PATH, getNiche, neighbours, nichePath } from "@/lib/problems";
import c from "./chore.module.css";
import { OsSteps } from "./os-steps";
import { StepText } from "./step-text";

function Steps({ steps }: { steps: ChoreStep[] }) {
  return (
    <ol className={c.steps}>
      {steps.map((step, i) => (
        <li key={i}>
          <p>
            <StepText text={step.text} />
          </p>
          {step.code ? (
            <div className={c.code}>
              <pre>
                <code>{step.code}</code>
              </pre>
              <CopyPromptButton text={step.code} what="command" className={c.copy} />
            </div>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function Preview({ preview }: { preview: ChorePreview }) {
  switch (preview.kind) {
    case "image": {
      const caption = preview.page
        ? `Page ${preview.page}`
        : preview.frame
          ? preview.alt
          : preview.inside
            ? preview.inside
            : preview.alt.replace(/, the output file$/, "");
      return (
        <figure className={c.shot}>
          <div className={c.shotFrame}>
            {/* eslint-disable-next-line @next/next/no-img-element -- sample outputs are served as they are */}
            <img src={preview.src} alt={preview.alt} width={preview.width} height={preview.height} loading="lazy" decoding="async" />
          </div>
          <figcaption>{caption}</figcaption>
        </figure>
      );
    }
    case "text":
      if (preview.log) {
        return (
          <details className={c.log}>
            <summary>Show the full run log</summary>
            <pre>{preview.text}</pre>
          </details>
        );
      }
      return (
        <figure className={c.file}>
          <figcaption>{preview.sheet ? `${preview.name}, shown as text` : preview.name}</figcaption>
          <pre>{preview.text}</pre>
        </figure>
      );
    case "audio":
      return (
        <figure className={c.file}>
          <figcaption>{preview.name}</figcaption>
          <audio controls preload="none" src={preview.src} className={c.audio} />
        </figure>
      );
    case "list":
      return (
        <figure className={c.file}>
          <figcaption>Inside {preview.name}</figcaption>
          <ul className={c.listing}>
            {preview.items.map((item) => (
              <li key={item.name}>
                <span>{item.name}</span>
                <span>{formatBytes(item.bytes)}</span>
              </li>
            ))}
          </ul>
        </figure>
      );
  }
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className={c.section} aria-labelledby={`${id}-title`} id={id}>
      <h2 id={`${id}-title`} className={c.h2}>
        {title}
      </h2>
      <div className={c.body}>{children}</div>
    </section>
  );
}

export function ChorePage({ chore }: { chore: ChoreGuide }) {
  const niche = getNiche(chore.niche)!;
  const near = neighbours(chore, 3);
  const images = chore.proof.previews.filter((p) => p.kind === "image");
  const others = chore.proof.previews.filter((p) => p.kind !== "image");
  return (
    <>
      <article className={`${h.page} ${c.page}`} data-tone="light" data-bg="#ffffff">
        <header className={c.hero}>
          <h1 className={c.title}>{chore.title}</h1>
          <p className={c.answer}>
            <StepText text={chore.answer} />
          </p>
        </header>

        <Section id="steps" title="Step by step.">
          <OsSteps mac={<Steps steps={choreSteps(chore, "mac")} />} windows={<Steps steps={choreSteps(chore, "windows")} />} />
        </Section>

        <Section id="result" title="The result.">
          <p className={c.lead}>{chore.proof.text}</p>
          <p className={c.note}>Sample output, made from test files.</p>
          {images.length ? (
            <div className={c.shots} data-count={Math.min(images.length, 4)}>
              {images.map((p) => (
                <Preview key={p.kind === "image" ? p.src : ""} preview={p} />
              ))}
            </div>
          ) : null}
          {others.map((p, i) => (
            <Preview key={i} preview={p} />
          ))}
          <ul className={c.downloads}>
            {chore.proof.files.map((file) => (
              <li key={file.href}>
                <a href={file.href} download className={c.download}>
                  Download {file.name}
                </a>
                <span className={c.meta}>
                  {file.kind}, {formatBytes(file.bytes)}
                </span>
              </li>
            ))}
          </ul>
        </Section>

        <Section id="stella" title="Or ask Stella.">
          <PromptCard text={chore.prompt} />
          <HeroCta guide={choreId(chore)} />
        </Section>

        <Section id="sources" title="Sources.">
          <ul className={c.sources}>
            {chore.sources.map((href) => (
              <li key={href}>
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {sourceLabel(href)}
                </a>
              </li>
            ))}
          </ul>
        </Section>

        <nav className={h.group} aria-labelledby="more-title">
          <div className={h.groupHead}>
            <h2 id="more-title" className={h.h2}>
              More guides.
            </h2>
            <Link href={LEARN_PATH} className={h.groupLink}>
              All chores, step by step
            </Link>
          </div>
          <GuideGrid pages={near} />
        </nav>

        <nav className={c.crumbs} aria-label="Breadcrumb">
          <ol>
            <li>
              <Link href="/">Stella</Link>
            </li>
            <li>
              <Link href={HOW_INDEX_PATH}>How-to</Link>
            </li>
            <li>
              <Link href={nichePath(niche)}>{niche.name}</Link>
            </li>
            <li aria-current="page">{chore.title}</li>
          </ol>
        </nav>
        <div className={h.end} />
      </article>
      <Finale />
    </>
  );
}

export function choreJsonLd(chore: ChoreGuide, site: URL) {
  const niche = getNiche(chore.niche)!;
  const url = new URL(chorePath(chore), site).href;
  const section = (os: "mac" | "windows") => ({
    "@type": "HowToSection",
    name: os === "mac" ? "On a Mac" : "On Windows",
    itemListElement: choreSteps(chore, os).map((step, i) => ({
      "@type": "HowToStep",
      position: i + 1,
      text: step.code ? `${plainStep(step.text)}\n${step.code}` : plainStep(step.text),
    })),
  });
  return [
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Stella", item: site.origin },
        { "@type": "ListItem", position: 2, name: "How-to", item: new URL(HOW_INDEX_PATH, site).href },
        { "@type": "ListItem", position: 3, name: niche.name, item: new URL(nichePath(niche), site).href },
        { "@type": "ListItem", position: 4, name: chore.title, item: url },
      ],
    },
    {
      "@context": "https://schema.org",
      "@type": "HowTo",
      "@id": `${url}#steps`,
      name: chore.title,
      description: chore.description,
      url,
      inLanguage: "en",
      dateModified: chore.lastChecked,
      step: [section("mac"), section("windows")],
    },
  ];
}