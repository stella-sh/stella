import type { Metadata } from "next";
import { ANSWER_PAGES } from "@/lib/answers";
import { AiAnswerPage, aiAnswerMetadata } from "@/site-pages/ai-answer";

type Props = { params: Promise<{ slug: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return ANSWER_PAGES.map((page) => ({ slug: page.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return aiAnswerMetadata("en", (await params).slug);
}

export default async function AnswerPage({ params }: Props) {
  return <AiAnswerPage locale="en" slug={(await params).slug} />;
}
