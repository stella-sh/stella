import type { Metadata } from "next";
import { SiteDocument, siteMetadata } from "@/components/site-document";
import { localeParam, localeStaticParams } from "@/i18n/server";

export { viewport } from "@/components/site-document";

export const dynamicParams = false;
export const generateStaticParams = localeStaticParams;

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return siteMetadata(await localeParam(params));
}

export default async function LocaleLayout({ children, params }: Readonly<Props & { children: React.ReactNode }>) {
  return <SiteDocument locale={await localeParam(params)}>{children}</SiteDocument>;
}
