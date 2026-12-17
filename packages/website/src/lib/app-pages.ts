import type { AnswerPage } from "@/lib/answers";

type AppPage = Omit<AnswerPage, "kind">;

const FREE = "Free, with no account or AI plan needed. Your ChatGPT, Claude or Gemini plan works too.";

export const APP_PAGES_DATA: AppPage[] = [
];

export const APP_PAGES: AnswerPage[] = APP_PAGES_DATA.map((page) => ({ ...page, kind: "app" }));
