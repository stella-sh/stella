import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { VoicePage, voiceMetadata } from "@/site-pages/voice";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return voiceMetadata(await localeParam(params));
}

export default async function LocaleVoice({ params }: Props) {
  return <VoicePage locale={await localeParam(params)} />;
}
