import { LearnMorePage, learnMoreMetadata } from "@/site-pages/learn-more";

export const generateMetadata = () => learnMoreMetadata("en");

export default function LearnMore() {
  return <LearnMorePage locale="en" />;
}
