import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Bell, CalendarClock, Cpu, FileText, KeyRound } from "lucide-react";
import { Card, Her, Me, MockChat, MockStage, Stamp, Task } from "@/components/landing/chat-mock";
import { Finale } from "@/components/landing/closing";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import { StellaMark } from "@/components/stella-mark";
import styles from "@/app/(site)/one-chat/one-chat.module.css";
import { localizeHref, type Locale } from "@/i18n/config";
import { rich } from "@/i18n/format";
import { getMessages, localeAlternates } from "@/i18n/server";
import { websiteOpenGraph } from "@/lib/social-metadata";

const PATH = "/one-chat";

export async function oneChatMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).oneChat;
  return {
    title: m.meta.title,
    description: m.meta.description,
    alternates: localeAlternates(PATH, locale),
    openGraph: websiteOpenGraph(PATH, {}, locale),
  };
}

const DARK = { id: "default", dark: true };

export async function OneChatPage({ locale }: { locale: Locale }) {
  const all = await getMessages(locale);
  const m = all.oneChat;
  const k = m.mock;
  const em = { em: (chunks: ReactNode, key: string) => <em key={key}>{chunks}</em> };
  const pricingLink = {
    link: (chunks: ReactNode, key: string) => (
      <Link key={key} href={localizeHref(locale, "/pricing")}>
        {chunks}
      </Link>
    ),
  };
  return (
    <PageShell
      closing={<Finale title={m.finale.title} body={rich(m.finale.body, pricingLink)} note={all.common.priceLine} />}
    >
      <section className={`${pg.hero} ${pg.center}`} data-tone="light" data-bg="#ffffff">
        <p className={pg.eyebrow}>{m.hero.eyebrow}</p>
        <h1 className={pg.title}>{rich(m.hero.title, em)}</h1>
        <p className={pg.lede}>{m.hero.lede}</p>
      </section>

      <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="one-place">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>{m.onePlace.eyebrow}</p>
          <h2 id="one-place" className={pg.h2}>
            {m.onePlace.title}
          </h2>
          <p>{m.onePlace.body}</p>
        </div>
        <MockStage>
          <MockChat>
            <Stamp d={0}>{k.lastWeek}</Stamp>
            <Me d={150}>{k.partyAsk}</Me>
            <Her d={500}>{k.partyReply}</Her>
            <Stamp d={900}>{k.thisMorning}</Stamp>
            <Me d={1050}>{k.invitesAsk}</Me>
            <Her d={1400}>{k.invitesReply}</Her>
            <Stamp d={1800}>{k.now}</Stamp>
            <Me d={1950}>{k.saturdayAsk}</Me>
            <Her d={2400}>{k.saturdayReply}</Her>
          </MockChat>
        </MockStage>
      </section>

      <section className={`${pg.split} ${pg.flip}`} data-tone="light" data-bg="#f1f1f4" aria-labelledby="no-waiting">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>{m.noWaiting.eyebrow}</p>
          <h2 id="no-waiting" className={pg.h2}>
            {m.noWaiting.title}
          </h2>
          <p>{m.noWaiting.body}</p>
        </div>
        <MockStage dark>
          <MockChat theme={DARK} status={k.inProgress} typed={k.keepTyping} typedAt={1400}>
            <Me d={0}>{k.bigAsk}</Me>
            <Task label={k.taskReceipts} d={350} />
            <Task label={k.taskInvites} d={550} />
            <Task label={k.taskCake} d={750} doneAt={1900} />
            <Her d={2900}>{k.cakeReply}</Her>
          </MockChat>
        </MockStage>
      </section>

      <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="nothing-lost">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>{m.nothingLost.eyebrow}</p>
          <h2 id="nothing-lost" className={pg.h2}>
            {m.nothingLost.title}
          </h2>
          <p>{m.nothingLost.body}</p>
        </div>
        <MockStage>
          <MockChat>
            <Me d={0}>{k.depositAsk}</Me>
            <Her d={350}>{k.depositReply}</Her>
            <Card d={800} icon={<FileText size={15} />} title={k.receiptFile} meta={k.result} />
            <Card d={1150} icon={<Bell size={15} />} title={k.reminderTitle} meta={k.reminderMeta} />
            <Card d={1500} icon={<CalendarClock size={15} />} title={k.scheduledTitle} meta={k.scheduledMeta} />
          </MockChat>
        </MockStage>
      </section>

      <section className={`${pg.split} ${pg.flip} ${pg.panel}`} data-tone="dark" data-bg="#ffffff" aria-labelledby="any-brain">
        <div className={`${pg.copy} ${styles.onDark}`}>
          <p className={pg.eyebrow}>{m.anyBrain.eyebrow}</p>
          <h2 id="any-brain" className={pg.h2}>
            {m.anyBrain.title}
          </h2>
          <p>{m.anyBrain.body}</p>
        </div>
        <MockStage dark className={styles.engineStage}>
          <div className={styles.engines}>
            <span className={`${styles.engine} ${styles.lead}`} style={{ ["--d" as string]: "0ms" }}>
              <span className={styles.engineMark}>
                <StellaMark size={44} />
              </span>
              <b>Stella</b>
              <em>{m.anyBrain.zeroSetup}</em>
            </span>
            <span className={styles.engine} style={{ ["--d" as string]: "120ms" }}>
              <span className={styles.engineMark} data-tile="claude">
                <img src="/landing/logos/claude-code.svg" alt="" width={40} height={40} />
              </span>
              <b>Claude</b>
            </span>
            <span className={styles.engine} style={{ ["--d" as string]: "200ms" }}>
              <span className={styles.engineMark} data-tile="chatgpt">
                <img src="/landing/logos/chatgpt.svg" alt="" width={40} height={40} />
              </span>
              <b>Codex</b>
            </span>
            <span className={styles.engine} style={{ ["--d" as string]: "280ms" }}>
              <span className={styles.engineMark}>
                <Cpu size={26} />
              </span>
              <b>{m.anyBrain.localModel}</b>
            </span>
            <span className={styles.engine} style={{ ["--d" as string]: "360ms" }}>
              <span className={styles.engineMark}>
                <KeyRound size={26} />
              </span>
              <b>{m.anyBrain.ownKey}</b>
            </span>
          </div>
        </MockStage>
      </section>

      <section className={pg.split} data-tone="light" data-bg="#ffffff" aria-labelledby="built-in">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>{m.builtIn.eyebrow}</p>
          <h2 id="built-in" className={pg.h2}>
            {m.builtIn.title}
          </h2>
          <p>{rich(m.builtIn.body, pricingLink)}</p>
        </div>
        <MockStage className={styles.mediaStage}>
          <div className={styles.media}>
            <figure className={styles.tile} data-kind="image" style={{ ["--d" as string]: "0ms" }}>
              <img src="/landing/cabin.webp" alt="" loading="lazy" decoding="async" />
              <figcaption>{m.builtIn.images}</figcaption>
            </figure>
            <figure className={styles.tile} data-kind="video" style={{ ["--d" as string]: "120ms" }}>
              <img src="/landing/cabin-poster.webp" alt="" loading="lazy" decoding="async" />
              <span className={styles.play} />
              <figcaption>{m.builtIn.video}</figcaption>
            </figure>
            <figure className={styles.tile} data-kind="music" style={{ ["--d" as string]: "240ms" }}>
              <img src="/landing/record.webp" alt="" loading="lazy" decoding="async" />
              <figcaption>{m.builtIn.music}</figcaption>
            </figure>
            <figure className={styles.tile} data-kind="sound" style={{ ["--d" as string]: "360ms" }}>
              <span className={styles.bars}>
                {[38, 72, 54, 90, 62, 100, 46, 80, 58, 34, 68, 50].map((h, i) => (
                  <i key={i} style={{ height: `${h}%`, ["--i" as string]: i }} />
                ))}
              </span>
              <figcaption>{m.builtIn.sound}</figcaption>
            </figure>
            <figure className={styles.tile} data-kind="3d" style={{ ["--d" as string]: "480ms" }}>
              <img src="/landing/cat-poster.webp" alt="" loading="lazy" decoding="async" />
              <figcaption>{m.builtIn.threeD}</figcaption>
            </figure>
            <figure className={styles.tile} data-kind="voice" style={{ ["--d" as string]: "600ms" }}>
              <span className={styles.orb} />
              <figcaption>{m.builtIn.liveVoice}</figcaption>
            </figure>
          </div>
        </MockStage>
      </section>
    </PageShell>
  );
}
