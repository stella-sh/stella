import type { Metadata } from "next";
import { SiteDocument, siteMetadata } from "@/components/site-document";
import { visitorLocale } from "@/lib/invite";

export { viewport } from "@/components/site-document";

export async function generateMetadata(): Promise<Metadata> {
  return siteMetadata(await visitorLocale());
}

/** Pages shared without a language in their address (invite links): the visitor's own language. */
export default async function VisitorLanguageLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <SiteDocument locale={await visitorLocale()}>{children}</SiteDocument>;
}