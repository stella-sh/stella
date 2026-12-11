import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { AiIndexPage, aiIndexMetadata } from "@/site-pages/ai-index";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return aiIndexMetadata(await localeParam(params));
}

export default async function LocaleAnswersIndex({ params }: Props) {
  return <AiIndexPage locale={await localeParam(params)} />;
}
