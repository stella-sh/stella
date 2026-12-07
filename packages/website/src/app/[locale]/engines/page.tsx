import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { EnginesPage, enginesMetadata } from "@/site-pages/engines";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return enginesMetadata(await localeParam(params));
}

export default async function LocaleEngines({ params }: Props) {
  return <EnginesPage locale={await localeParam(params)} />;
}
