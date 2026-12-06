import type { Metadata } from "next";
import Link from "next/link";
import { PageShell } from "@/components/landing/page-shell";
import { PRODUCT_DOCS } from "@/lib/product-docs";
import d from "./docs.module.css";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const metadata: Metadata = {
  title: "Docs",
  description:
    "How Stella works: models and AI plans, memory and tasks, devices, browser and computer use, voice, documents and media, email and schedules, connectors, changing Stella itself, and plans and privacy.",
  alternates: { canonical: "/docs", types: { "text/markdown": "/docs.md" } },
  openGraph: websiteOpenGraph("/docs"),
};

const MORE = [
  { href: "/learn-more/whats-new", label: "What's New", note: "Every release, newest first." },
  { href: "/pricing", label: "Pricing", note: "What each plan costs and includes." },
  { href: "/docs/media", label: "Media API", note: "Call Stella's media models directly." },
  { href: "/self-host.md", label: "Self-host setup", note: "Run your own Stella server." },
] as const;

export default function DocsIndex() {
  return (
    <PageShell>
      <section className={d.hero} data-tone="light" data-bg="#ffffff">
        <h1 className={d.title}>Docs</h1>
        <p className={d.lede}>How every part of Stella works, one short page each.</p>
      </section>

      <section className={d.index} data-tone="light" data-bg="#ffffff" aria-label="Topics">
        <ol className={d.topics}>
          {PRODUCT_DOCS.map((doc) => (
            <li key={doc.slug}>
              <Link href={`/docs/${doc.slug}`} className={d.topic}>
                <span className={d.topicTitle}>{doc.title}</span>
                <span className={d.topicCovers}>{doc.covers}</span>
              </Link>
            </li>
          ))}
        </ol>

        <h2 className={d.moreTitle}>More</h2>
        <ul className={d.more}>
          {MORE.map((item) => (
            <li key={item.href}>
              {item.href.endsWith(".md") || item.href === "/docs/media" ? (
                <a href={item.href} className={d.moreLink}>
                  <span>{item.label}</span>
                  <span className={d.moreNote}>{item.note}</span>
                </a>
              ) : (
                <Link href={item.href} className={d.moreLink}>
                  <span>{item.label}</span>
                  <span className={d.moreNote}>{item.note}</span>
                </Link>
              )}
            </li>
          ))}
        </ul>

        <p className={d.agents}>
          For agents: the same docs as markdown at <a href="/docs.md">/docs.md</a>.
        </p>
      </section>
    </PageShell>
  );
}
