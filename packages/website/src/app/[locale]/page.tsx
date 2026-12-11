import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { HomePage, homeMetadata } from "@/site-pages/home";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return homeMetadata(await localeParam(params));
}

export default async function LocaleHome({ params }: Props) {
  return <HomePage locale={await localeParam(params)} />;
}
