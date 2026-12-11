import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { OneChatPage, oneChatMetadata } from "@/site-pages/one-chat";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return oneChatMetadata(await localeParam(params));
}

export default async function LocaleOneChat({ params }: Props) {
  return <OneChatPage locale={await localeParam(params)} />;
}
