import { ai } from "./ai";
import { aiPages } from "./ai-pages";
import { askStella } from "./ask-stella";
import { common } from "./common";
import { downloadPage } from "./download-page";
import { engines } from "./engines";
import { invite } from "./invite";
import { landing } from "./landing";
import { learnMore } from "./learn-more";
import { oneChat } from "./one-chat";
import { pricing } from "./pricing";
import { voice } from "./voice";

/**
 * The English source for every translated string on stella.sh. Each namespace
 * is one page (or `common` for what every page shares). Translations live in
 * `../<locale>.json` with the same shape; `bun scripts/i18n.ts check` reports gaps.
 */
export const en = {
  common,
  askStella,
  landing,
  pricing,
  downloadPage,
  engines,
  voice,
  oneChat,
  learnMore,
  ai,
  aiPages,
  invite,
};

export type Messages = typeof en;
