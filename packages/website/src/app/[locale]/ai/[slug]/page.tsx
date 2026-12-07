import type { Metadata } from "next";
import { LOCALIZED_AI_SLUGS } from "@/i18n/config";
import { localeParam } from "@/i18n/server";
import { LOCALIZABLE_ANSWER_PAGES } from "@/lib/answers-i18n";
import { AiAnswerPage, aiAnswerMetadata } from "@/site-pages/ai-answer";

type Props = { params: Promise<{ locale: string; slug: string }> };

/** Model and app pages stay English-only at /ai/<slug>. */
export const dynamicParams = false;

export function generateStaticParams() {
  const expected = LOCALIZABLE_ANSWER_PAGES.map((page) => page.slug);
  const listed = [...LOCALIZED_AI_SLUGS];
  const missing = expected.filter((slug) => !listed.includes(slug));
  const extra = listed.filter((slug) => !expected.includes(slug));
  if (missing.length || extra.length) {
    throw new Error(
      `LOCALIZED_AI_SLUGS in src/i18n/config.ts is out of date with lib/answers.ts.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}${extra.length ? ` Not translatable: ${extra.join(", ")}.` : ""}`,
    );
  }
  return expected.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  return aiAnswerMetadata(await localeParam(params), slug);
}

export default async function LocaleAnswerPage({ params }: Props) {
  const { slug } = await params;
  return <AiAnswerPage locale={await localeParam(params)} slug={slug} />;
}
