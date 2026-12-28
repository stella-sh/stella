import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  ArrowRight,
  AudioLines,
  Blocks,
  CalendarClock,
  Cpu,
  FolderOpen,
  Globe,
  Mic,
  Monitor,
  MousePointer2,
  PanelTopOpen,
  Smartphone,
  Sparkles,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { DownloadButton } from "@/components/download-button";
import { Her, Me, MockChat, MockStage, Stamp, Task } from "@/components/landing/chat-mock";
import { Finale } from "@/components/landing/closing";
import { InView } from "@/components/landing/in-view";
import { PageShell } from "@/components/landing/page-shell";
import pg from "@/components/landing/page.module.css";
import { localizeRelease, noteText, releaseAnchor, releaseKey, releaseLayout, stellaReleases } from "@stella/contracts/stella-releases";
import lm from "@/app/(site)/learn-more/learn-more.module.css";
import { ReleaseDate } from "@/app/(site)/learn-more/whats-new/release-date";
import { releaseDateProps } from "@/app/(site)/learn-more/whats-new/release-date-props";
import { localizeHref, type Locale } from "@/i18n/config";
import { rich } from "@/i18n/format";
import { getMessages, localeAlternates, type Messages } from "@/i18n/server";
import { websiteOpenGraph } from "@/lib/social-metadata";

const PATH = "/learn-more";

type M = Messages["learnMore"];

export async function learnMoreMetadata(locale: Locale): Promise<Metadata> {
  const m = (await getMessages(locale)).learnMore;
  return {
    title: m.meta.title,
    description: m.meta.description,
    alternates: localeAlternates(PATH, locale),
    openGraph: websiteOpenGraph(PATH, {}, locale),
  };
}

const capabilities: [keyof M["capabilities"]["items"], LucideIcon][] = [
  ["computer", MousePointer2],
  ["web", Globe],
  ["files", FolderOpen],
  ["media", Sparkles],
  ["voice", Mic],
  ["routines", CalendarClock],
  ["apps", Blocks],
  ["models", Cpu],
];

const accessMethods: [keyof M["access"]["items"], LucideIcon][] = [
  ["browser", Globe],
  ["desktop", Monitor],
  ["mobile", Smartphone],
  ["quickAccess", Zap],
  ["miniWindow", PanelTopOpen],
  ["voice", AudioLines],
];

const sections: { label: keyof M["sections"]; href: string }[] = [
  { label: "whatStellaIs", href: "#what-stella-is" },
  { label: "oneChat", href: "#one-chat" },
  { label: "capabilities", href: "#capabilities" },
  { label: "access", href: "#access" },
  { label: "privacy", href: "#privacy" },
  { label: "models", href: "#models" },
  { label: "whatsNew", href: "/learn-more/whats-new" },
  { label: "howTo", href: "/how" },
];

const MODEL_LOGOS = [
  { name: "Claude Code", logo: "claude-code", tile: "claude" },
  { name: "ChatGPT", logo: "chatgpt" },
  { name: "Gemini", logo: "gemini" },
  { name: "DeepSeek", logo: "deepseek" },
  { name: "Qwen", logo: "qwen" },
  { name: "Mistral", logo: "mistral" },
  { name: "Llama", logo: "meta" },
  { name: "OpenRouter", logo: "openrouter" },
];

const DARK = { id: "default", dark: true };

