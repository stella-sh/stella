import type { Metadata } from "next";
import {
  noteProduct,
  releaseAnchor,
  noteText,
  noteTitle,
  releaseDayAnchor,
  releaseDayLabel,
  releaseDays,
  releaseDemoUrl,
  releaseHeadline,
  releaseKey,
  releaseLayout,
  stellaReleases,
  type StellaRelease,
  type StellaReleaseDemo,
  type StellaReleaseFeature,
  type StellaReleaseNote,
} from "@stella/contracts/stella-releases";
import Link from "next/link";
import posterManifest from "../../../../../whats-new-demos/posters/manifest.json";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import { ReleaseTime } from "./release-date";
import w from "./whats-new.module.css";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  title: "What's New",
  description:
    "Every Stella release, in plain English, day by day.",
  alternates: { canonical: "/learn-more/whats-new" },
  openGraph: websiteOpenGraph("/learn-more/whats-new"),
};

const DEMO_SCENES: Record<string, { narrowBelow: number; tiny?: Record<string, string | undefined> }> = posterManifest.scenes;
const POSTER_VARIANTS = ["wide-full", "wide-reduce", "phone-full", "phone-reduce"] as const;

function demoLayoutCss(ids: string[]): string {
  return ids
    .filter((id) => DEMO_SCENES[id])
    .map((id) => {
      const scene = `.${w.demo}[data-demo="${id}"]`;
      const narrow = `@container (width < ${DEMO_SCENES[id]!.narrowBelow}px)`;
      return (
        `${narrow}{${scene}{aspect-ratio:1/1}${scene} .${w.wide}{display:none}${scene} .${w.phone}.${w.full}{display:block}}` +
        `@media (prefers-reduced-motion: reduce){${narrow}{${scene} .${w.phone}.${w.full}{display:none}${scene} .${w.phone}.${w.reduce}{display:block}}}`
      );
    })
    .join("");
}

function DemoPosters({ id }: { id: string }) {
  if (!DEMO_SCENES[id]) return null;
  return POSTER_VARIANTS.map((variant) => {
    const [layout, motion] = variant.split("-") as ["wide" | "phone", "full" | "reduce"];
    const tiny = DEMO_SCENES[id]!.tiny?.[variant];
    return (
      // eslint-disable-next-line @next/next/no-img-element -- a first frame that must match the page pixel for pixel
      <img
        key={variant}
        className={`${w.poster} ${w[layout]} ${w[motion]}`}
        src={`/whats-new/demos/posters/${id}-${variant}.webp`}
        alt=""
        aria-hidden="true"
        loading="lazy"
        decoding="async"
        draggable={false}
        style={tiny ? { backgroundImage: `url(${tiny})` } : undefined}
      />
    );
  });
}

const PRODUCT_LABEL = { Mobile: "Phone", Launcher: "Installer", Backend: "Cloud" } as const;

function Demo({ demo }: { demo: StellaReleaseDemo }) {
  return (
    <div className={w.media}>
      <figure className={w.demo} data-demo={demo.id}>
        <DemoPosters id={demo.id} />
        <iframe src={releaseDemoUrl(demo, { origin: "" })} title={demo.label} loading="lazy" tabIndex={-1} />
      </figure>
    </div>
  );
}

function Feature({ feature }: { feature: StellaReleaseFeature }) {
  const title = noteTitle(feature.note);
  const product = noteProduct(feature.note);
  return (
    <section className={w.feature}>
      {title ? <h4 className={w.featureTitle}>{title}</h4> : null}
      <p className={title ? w.featureText : w.featureLead}>
        {product ? <span className={w.product}>{PRODUCT_LABEL[product]}</span> : null}
        {noteText(feature.note)}
      </p>
      <Demo demo={feature.demo} />
    </section>
  );
}

function ChangeRow({ item }: { item: StellaReleaseNote }) {
  const product = noteProduct(item);
  return (
    <li>
      {product ? <span className={w.product}>{PRODUCT_LABEL[product]}</span> : null}
      {noteText(item)}
    </li>
  );
}

function Release({ entry }: { entry: StellaRelease }) {
  const { gallery, features, highlights, more } = releaseLayout(entry);
  return (
    <li id={releaseAnchor(entry)} className={w.entry}>
      <div className={w.entryHead}>
        <h3 className={w.release}>{releaseHeadline(entry)}</h3>
        {entry.at || entry.release !== undefined ? (
          <span className={w.time}>
            <ReleaseTime date={entry.date} at={entry.at} release={entry.release} from={entry.from} />
          </span>
        ) : null}
      </div>
      {gallery.length > 0 ? (
        <div className={w.gallery} data-count={gallery.length}>
          {gallery.map((demo) => (
            <div key={demo.id} className={w.galleryItem}>
              <Demo demo={demo} />
              {gallery.length > 1 ? <p className={w.caption}>{demo.label}</p> : null}
            </div>
          ))}
        </div>
      ) : null}
      {features.length > 0 ? (
        <div className={w.features}>
          {features.map((feature) => (
            <Feature key={feature.demo.id} feature={feature} />
          ))}
        </div>
      ) : null}
      {highlights.length > 0 ? (
        <ul className={w.highlights}>
          {highlights.map((item, idx) => (
            <ChangeRow key={`h-${idx}`} item={item} />
          ))}
        </ul>
      ) : null}
      {more.length > 0 ? (
        <details className={w.more}>
          <summary>
            <span>{highlights.length > 0 || features.length > 0 ? "More in this release" : "What changed"}</span>
            <span className={w.count}>{more.length}</span>
            <i className={w.icon} aria-hidden="true" />
          </summary>
          <ul className={w.moreList}>
            {more.map((item, idx) => (
              <ChangeRow key={`m-${idx}`} item={item} />
            ))}
          </ul>
        </details>
      ) : null}
    </li>
  );
}

export default function WhatsNew() {
  const demoIds = [...new Set(stellaReleases.flatMap((entry) => (entry.demos ?? []).map((demo) => demo.id)))];
  return (
    <PageShell>
      <style>{demoLayoutCss(demoIds)}</style>
      <section className={pg.hero} data-tone="light" data-bg="#ffffff">
        <p className={pg.eyebrow}>
          <Link href="/learn-more" className={w.crumb}>
            Learn more
          </Link>{" "}
          / What&apos;s new
        </p>
        <h1 className={pg.title}>
          Every release, <em>in plain English.</em>
        </h1>
        <p className={pg.lede}>Stella ships small, frequent releases. Here&apos;s everything that changed, day by day.</p>
      </section>

      <section className={w.log} data-tone="light" data-bg="#ffffff" aria-label="Releases by day">
        <ol>
          {releaseDays(stellaReleases).map((day) => (
            <li key={day.key} id={releaseDayAnchor(day)} className={w.day}>
              <h2 className={w.dayTitle}>{releaseDayLabel(day)}</h2>
              <ol className={w.releases}>
                {day.releases.map((entry) => (
                  <Release key={releaseKey(entry)} entry={entry} />
                ))}
              </ol>
            </li>
          ))}
        </ol>
      </section>
    </PageShell>
  );
}
