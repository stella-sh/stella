import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { LearnMorePage, learnMoreMetadata } from "@/site-pages/learn-more";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return learnMoreMetadata(await localeParam(params));
}

export default async function LocaleLearnMore({ params }: Props) {
  return <LearnMorePage locale={await localeParam(params)} />;
}