export async function LearnMorePage({ locale }: { locale: Locale }) {
  const all = await getMessages(locale);
  const m = all.learnMore;
  const k = m.mock;
  const recent = stellaReleases.filter((entry) => entry.title).slice(0, 3);
  const em = { em: (chunks: ReactNode, key: string) => <em key={key}>{chunks}</em> };

  return (
    <PageShell
      closing={
        <Finale
          title={m.finale.title}
          body={m.finale.body}
          actions={<Link href="/chat">{m.openStella}</Link>}
          note={all.common.priceLine}
        />
      }
    >
      <section id="overview" className={pg.hero} data-tone="light" data-bg="#ffffff">
        <p className={pg.eyebrow}>{m.hero.eyebrow}</p>
        <h1 className={pg.title}>{rich(m.hero.title, em)}</h1>
        <p className={pg.lede}>{m.hero.lede}</p>
        <p className={pg.lede}>{m.hero.lede2}</p>
        <div className={pg.cta}>
          <DownloadButton />
          <Link className={pg.secondary} href="/chat">
            {m.openStella}
          </Link>
        </div>
        <p className={pg.reassure}>{all.common.priceLine}</p>
        <nav className={lm.index} aria-label={m.sectionsLabel}>
          {sections.map((item) =>
            item.href.startsWith("#") ? (
              <a key={item.href} href={item.href}>
                {m.sections[item.label]}
              </a>
            ) : (
              <Link key={item.href} href={localizeHref(locale, item.href)}>
                {m.sections[item.label]}
              </Link>
            ),
          )}
        </nav>
      </section>

      <section id="what-stella-is" className={pg.split} data-tone="light" data-bg="#ffffff">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>{m.whatStellaIs.eyebrow}</p>
          <h2 className={pg.h2}>{m.whatStellaIs.title}</h2>
          {m.whatStellaIs.body.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
        </div>
        <MockStage>
          <MockChat>
            <Stamp d={0}>{k.morningStamp}</Stamp>
            <Me d={150}>{k.downloadsAsk}</Me>
            <Her d={550}>{k.downloadsReply}</Her>
            <Stamp d={1000}>{k.eveningStamp}</Stamp>
            <Me d={1150}>{k.receiptsAsk}</Me>
            <Her d={1600}>{k.receiptsReply}</Her>
          </MockChat>
        </MockStage>
      </section>

      <section id="one-chat" className={`${pg.split} ${pg.flip}`} data-tone="light" data-bg="#f1f1f4">
        <div className={pg.copy}>
          <p className={pg.eyebrow}>{m.oneChat.eyebrow}</p>
          <h2 className={pg.h2}>{m.oneChat.title}</h2>
          {m.oneChat.body.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
        </div>
        <MockStage dark>
          <MockChat theme={DARK} status={k.inProgress}>
            <Me d={0}>{k.birthdayAsk}</Me>
            <Task label={k.taskBirthday} d={350} doneAt={1700} />
            <Task label={k.taskDeck} d={550} />
            <Her d={2300}>{k.birthdayReply}</Her>
          </MockChat>
        </MockStage>
      </section>

      <section id="capabilities" className={lm.block} data-tone="light" data-bg="#ffffff">
        <div className={lm.blockHead}>
          <p className={pg.eyebrow}>{m.capabilities.eyebrow}</p>
          <h2 className={pg.h2}>{m.capabilities.title}</h2>
        </div>
        <InView className={lm.caps} threshold={0.1}>
          {capabilities.map(([id, Icon], i) => (
            <article key={id} className={lm.cap} style={{ ["--i" as string]: i }}>
              <span className={lm.capIcon}>
                <Icon size={22} strokeWidth={1.8} aria-hidden="true" />
              </span>
              <h3>{m.capabilities.items[id].title}</h3>
              <p>{m.capabilities.items[id].body}</p>
            </article>
          ))}
        </InView>
      </section>

      <section id="access" className={lm.block} data-tone="light" data-bg="#f1f1f4">
        <div className={lm.blockHead}>
          <p className={pg.eyebrow}>{m.access.eyebrow}</p>
          <h2 className={pg.h2}>{m.access.title}</h2>
        </div>
        <InView className={lm.access} threshold={0.1}>
          {accessMethods.map(([id, Icon], i) => (
            <article key={id} className={lm.way} style={{ ["--i" as string]: i }}>
              <Icon size={24} strokeWidth={1.7} aria-hidden="true" />
              <h3>{m.access.items[id].title}</h3>
              <p>{m.access.items[id].body}</p>
            </article>
          ))}
        </InView>
      </section>

      <section id="privacy" className={lm.privacy} data-tone="light" data-bg="#ffffff">
        <p className={pg.eyebrow}>{m.privacy.eyebrow}</p>
        <h2 className={pg.h2}>{m.privacy.title}</h2>
        <p>
          {rich(m.privacy.body, {
            link: (chunks, key) => (
              <Link key={key} href={localizeHref(locale, "/privacy")}>
                {chunks}
              </Link>
            ),
          })}
        </p>
      </section>

      <section id="models" className={`${pg.split} ${pg.panel}`} data-tone="dark" data-bg="#ffffff">
        <div className={`${pg.copy} ${lm.onDark}`}>
          <p className={pg.eyebrow}>{m.models.eyebrow}</p>
          <h2 className={pg.h2}>{m.models.title}</h2>
          {m.models.body.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
        </div>
        <InView className={lm.models} ariaHidden>
          {MODEL_LOGOS.map((logo, i) => (
            <span key={logo.name} className={lm.model} data-tile={logo.tile} style={{ ["--i" as string]: i }}>
              <span
                className={lm.modelLogo}
                style={{ ["--logo" as string]: `url(/landing/logos/${logo.logo}.svg)` }}
                data-color={logo.tile ? "1" : "0"}
              />
              <b>{logo.name}</b>
            </span>
          ))}
        </InView>
      </section>

      <section id="whats-new-link" className={lm.block} data-tone="light" data-bg="#ffffff">
        <div className={lm.newsHead}>
          <div>
            <p className={pg.eyebrow}>{m.whatsNew.eyebrow}</p>
            <h2 className={pg.h2}>{m.whatsNew.title}</h2>
            <p className={lm.newsLede}>{m.whatsNew.lede}</p>
          </div>
          <Link className={pg.secondary} href="/learn-more/whats-new">
            {m.whatsNew.readChangelog}
            <ArrowRight size={16} />
          </Link>
        </div>
        {/* A release shows in this language when it carries a translation; older ones stay English. */}
        <div className={lm.news}>
          {recent.map((entry) => {
            const shown = locale === "en" ? entry : localizeRelease(entry, locale);
            const english = locale !== "en" && !entry.translations?.[locale as keyof NonNullable<typeof entry.translations>];
            return (
            <Link key={releaseKey(entry)} href={`/learn-more/whats-new#${releaseAnchor(entry)}`} className={lm.newsCard} lang={english ? "en" : undefined}>
              <span className={lm.newsMeta}>
                <b>{shown.title}</b>
                <span>
                  <ReleaseDate {...releaseDateProps(entry, "short")} />
                </span>
              </span>
              <ul>
                {releaseLayout(shown, { demos: false }).highlights.slice(0, 2).map((item, i) => (
                  <li key={i}>{noteText(item)}</li>
                ))}
              </ul>
            </Link>
            );
          })}
        </div>
      </section>
    </PageShell>
  );
}