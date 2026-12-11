import Link from "next/link";
import { localizeHref, type Locale } from "@/i18n/config";
import { getMessages } from "@/i18n/server";
import { ANSWER_PAGES, faqJsonLd } from "@/lib/answers";
import { getSiteUrl } from "@/lib/site-url";
import { LinkedText } from "./linked-text";
import f from "./faq.module.css";

export async function FaqSection({ locale }: { locale: Locale }) {
  const m = (await getMessages(locale)).landing.faq;
  const url = new URL(localizeHref(locale, "/"), getSiteUrl()).href;
  return (
    <section id="faq" className={f.faq} data-tone="light" data-bg="#ffffff" aria-labelledby="faq-title">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd(m.items, url)) }}
      />
      <div className={f.head}>
        <h2 id="faq-title" className={f.title}>
          {m.title}
        </h2>
      </div>
      <div className={f.list}>
        {m.items.map((item, i) => (
          <details key={item.q} className={f.item} open={i === 0}>
            <summary className={f.q}>
              <span>{item.q}</span>
              <i className={f.icon} aria-hidden="true" />
            </summary>
            <div className={f.a}>
              <p>
                <LinkedText text={item.a} locale={locale} />
              </p>
            </div>
          </details>
        ))}
        <nav className={f.more} aria-label={m.moreLabel}>
          {ANSWER_PAGES.map((page) => (
            <Link key={page.slug} href={localizeHref(locale, `/ai/${page.slug}`)}>
              {m.more[page.slug] ?? page.headline.replace(/\.$/, "")}
            </Link>
          ))}
        </nav>
      </div>
    </section>
  );
}
