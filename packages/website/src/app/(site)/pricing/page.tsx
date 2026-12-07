import { PricingPage, pricingMetadata } from "@/site-pages/pricing";

export const generateMetadata = () => pricingMetadata("en");

export default function Pricing() {
  return <PricingPage locale="en" />;
}
