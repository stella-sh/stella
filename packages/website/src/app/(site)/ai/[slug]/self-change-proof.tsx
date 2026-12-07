import { TaskClips } from "@/components/task-clip";
import { CopyPromptButton } from "@/components/copy-prompt-button";
import type { Locale } from "@/i18n/config";
import type { Messages } from "@/i18n/server";
import { TASK_CLIPS } from "@/lib/task-clips";
import s from "./self-change-proof.module.css";

/** The ask as it was typed in the recording; it stays English on every page. */
const PROMPT = "Make the send button and my message bubbles teal instead of blue.";

export function SelfChangeProof({ clip = true, m, locale }: { clip?: boolean; m: Messages["ai"]; locale: Locale }) {
  const t = m.selfChange;
  const en = locale === "en";
  return (
    <section className={s.proof} data-tone="light" data-bg="#ffffff" aria-labelledby="self-proof-title">
      <h2 id="self-proof-title" className={s.title}>
        {t.title}
      </h2>
      <div className={s.ask}>
        <p className={s.askText} lang={en ? undefined : "en"} dir={en ? undefined : "ltr"}>
          “{PROMPT}”
        </p>
        <CopyPromptButton text={PROMPT} className={s.copy} {...(en ? {} : { labels: m.copy })} />
      </div>
      <div className={s.pair}>
        <figure>
          <a href="/proof/self-change/before.jpg" target="_blank" rel="noopener">
            {/* eslint-disable-next-line @next/next/no-img-element -- real capture, served as-is */}
            <img src="/proof/self-change/before.jpg" alt={t.beforeAlt} width={960} height={720} loading="lazy" decoding="async" />
          </a>
          <figcaption>{t.beforeCaption}</figcaption>
        </figure>
        <figure>
          <a href="/proof/self-change/after.jpg" target="_blank" rel="noopener">
            {/* eslint-disable-next-line @next/next/no-img-element -- real capture, served as-is */}
            <img src="/proof/self-change/after.jpg" alt={t.afterAlt} width={960} height={720} loading="lazy" decoding="async" />
          </a>
          <figcaption>{t.afterCaption}</figcaption>
        </figure>
      </div>
      {clip ? (
        <TaskClips
          clips={[en ? TASK_CLIPS.self : { ...TASK_CLIPS.self, caption: t.clipCaption }]}
          className={s.clip}
          {...(en ? {} : { labels: m.clip })}
        />
      ) : null}
      <dl className={s.facts}>
        {t.facts.map((fact) => (
          <div key={fact.term}>
            <dt>{fact.term}</dt>
            <dd>{fact.detail}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
