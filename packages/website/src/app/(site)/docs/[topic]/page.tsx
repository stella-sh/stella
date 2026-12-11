import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DocMarkdown } from "@/components/product-docs/doc-markdown";
import { PageShell } from "@/components/landing/page-shell";
import { getProductDoc, PRODUCT_DOCS } from "@/lib/product-docs";
import d from "../docs.module.css";
import { websiteOpenGraph } from "@/lib/social-metadata";

export const dynamicParams = false;

export function generateStaticParams() {
  return PRODUCT_DOCS.map((doc) => ({ topic: doc.slug }));
}

type Props = { params: Promise<{ topic: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const doc = getProductDoc((await params).topic);
  if (!doc) return {};
  return {
    title: `${doc.title} · Docs`,
    description: doc.covers,
    alternates: { canonical: `/docs/${doc.slug}`, types: { "text/markdown": `/docs/${doc.slug}.md` } },
    openGraph: websiteOpenGraph(`/docs/${doc.slug}`),
  };
}

export default async function DocTopic({ params }: Props) {
  const { topic } = await params;
  const doc = getProductDoc(topic);
  if (!doc) notFound();
  const at = PRODUCT_DOCS.indexOf(doc);
  const next = PRODUCT_DOCS[at + 1];

  return (
    <PageShell>
      <section className={d.hero} data-tone="light" data-bg="#ffffff">
        <Link href="/docs" className={d.back}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
          Docs
        </Link>
        <h1 className={`${d.title} ${d.topicPageTitle}`}>{doc.title}</h1>
      </section>

      <section className={d.article} data-tone="light" data-bg="#ffffff" aria-label={doc.title}>
        <DocMarkdown source={doc.body()} className={d.prose} />

        <nav className={d.pager} aria-label="Docs">
          {next ? (
            <Link href={`/docs/${next.slug}`} className={d.next}>
              <span className={d.moreNote}>Next</span>
              <span>{next.title}</span>
            </Link>
          ) : (
            <Link href="/docs" className={d.next}>
              <span className={d.moreNote}>Back to</span>
              <span>All docs</span>
            </Link>
          )}
        </nav>
      </section>
    </PageShell>
  );
}
