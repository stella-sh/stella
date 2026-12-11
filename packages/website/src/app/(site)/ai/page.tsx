import { AiIndexPage, aiIndexMetadata } from "@/site-pages/ai-index";

export const generateMetadata = () => aiIndexMetadata("en");

export default function AnswersIndex() {
  return <AiIndexPage locale="en" />;
}
