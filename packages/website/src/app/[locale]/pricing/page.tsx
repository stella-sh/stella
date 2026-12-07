import type { Metadata } from "next";
import { localeParam } from "@/i18n/server";
import { PricingPage, pricingMetadata } from "@/site-pages/pricing";

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return pricingMetadata(await localeParam(params));
}

export default async function LocalePricing({ params }: Props) {
  return <PricingPage locale={await localeParam(params)} />;
}
