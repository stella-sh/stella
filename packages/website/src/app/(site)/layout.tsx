import type { Metadata } from "next";
import { SiteDocument, siteMetadata } from "@/components/site-document";

export { viewport } from "@/components/site-document";

export function generateMetadata(): Promise<Metadata> {
  return siteMetadata("en");
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <SiteDocument locale="en">{children}</SiteDocument>;
}
