import { answerPagesText } from "@/lib/answers-i18n";

/**
 * Text of each translated /ai/<slug> page, keyed by slug. Derived from the English
 * data in lib/answers.ts and lib/local-answer-pages.ts (single source): only the
 * words a visitor reads, in the same shape. "Checked on {date}" lines take the date
 * from the English page, formatted for each language.
 */
export const aiPages = answerPagesText();
