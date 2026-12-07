import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Finale } from "@/components/landing/closing";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import { AnywhereVisual, DictationVisual, EveryComputerVisual, LiveVisual, WakeWordVisual } from "@/app/(site)/voice/visuals";
import styles from "@/app/(site)/voice/voice.module.css";
import { localizeHref, type Locale } from "@/i18n/config";
import { rich } from "@/i18n/format";
import { MessagesScope } from "@/i18n/scope";
import { getMessages, localeAlternates } from "@/i18n/server";
import { websiteOpenGraph } from "@/lib/social-metadata";

const PATH = "/voice";

export async function voiceMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).voice;
  return {
    title: m.meta.title,
    description: m.meta.description,
    alternates: localeAlternates(PATH, locale),
    openGraph: websiteOpenGraph(PATH, {}, locale),
  };
}

export async function VoicePage({ locale }: { locale: Locale }) {
  const all = await getMessages(locale);
  const m = all.voice;
  const em = { em: (chunks: ReactNode, key: string) => <em key={key}>{chunks}</em> };
  const linkTo = (href: string) => ({
    link: (chunks: ReactNode, key: string) => (
      <Link key={key} href={localizeHref(locale, href)}>
        {chunks}
      </Link>
    ),
  });
  return (
    <MessagesScope locale={locale} namespaces={["voice"]}>
      <PageShell closing={<Finale title={m.finale.title} body={m.finale.body} note={all.common.priceLine} />}>
        <section className={`${pg.hero} ${pg.center}`} data-tone="light" data-bg="#ffffff">
          <p className={pg.eyebrow}>{m.hero.eyebrow}</p>
          <h1 className={pg.title}>{rich(m.hero.title, em)}</h1>
          <p className={pg.lede}>{m.hero.lede}</p>
        </section>

        <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="dictation">
          <div className={pg.copy}>
            <p className={pg.eyebrow}>{m.dictation.eyebrow}</p>
            <h2 id="dictation" className={pg.h2}>
              {m.dictation.title}
            </h2>
            <p>{m.dictation.body}</p>
          </div>
          <DictationVisual />
        </section>

        <section className={`${pg.split} ${pg.flip}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="anywhere">
          <div className={pg.copy}>
            <p className={pg.eyebrow}>{m.anywhere.eyebrow}</p>
            <h2 id="anywhere" className={pg.h2}>
              {m.anywhere.title}
            </h2>
            <p>{rich(m.anywhere.body, linkTo("/ai/wispr-flow-alternative"))}</p>
          </div>
          <AnywhereVisual />
        </section>

        <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="every-computer">
          <div className={pg.copy}>
            <p className={pg.eyebrow}>{m.everyComputer.eyebrow}</p>
            <h2 id="every-computer" className={pg.h2}>
              {m.everyComputer.title}
            </h2>
            <p>{m.everyComputer.body}</p>
          </div>
          <EveryComputerVisual />
        </section>

        <section className={`${pg.split} ${pg.flip}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="wake-word">
          <div className={pg.copy}>
            <p className={pg.eyebrow}>{m.wakeWord.eyebrow}</p>
            <h2 id="wake-word" className={pg.h2}>
              {m.wakeWord.title}
            </h2>
            <p>{m.wakeWord.body}</p>
          </div>
          <WakeWordVisual />
        </section>

        <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="live">
          <div className={pg.copy}>
            <p className={pg.eyebrow}>{m.live.eyebrow}</p>
            <h2 id="live" className={pg.h2}>
              {m.live.title}
            </h2>
            <p>{m.live.body}</p>
            <p className={styles.planNote}>{rich(m.live.planNote, linkTo("/pricing"))}</p>
          </div>
          <LiveVisual />
        </section>
      </PageShell>
    </MessagesScope>
  );
}