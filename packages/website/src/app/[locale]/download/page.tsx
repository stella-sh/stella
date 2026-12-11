import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { DownloadPage, downloadMetadata } from "@/site-pages/download";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return downloadMetadata(await localeParam(params));
}

export default async function LocaleDownload({ params }: Props) {
  return <DownloadPage locale={await localeParam(params)} />;
}
