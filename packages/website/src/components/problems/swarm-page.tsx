import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingHeader } from "@/components/landing/landing-header";
import l from "@/components/landing/landing.module.css";
import { SWARM_GUIDE as page, SWARM_MOMENTS, SWARM_SETUP } from "@/lib/problems/pages/swarm";
import { getNiche, nichePath, problemJsonLd, problemPath } from "@/lib/problems";
import { getSiteUrl } from "@/lib/site-url";
import { CrateRun, SwarmPrompts } from "./swarm-interactive";
import s from "./swarm.module.css";

export function SwarmPage() {
  const site = getSiteUrl();
  const niche = getNiche(page.niche)!;
  const [breadcrumbs] = problemJsonLd(page, site);
  const url = new URL(problemPath(page), site).href;
  const jsonLd = [breadcrumbs, {
    "@context": "https://schema.org",
    "@type": "Article",
    url,
    headline: page.h1,
    description: page.description,
    author: { "@type": "Organization", name: "Stella", url: site.origin },
    datePublished: page.lastChecked,
    dateModified: page.lastChecked,
    citation: SWARM_MOMENTS.map(({ href }) => href),
  }];
  return (
    <div className={`${l.root} ${s.root}`} data-landing-root="" data-native-scroll="">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <LandingHeader />
      <main>
        <article className={s.article} data-playable-guide="" data-tone="light" data-bg="#ffffff">
          <header className={s.row}>
            <div>
              <div className={s.byline}>
                <Link href={nichePath(niche)}>{niche.name}</Link>
                <time dateTime={page.lastChecked}>Dec 11, 2026</time>
              </div>
              <h1>{page.h1}</h1>
              <p className={s.answer}>{page.answer}</p>
              <a className={s.source} href={SWARM_MOMENTS[0].href}>
                Watch xQc explain it at 17:26 <ArrowUpRight size={17} aria-hidden />
              </a>
            </div>
            <CrateRun />
          </header>
          <section className={s.row} id="get" aria-labelledby="try-title">
            <div>
              <h2 id="try-title">Try “swarm it” in Stella.</h2>
              <p>{SWARM_SETUP}</p>
              <p>{page.gets.join(" ")}</p>
            </div>
            <SwarmPrompts guide={`${page.niche}/${page.slug}`} />
          </section>
          <section className={s.row} aria-labelledby="stream-title">
            <div>
              <h2 id="stream-title">On xQc’s stream</h2>
              <nav className={s.times} aria-label="Watch on xQc Gaming">
                {SWARM_MOMENTS.map(({ time, label, href }) => (
                  <a href={href} key={time}>
                    <span>{time}</span>{label}<ArrowUpRight size={17} aria-hidden />
                  </a>
                ))}
              </nav>
            </div>
            <div>
              {page.faq.map(({ q, a }) => (
                <div className={s.question} key={q}><h3>{q}</h3><p>{a}</p></div>
              ))}
            </div>
          </section>
        </article>
      </main>
      <LandingFooter />
    </div>
  );
}
